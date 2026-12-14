// Bridges an incoming web Request to the original MastiBase Express-style app.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import app from "./app";
import { db } from "./db";
import { isCloudAuthToken, PreVerifiedAuthContext, resolveUserFromAuth, verifyInternalAuthToken, verifySignedUploadToken } from "./middleware/auth";
import { createRes } from "./shims/express";
import {
  getSafeServeMimeType,
  isSupportedServeKey,
  MAX_UPLOAD_FILE_BYTES,
  normalizeUploadedMime,
  resolveContainedPath,
  validateUploadedFileBytes,
} from "./services/uploadSafety";
import { normalizeStorageKey, parseByteRange } from "./services/videoQuality";
import {
  schedulePendingVideosSweep,
  scheduleServerAutoQuality,
  type ServerStorageBridge,
} from "./services/serverAutoQuality";
import { verifyFirebaseIdToken } from "./services/firebaseVerify";
import { resolveStorageKeyOwner } from "./services/mediaKeyOwnership";
import { assertUploadOwner, stageUploadChunk } from "./services/chunkStaging";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, PATCH",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, x-user-id, x-user-email, x-user-name, X-Requested-With, Range, Accept, Cache-Control",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, Content-Type",
};

const UPLOAD_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox",
};

const LOCAL_UPLOADS_DIR = "/tmp/mastibase-uploads";
const LOCAL_CHUNKS_DIR = "/tmp/mastibase-chunks";
const LOCAL_STATE_FILE = "/tmp/mastibase_state.json";
let localHydrated = false;
let supabaseHydrated = false;
let lastKnownAppStateUpdatedAt: string | null = null;
let writeTail: Promise<void> = Promise.resolve();

function isTestRuntimeEnv(): boolean {
  return process.env["VITEST"] === "true" || process.env["NODE_ENV"] === "test";
}

function computeNextUpdatedAt(): string {
  const nowIso = new Date().toISOString();
  if (!lastKnownAppStateUpdatedAt || nowIso > lastKnownAppStateUpdatedAt) {
    return nowIso;
  }
  const prevMs = Date.parse(lastKnownAppStateUpdatedAt);
  const nextMs = Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now() + 1;
  return new Date(nextMs).toISOString();
}

function runWithWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeTail.then(fn, fn);
  writeTail = next.then(() => undefined, () => undefined);
  return next;
}

function hasSupabaseAdminEnv(): boolean {
  if (isTestRuntimeEnv()) return false;
  return Boolean(process.env["SUPABASE_URL"] && process.env["SUPABASE_SERVICE_ROLE_KEY"]);
}

function persistLocalStateFile() {
  if (isTestRuntimeEnv()) return;
  try {
    const tmpFile = `${LOCAL_STATE_FILE}.tmp.${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify(db.__snapshot()));
    fs.renameSync(tmpFile, LOCAL_STATE_FILE);
  } catch (err) {
    console.error("[MastiBase] Failed to persist local state:", err);
  }
}

type ResolvedMediaAccess = {
  found: boolean;
  isPrivate: boolean;
  ownerId?: string;
  mediaId: string;
  tokenVersion: number;
};

// Short-lived per-instance memo of "which media owns this stored file", so the
// many byte-range and HLS segment requests of one playback do not each reload
// the whole app snapshot. Cleared whenever this instance saves a change.
const MEDIA_ACCESS_TTL_MS = 30_000;
const MEDIA_ACCESS_MAX_ENTRIES = 5_000;
const mediaAccessCache = new Map<string, { value: ResolvedMediaAccess; expires: number }>();

function readCachedMediaAccess(safeKey: string): ResolvedMediaAccess | null {
  const hit = mediaAccessCache.get(safeKey);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    mediaAccessCache.delete(safeKey);
    return null;
  }
  return hit.value;
}

function rememberMediaAccess(safeKey: string, value: ResolvedMediaAccess): void {
  if (mediaAccessCache.size >= MEDIA_ACCESS_MAX_ENTRIES) mediaAccessCache.clear();
  mediaAccessCache.set(safeKey, { value, expires: Date.now() + MEDIA_ACCESS_TTL_MS });
}

function listMediaStorageKeys(media: any): string[] {
  const keys = new Set<string>();
  const add = (raw: unknown) => {
    const key = typeof raw === "string" ? normalizeStorageKey(raw) : "";
    if (key) keys.add(key);
  };
  add(media?.storedName);
  for (const value of Object.values(media?.qualityFiles || {})) add(value);
  for (const entry of Object.values(media?.hlsFiles || {}) as any[]) {
    if (!entry) continue;
    add(entry.playlist);
    add(entry.initSegment);
    if (Array.isArray(entry.segments)) entry.segments.forEach(add);
  }
  return [...keys];
}

function resolveMediaForStorageKey(safeKey: string): ResolvedMediaAccess {
  // The record a file was saved for decides who may read it; a post that only
  // points at the file (poster, soundtrack, file link) can never override that.
  const controlling = resolveStorageKeyOwner(db.getAllMedia(), safeKey);
  if (controlling.found) return controlling;

  const encodedKey = safeKey.split("/").map(encodeURIComponent).join("/");
  const suffixPlain = `/uploads/${safeKey}`;
  const suffixEncoded = `/uploads/${encodedKey}`;
  for (const user of db.getUsers()) {
    const raw = (user as any).avatarUrl;
    if (!raw || typeof raw !== "string") continue;
    const withoutQuery = (raw.split("?")[0] ?? "").split("#")[0] ?? "";
    if (withoutQuery.endsWith(suffixPlain) || withoutQuery.endsWith(suffixEncoded)) {
      return { found: true, isPrivate: false, ownerId: user.id, mediaId: "", tokenVersion: 1 };
    }
  }

  return { found: false, isPrivate: true, mediaId: "", tokenVersion: 1 };
}

function canonicalApiPath(pathname: string): string {
  return pathname.replace(/^\/api\/v1(?=\/|$)/, "/api");
}

function isPublicLegacyRequest(method: string, pathname: string): boolean {
  const path = canonicalApiPath(pathname);
  if (method === "GET") {
    return [
      /^\/api\/?$/,
      /^\/api\/(?:health|status|discovery|admob)$/,
      /^\/api\/videos(?:\/(?:feed|for-you|admob|[^/]+))?$/,
      /^\/api\/videos\/social\/(?:videos\/[^/]+\/comments|live\/[^/]+)$/,
      /^\/api\/media(?:\/(?:search|stream\/[^/]+|[^/]+))?$/,
      /^\/api\/search$/,
      /^\/api\/hls\/[^/]+\/(?:master\.m3u8|[^/]+\/index\.m3u8|[^/]+\/segment\/[^/]+)$/,
      /^\/api\/social\/(?:like|likes|comment|comments|share)\/[^/]+$/,
      /^\/api\/social\/monetization\/(?:config|stats\/config)$/,
    ].some((route) => route.test(path));
  }

  if (method === "POST") {
    return [
      /^\/api\/auth\/(?:google|phone|email-sync|check-recovery|firebase-login|firebase-sync)$/,
      /^\/api\/social\/(?:watch|share|shares)$/,
      /^\/api\/videos\/(?:watch|social\/videos\/[^/]+\/(?:watch|share))$/,
    ].some((route) => route.test(path));
  }

  return false;
}

// Short-lived per-instance verification caches to eliminate duplicate Supabase/Firebase
// verification round-trips across rapid consecutive social actions (disabled in tests).
const AUTH_VERIFY_CACHE_TTL_MS = 12_000;
const AUTH_VERIFY_CACHE_MAX = 500;
const ROLE_MAP_CACHE_TTL_MS = 15_000;

const apiKeyValidityCache = new Map<string, number>();
const cloudAuthCache = new Map<string, { authUser: any; expires: number }>();
const firebaseTokenCache = new Map<string, { payload: any; expires: number }>();
let cachedRoleMapEntry: { value: Record<string, string>; expires: number } | null = null;

function readExpiringEntry<T>(cache: Map<string, { expires: number } & T>, key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function writeBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= AUTH_VERIFY_CACHE_MAX) cache.clear();
  cache.set(key, value);
}

function clearAuthAndRoleCaches(clearRoles = true): void {
  apiKeyValidityCache.clear();
  cloudAuthCache.clear();
  firebaseTokenCache.clear();
  if (clearRoles) cachedRoleMapEntry = null;
}

function extractCachedBearerAuth(request: Request): PreVerifiedAuthContext {
  if (isTestRuntimeEnv()) return {};
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
  if (!bearer || bearer.startsWith("mb_")) return {};
  const cloudHit = readExpiringEntry(cloudAuthCache, bearer);
  if (cloudHit) {
    return { cloudAuth: { token: bearer, authUser: cloudHit.authUser } };
  }
  const fbHit = readExpiringEntry(firebaseTokenCache, bearer);
  if (fbHit) {
    return { firebase: { token: bearer, payload: fbHit.payload } };
  }
  return {};
}

async function hasValidRequestCredential(
  request: Request,
  url: URL,
  supabaseAdmin: any,
  useSupabase: boolean
): Promise<{ ok: boolean; preVerifiedAuth: PreVerifiedAuthContext }> {
  const preVerifiedAuth: PreVerifiedAuthContext = {};
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
  const apiKeyCandidates = new Set<string>();
  const headerKey = request.headers.get("x-api-key")?.trim();
  if (headerKey) apiKeyCandidates.add(headerKey);
  const queryKey = url.searchParams.get("apiKey")?.trim();
  const snakeQueryKey = url.searchParams.get("api_key")?.trim();
  if (queryKey) apiKeyCandidates.add(queryKey);
  if (snakeQueryKey) apiKeyCandidates.add(snakeQueryKey);
  if (bearer.startsWith("mb_")) apiKeyCandidates.add(bearer);

  const allowCrossRequestCache = !isTestRuntimeEnv();
  const configuredMasterKey = process.env["ADMIN_API_KEY"]?.trim() || "";
  for (const candidate of apiKeyCandidates) {
    // The owner-configured connection key passes the gate; the route layer still checks revocation.
    if (configuredMasterKey.length >= 16 && candidate === configuredMasterKey) {
      return { ok: true, preVerifiedAuth };
    }
    if (useSupabase && supabaseAdmin) {
      if (allowCrossRequestCache) {
        const cachedUntil = apiKeyValidityCache.get(candidate);
        if (cachedUntil && cachedUntil > Date.now()) {
          return { ok: true, preVerifiedAuth };
        }
        apiKeyValidityCache.delete(candidate);
      }
      try {
        const { data, error } = await supabaseAdmin.rpc("verify_legacy_api_key", { candidate });
        if (!error && data === true) {
          if (allowCrossRequestCache) {
            writeBoundedCache(apiKeyValidityCache, candidate, Date.now() + AUTH_VERIFY_CACHE_TTL_MS);
          }
          return { ok: true, preVerifiedAuth };
        }
      } catch {
        // Do not hydrate the full account snapshot if the key check is unavailable.
      }
    } else if (db.findUserByApiKey(candidate)) {
      return { ok: true, preVerifiedAuth };
    }
  }

  if (bearer && isCloudAuthToken(bearer) && useSupabase && supabaseAdmin) {
    if (allowCrossRequestCache) {
      const cached = readExpiringEntry(cloudAuthCache, bearer);
      if (cached) {
        preVerifiedAuth.cloudAuth = { token: bearer, authUser: cached.authUser };
        return { ok: true, preVerifiedAuth };
      }
    }
    try {
      const { data, error } = await supabaseAdmin.auth.getUser(bearer);
      if (!error && data.user?.email && (data.user.email_confirmed_at || data.user.confirmed_at)) {
        if (allowCrossRequestCache) {
          writeBoundedCache(cloudAuthCache, bearer, {
            authUser: data.user,
            expires: Date.now() + AUTH_VERIFY_CACHE_TTL_MS,
          });
        }
        preVerifiedAuth.cloudAuth = { token: bearer, authUser: data.user };
        return { ok: true, preVerifiedAuth };
      }
    } catch {
      // Do not accept an unverified or invalid hosted-auth token.
    }
  }

  if (!bearer || bearer.startsWith("mb_")) return { ok: false, preVerifiedAuth };
  if (verifyInternalAuthToken(bearer)) return { ok: true, preVerifiedAuth };
  if (allowCrossRequestCache) {
    const cachedFb = readExpiringEntry(firebaseTokenCache, bearer);
    if (cachedFb) {
      preVerifiedAuth.firebase = { token: bearer, payload: cachedFb.payload };
      return { ok: true, preVerifiedAuth };
    }
  }
  try {
    const payload = await verifyFirebaseIdToken(bearer);
    if (allowCrossRequestCache) {
      const tokenExpMs = typeof payload?.exp === "number" ? payload.exp * 1000 - 1000 : Number.POSITIVE_INFINITY;
      const expires = Math.min(Date.now() + AUTH_VERIFY_CACHE_TTL_MS, tokenExpMs);
      if (expires > Date.now()) {
        writeBoundedCache(firebaseTokenCache, bearer, { payload, expires });
      }
    }
    preVerifiedAuth.firebase = { token: bearer, payload };
    return { ok: true, preVerifiedAuth };
  } catch {
    return { ok: false, preVerifiedAuth };
  }
}

export async function proxyStorageObject(
  request: Request,
  signedUrl: string,
  expectedStorageOrigin: string,
  contentType: string,
  fetcher: typeof fetch = fetch,
  options: { authorization?: string; cacheControl?: string } = {}
): Promise<Response> {
  const notFound = () => Response.json(
    { success: false, error: "Media file not found" },
    { status: 404, headers: { ...CORS, ...UPLOAD_SECURITY_HEADERS, "Cache-Control": "private, no-store" } }
  );

  try {
    const target = new URL(signedUrl);
    const expectedOrigin = new URL(expectedStorageOrigin).origin;
    if (target.protocol !== "https:" || target.origin !== expectedOrigin) {
      return Response.json(
        { success: false, error: "Media file not found" },
        { status: 404, headers: { ...CORS, ...UPLOAD_SECURITY_HEADERS, "Cache-Control": "private, no-store" } }
      );
    }

    const upstreamHeaders = new Headers();
    const range = request.headers.get("range");
    if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
      upstreamHeaders.set("Range", range);
    }
    if (options.authorization) upstreamHeaders.set("Authorization", options.authorization);
    const upstream = await fetcher(target.href, {
      method: "GET",
      headers: upstreamHeaders,
      redirect: "follow",
    });
    if (upstream.status === 404) return notFound();
    if (upstream.status === 416) {
      return new Response(null, {
        status: 416,
        headers: {
          ...CORS,
          ...UPLOAD_SECURITY_HEADERS,
          "Accept-Ranges": "bytes",
          "Content-Range": upstream.headers.get("content-range") || "bytes */*",
          "Cache-Control": "private, no-store",
        },
      });
    }
    if (!upstream.ok && upstream.status !== 206) return notFound();

    const responseHeaders = new Headers({
      ...CORS,
      ...UPLOAD_SECURITY_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": options.cacheControl || "private, no-store",
      "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
    });
    for (const name of ["content-length", "content-range", "etag", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return notFound();
  }
}

export async function handleLegacy(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(request.url);
  const apiPath = canonicalApiPath(url.pathname);
  if (request.method === "HEAD" && (apiPath === "/api" || apiPath.startsWith("/api/") || url.pathname.startsWith("/uploads/"))) {
    return Response.json(
      { success: false, error: "HEAD requests are not supported for this resource." },
      { status: 405, headers: { ...CORS, Allow: "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Cache-Control": "no-store" } }
    );
  }
  if (request.method === "POST" && apiPath === "/api/auth/check-recovery") {
    return Response.json(
      {
        success: true,
        message: "If this email has saved app data, signing in with Firebase using it will reconnect that data.",
      },
      { headers: { ...CORS, "Cache-Control": "no-store" } }
    );
  }

  const useSupabase = hasSupabaseAdminEnv();

  let bucket: any = null;
  let supabaseAdmin: any = null;
  if (useSupabase) {
    const mod = await import("@/integrations/supabase/client.server");
    supabaseAdmin = mod.supabaseAdmin;
    bucket = supabaseAdmin.storage.from("uploads");
  }

  const isApiRequest = apiPath === "/api" || apiPath.startsWith("/api/");
  let preVerifiedAuth: PreVerifiedAuthContext = {};
  if (isApiRequest && !isPublicLegacyRequest(request.method, url.pathname)) {
    const credentialCheck = await hasValidRequestCredential(request, url, supabaseAdmin, useSupabase);
    if (!credentialCheck.ok) {
      return Response.json(
        { success: false, error: "Authentication required." },
        { status: 401, headers: { ...CORS, "Cache-Control": "no-store" } }
      );
    }
    preVerifiedAuth = credentialCheck.preVerifiedAuth;
  } else if (isApiRequest) {
    preVerifiedAuth = extractCachedBearerAuth(request);
  }

  const hydrateLocalStateOnce = () => {
    if (!localHydrated) {
      localHydrated = true;
      if (!isTestRuntimeEnv() && fs.existsSync(LOCAL_STATE_FILE)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(LOCAL_STATE_FILE, "utf-8"));
          db.__hydrate(parsed);
        } catch {
          // Use default seeded db state
        }
      }
    }
    db.__dirty = false;
  };

  const loadDbState = async (): Promise<{ allowSupabaseWrite: boolean; rehydrated: boolean }> => {
    let allowSupabaseWrite = true;
    let rehydrated = false;
    if (useSupabase && supabaseAdmin) {
      try {
        if (db.__dirty) {
          // Force clean reload if a previous request left dirty uncommitted in-memory state
          supabaseHydrated = false;
          lastKnownAppStateUpdatedAt = null;
        }
        const canCheckVersion = !isTestRuntimeEnv() && supabaseHydrated && Boolean(lastKnownAppStateUpdatedAt);
        let skipDataDownload = false;
        let knownVersionFromMeta: string | null = null;

        if (canCheckVersion) {
          const { data: metaRow, error: metaError } = await supabaseAdmin
            .from("app_state")
            .select("updated_at")
            .eq("id", 1)
            .maybeSingle();
          if (metaError) {
            allowSupabaseWrite = false;
            supabaseHydrated = false;
            lastKnownAppStateUpdatedAt = null;
            console.warn("[MastiBase] Supabase app_state unavailable, falling back to local state:", metaError.message);
            hydrateLocalStateOnce();
            return { allowSupabaseWrite, rehydrated: true };
          }
          knownVersionFromMeta = metaRow?.updated_at ?? null;
          if (knownVersionFromMeta && knownVersionFromMeta === lastKnownAppStateUpdatedAt) {
            db.__dirty = false;
            skipDataDownload = true;
          }
        }

        if (!skipDataDownload) {
          const { data: row, error: loadError } = await supabaseAdmin
            .from("app_state")
            .select("data, updated_at")
            .eq("id", 1)
            .maybeSingle();

          if (loadError) {
            allowSupabaseWrite = false;
            supabaseHydrated = false;
            lastKnownAppStateUpdatedAt = null;
            console.warn("[MastiBase] Supabase app_state unavailable, falling back to local state:", loadError.message);
            hydrateLocalStateOnce();
            rehydrated = true;
          } else {
            db.__dirty = false;
            if (row?.data) {
              db.__hydrate(row.data);
            }
            const nextVersion = row?.updated_at ?? knownVersionFromMeta ?? null;
            if (lastKnownAppStateUpdatedAt && nextVersion !== lastKnownAppStateUpdatedAt) {
              clearAuthAndRoleCaches(true);
            }
            supabaseHydrated = true;
            lastKnownAppStateUpdatedAt = nextVersion;
            rehydrated = true;
          }
        }
      } catch (err: any) {
        allowSupabaseWrite = false;
        supabaseHydrated = false;
        lastKnownAppStateUpdatedAt = null;
        console.warn("[MastiBase] Supabase app_state request failed, falling back to local state:", err?.message || err);
        hydrateLocalStateOnce();
        rehydrated = true;
      }
    } else {
      hydrateLocalStateOnce();
    }
    return { allowSupabaseWrite, rehydrated };
  };

  const fetchAuthRoleMap = async (): Promise<{ roleMap: Record<string, string> | null; refreshed: boolean }> => {
    if (!useSupabase || !supabaseAdmin) return { roleMap: null, refreshed: false };
    if (!isTestRuntimeEnv() && cachedRoleMapEntry && cachedRoleMapEntry.expires > Date.now()) {
      return { roleMap: cachedRoleMapEntry.value, refreshed: false };
    }
    try {
      const { data: roleRows, error } = await supabaseAdmin
        .from("user_roles")
        .select("user_id, role");
      if (error) {
        console.error("[MastiBase] Failed to load account roles:", error.message);
        return { roleMap: {}, refreshed: true };
      }
      const roleByAuthUserId: Record<string, string> = {};
      for (const row of roleRows ?? []) {
        if (row.user_id && row.role) roleByAuthUserId[row.user_id] = row.role;
      }
      if (!isTestRuntimeEnv()) {
        cachedRoleMapEntry = { value: roleByAuthUserId, expires: Date.now() + ROLE_MAP_CACHE_TTL_MS };
      }
      return { roleMap: roleByAuthUserId, refreshed: true };
    } catch (error) {
      console.error("[MastiBase] Failed to load account roles:", error);
      return { roleMap: {}, refreshed: true };
    }
  };

  // Roles are fetched alongside the snapshot and applied after it is hydrated.
  const loadDbStateWithRoles = async (): Promise<{ allowSupabaseWrite: boolean; roleMap: Record<string, string> | null }> => {
    const pendingRoles = fetchAuthRoleMap();
    const { allowSupabaseWrite, rehydrated } = await loadDbState();
    const { roleMap, refreshed } = await pendingRoles;
    if (roleMap && (rehydrated || refreshed)) {
      db.__applyAuthRoles(roleMap);
    }
    return { allowSupabaseWrite, roleMap };
  };

  // Media files: serve from Supabase storage if configured, otherwise local /tmp/mastibase-uploads with full HTTP 206 Byte-Range streaming.
  if (url.pathname.startsWith("/uploads/")) {
    let rawName = "";
    try {
      rawName = decodeURIComponent(url.pathname.slice("/uploads/".length));
    } catch {
      return Response.json({ success: false, error: "Invalid media key" }, { status: 400, headers: CORS });
    }
    const safeKey = normalizeStorageKey(rawName);
    const mimeType = safeKey ? getSafeServeMimeType(safeKey) : null;
    if (!safeKey || !mimeType) {
      return Response.json({ success: false, error: "Unsupported or invalid media key" }, { status: 403, headers: CORS });
    }

    // Media bytes never change the snapshot, so a recent lookup is reused instead
    // of reloading all app data for every range request or HLS segment.
    let resolved = useSupabase ? readCachedMediaAccess(safeKey) : null;
    let stateLoaded = false;
    if (!resolved) {
      await loadDbState();
      stateLoaded = true;
      resolved = resolveMediaForStorageKey(safeKey);
      if (resolved.found && useSupabase) {
        rememberMediaAccess(safeKey, resolved);
        // One playback touches every quality file and HLS segment of the same video,
        // so remember them together instead of reloading app data per segment.
        const owningMedia = resolved.mediaId ? db.getMediaById(resolved.mediaId) : null;
        if (owningMedia) {
          for (const siblingKey of listMediaStorageKeys(owningMedia)) {
            if (siblingKey !== safeKey) rememberMediaAccess(siblingKey, resolved);
          }
        }
      }
    }
    if (!resolved.found) {
      return Response.json(
        { success: false, error: "Media file not found or has been deleted" },
        { status: 404, headers: { ...CORS, ...UPLOAD_SECURITY_HEADERS, "Cache-Control": "private, no-store" } }
      );
    }

    const { isPrivate, ownerId, mediaId, tokenVersion } = resolved;
    if (isPrivate) {
      const signedToken = url.searchParams.get("st");
      let authorized = verifySignedUploadToken(safeKey, signedToken, tokenVersion, mediaId);

      if (!authorized) {
        const apiKey = request.headers.get("x-api-key") || url.searchParams.get("apiKey") || url.searchParams.get("api_key");
        const authHeader = request.headers.get("authorization");
        const tokenOrKey = apiKey?.trim() || (authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "");
        if (tokenOrKey) {
          // Account and role checks need the full snapshot; only this rare path loads it.
          if (stateLoaded) {
            const { roleMap } = await fetchAuthRoleMap();
            if (roleMap) db.__applyAuthRoles(roleMap);
          } else {
            await loadDbStateWithRoles();
            stateLoaded = true;
          }
          const user = await resolveUserFromAuth(tokenOrKey);
          if (user && (user.role === "admin" || (ownerId && user.id === ownerId))) {
            authorized = true;
          }
        }
      }

      if (!authorized) {
        return Response.json(
          { success: false, error: "Access denied: Private media file requires authorization" },
          { status: 403, headers: { ...CORS, ...UPLOAD_SECURITY_HEADERS, "Cache-Control": "private, no-store" } }
        );
      }
    }

    // Public media may be reused by the player (loops, seeks, pre-buffered next video);
    // private media is never stored by the browser.
    const cacheControl = isPrivate ? "private, no-store" : "public, max-age=3600";

    const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, safeKey);
    if (localPath && fs.existsSync(localPath)) {
      const stat = fs.statSync(localPath);
      const totalSize = stat.size;
      const rangeHeader = request.headers.get("range");
      const parsed = parseByteRange(rangeHeader, totalSize);
      const commonHeaders: Record<string, string> = {
        ...CORS,
        ...UPLOAD_SECURITY_HEADERS,
        "Content-Type": mimeType,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
      };

      if (parsed.status === 416) {
        return new Response(null, {
          status: 416,
          headers: {
            ...commonHeaders,
            "Content-Range": `bytes */${totalSize}`,
          },
        });
      }

      const chunkLen = totalSize === 0 ? 0 : (parsed.end - parsed.start + 1);
      if (request.method === "HEAD") {
        return new Response(null, {
          status: parsed.status,
          headers: {
            ...commonHeaders,
            "Content-Length": String(chunkLen),
            ...(parsed.status === 206 ? { "Content-Range": `bytes ${parsed.start}-${parsed.end}/${totalSize}` } : {}),
          },
        });
      }

      const bodyStream = totalSize === 0
        ? new Uint8Array(0)
        : (Readable.toWeb(fs.createReadStream(localPath, { start: parsed.start, end: parsed.end })) as ReadableStream);

      return new Response(bodyStream, {
        status: parsed.status,
        headers: {
          ...commonHeaders,
          "Content-Length": String(chunkLen),
          ...(parsed.status === 206 ? { "Content-Range": `bytes ${parsed.start}-${parsed.end}/${totalSize}` } : {}),
        },
      });
    }

    if (useSupabase && bucket) {
      // Fetch the stored object directly with the server credential: one storage
      // round trip on a stable address, instead of signing a fresh link each time.
      try {
        const storageOrigin = (process.env["SUPABASE_URL"] || "").replace(/\/+$/, "");
        const serviceKey = process.env["SUPABASE_SERVICE_ROLE_KEY"] || "";
        if (storageOrigin && serviceKey) {
          const encodedObjectKey = safeKey.split("/").map(encodeURIComponent).join("/");
          const direct = await proxyStorageObject(
            request,
            `${storageOrigin}/storage/v1/object/authenticated/uploads/${encodedObjectKey}`,
            storageOrigin,
            mimeType,
            fetch,
            { authorization: `Bearer ${serviceKey}`, cacheControl }
          );
          if (direct.status !== 404) return direct;
        }
      } catch {
        // Fall through to the signed-link path below.
      }
      try {
        const { data, error } = await bucket.createSignedUrl(safeKey, 60);
        if (!error && data?.signedUrl) {
          const proxied = await proxyStorageObject(request, data.signedUrl, process.env["SUPABASE_URL"] || "", mimeType, fetch, { cacheControl });
          if (proxied.status !== 404) {
            return proxied;
          }
        }
      } catch {
        // Fall through to 404 if Supabase storage is unreachable
      }
    }

    return Response.json({ success: false, error: "Media file not found" }, { status: 404, headers: CORS });
  }

  const readUploadBuffer = async (name: string): Promise<Uint8Array> => {
    const key = normalizeStorageKey(name);
    if (!key) throw new Error("Invalid media storage key");
    const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
    if (localPath && fs.existsSync(localPath)) {
      return new Uint8Array(fs.readFileSync(localPath));
    }
    if (useSupabase && bucket) {
      try {
        const { data, error } = await bucket.download(key);
        if (!error && data) {
          return new Uint8Array(await data.arrayBuffer());
        }
      } catch {
        // Ignore and throw not found below
      }
    }
    throw new Error(`Media file not found: ${key}`);
  };

  const writeUploadBufferLocally = (key: string, value: Uint8Array | Buffer | string) => {
    const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
    if (!localPath) throw new Error("Upload path escaped storage root");
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    if (typeof value === "string") {
      fs.writeFileSync(localPath, value, "utf-8");
    } else {
      fs.writeFileSync(localPath, Buffer.from(value));
    }
  };

  const SUPABASE_DIRECT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
  const MAX_UPLOAD_CHUNKS = 50_000;

  const saveUploadBuffer = async (name: string, value: Uint8Array | Buffer | string, type: string): Promise<void> => {
    const key = normalizeStorageKey(name);
    if (!key || !isSupportedServeKey(key)) throw new Error("Invalid or unsupported media storage key");
    const byteLength =
      typeof value === "string"
        ? Buffer.byteLength(value, "utf-8")
        : value.byteLength;
    if (byteLength > MAX_UPLOAD_FILE_BYTES) {
      throw new Error("Uploaded media payload exceeds size limit");
    }
    if (useSupabase && bucket && byteLength <= SUPABASE_DIRECT_UPLOAD_MAX_BYTES) {
      try {
        const body = typeof value === "string" ? value : new Blob([new Uint8Array(value)], { type });
        const { error } = await bucket.upload(key, body, { contentType: type, upsert: true });
        if (!error) {
          const staleLocal = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
          if (staleLocal && fs.existsSync(staleLocal)) {
            try { fs.unlinkSync(staleLocal); } catch {}
          }
          return;
        }
        console.warn("[MastiBase] Supabase asset upload failed, using local fallback:", error.message);
      } catch (err: any) {
        console.warn("[MastiBase] Supabase asset upload threw, using local fallback:", err?.message || err);
      }
    }
    writeUploadBufferLocally(key, value);
  };

  const resolveLocalUploadPath = (name: string): string | null => {
    const key = normalizeStorageKey(name);
    if (!key) return null;
    const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
    return localPath && fs.existsSync(localPath) ? localPath : null;
  };

  const saveUploadFile = async (name: string, sourceFilePath: string, type: string): Promise<number> => {
    const key = normalizeStorageKey(name);
    if (!key || !isSupportedServeKey(key)) throw new Error("Invalid or unsupported media storage key");
    const stat = fs.statSync(sourceFilePath);
    if (stat.size > MAX_UPLOAD_FILE_BYTES) {
      throw new Error("Uploaded media payload exceeds size limit");
    }
    if (useSupabase && bucket && stat.size <= SUPABASE_DIRECT_UPLOAD_MAX_BYTES) {
      try {
        const bytes = new Uint8Array(fs.readFileSync(sourceFilePath));
        const { error } = await bucket.upload(key, new Blob([bytes], { type }), { contentType: type, upsert: true });
        if (!error) {
          const staleLocal = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
          if (staleLocal && fs.existsSync(staleLocal) && path.resolve(staleLocal) !== path.resolve(sourceFilePath)) {
            try { fs.unlinkSync(staleLocal); } catch {}
          }
          return stat.size;
        }
        console.warn("[MastiBase] Supabase file upload failed, using local fallback:", error.message);
      } catch (err: any) {
        console.warn("[MastiBase] Supabase file upload threw, using local fallback:", err?.message || err);
      }
    }
    const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
    if (!localPath) throw new Error("Upload path escaped storage root");
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    if (path.resolve(sourceFilePath) !== path.resolve(localPath)) {
      fs.copyFileSync(sourceFilePath, localPath);
    }
    return stat.size;
  };

  const storageBridge: ServerStorageBridge = {
    readUploadBuffer,
    saveUploadBuffer,
    resolveLocalUploadPath,
    saveUploadFile,
    patchMediaRecord: async (mediaId: string, patch: Record<string, any>) => {
      return runWithWriteLock(async () => {
        const { allowSupabaseWrite } = await loadDbState();

        const current = db.getMediaById(mediaId);
        if (!current) return null;

        const mergedPatch: Record<string, any> = { ...patch };
        if (patch["qualityFiles"]) {
          mergedPatch["qualityFiles"] = { ...(current.qualityFiles || {}), ...patch["qualityFiles"] };
        }
        if (patch["qualitySizes"]) {
          mergedPatch["qualitySizes"] = { ...(current.qualitySizes || {}), ...patch["qualitySizes"] };
        }
        if (patch["hlsFiles"]) {
          mergedPatch["hlsFiles"] = { ...(current.hlsFiles || {}), ...patch["hlsFiles"] };
        }

        const updated = db.updateMediaFile(mediaId, mergedPatch as any);
        if (db.__dirty) {
          mediaAccessCache.clear();
          if (useSupabase && supabaseAdmin) {
            if (allowSupabaseWrite) {
              const nextUpdatedAt = computeNextUpdatedAt();
              const { data: savedRow, error } = await supabaseAdmin
                .from("app_state")
                .upsert({ id: 1, data: db.__snapshot() as any, updated_at: nextUpdatedAt })
                .select("updated_at")
                .maybeSingle();
              if (error) {
                lastKnownAppStateUpdatedAt = null;
                supabaseHydrated = false;
                console.error("[MastiBase] Failed to save background quality state:", error.message);
              } else {
                supabaseHydrated = true;
                lastKnownAppStateUpdatedAt = savedRow?.updated_at || nextUpdatedAt;
              }
            }
          } else {
            persistLocalStateFile();
          }
          db.__dirty = false;
        }
        return updated;
      });
    },
  };

  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  if (!headers["host"]) {
    headers["host"] = url.host;
  }
  if (!headers["x-forwarded-proto"]) {
    headers["x-forwarded-proto"] = url.protocol.replace(":", "");
  }

  const query: Record<string, any> = {};
  url.searchParams.forEach((v, k) => {
    if (k in query) query[k] = ([] as any[]).concat(query[k], v);
    else query[k] = v;
  });

  let body: any = {};
  let formData: FormData | undefined;
  const ct = headers["content-type"] || "";
  if (!["GET", "HEAD"].includes(request.method)) {
    try {
      if (ct.includes("application/json")) body = await request.json();
      else if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
        formData = await request.formData();
        formData.forEach((v, k) => {
          if (typeof v === "string") body[k] = k in body ? ([] as any[]).concat(body[k], v) : v;
        });
      } else {
        const t = await request.text();
        if (t) { try { body = JSON.parse(t); } catch { body = t; } }
      }
    } catch {
      body = {};
    }
  }

  const isReadOnly = request.method === "GET" || request.method === "HEAD";

  const executeWithDb = async (): Promise<Response> => {
    const { allowSupabaseWrite, roleMap } = await loadDbStateWithRoles();
    if (!isTestRuntimeEnv()) {
      setTimeout(() => {
        try {
          schedulePendingVideosSweep(storageBridge);
        } catch {
          // Background sweep must never disrupt request lifecycle
        }
      }, 50);
    }

    const req: any = {
      method: request.method,
      url: url.pathname + url.search,
      originalUrl: url.pathname + url.search,
      path: url.pathname,
      baseUrl: "",
      query,
      params: {},
      body,
      headers,
      protocol: headers["x-forwarded-proto"],
      hostname: url.hostname,
      ip: headers["cf-connecting-ip"] || headers["x-forwarded-for"] || "",
      _formData: formData,
      _preVerifiedAuth: {
        ...preVerifiedAuth,
        roleMap,
      },
      get(n: string) { return headers[n.toLowerCase()]; },
      header(n: string) { return headers[n.toLowerCase()]; },
      _saveUpload: async (name: string, file: File, type: string) => {
        const key = normalizeStorageKey(name);
        const normalizedMime = normalizeUploadedMime(type);
        if (!key || !isSupportedServeKey(key) || !normalizedMime || normalizedMime === "application/octet-stream") {
          throw new Error("Unsupported or unsafe upload file type");
        }
        if (typeof file?.size === "number" && file.size > MAX_UPLOAD_FILE_BYTES) {
          throw new Error("Uploaded file exceeds size limit");
        }
        const headBytes = new Uint8Array(await file.slice(0, 512).arrayBuffer());
        const sigCheck = validateUploadedFileBytes(key, headBytes);
        if (!sigCheck.ok) {
          throw new Error(sigCheck.error);
        }
        if (typeof file?.size === "number" && file.size > SUPABASE_DIRECT_UPLOAD_MAX_BYTES && typeof file.stream === "function") {
          const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
          if (!localPath) throw new Error("Upload path escaped storage root");
          fs.mkdirSync(path.dirname(localPath), { recursive: true });
          const tmpPath = `${localPath}.part.${Date.now()}`;
          try {
            await pipeline(Readable.fromWeb(file.stream() as any), fs.createWriteStream(tmpPath));
            fs.renameSync(tmpPath, localPath);
            return;
          } catch (err) {
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
            throw err;
          }
        }
        const ab = await file.arrayBuffer();
        const bytes = new Uint8Array(ab);
        if (bytes.byteLength > MAX_UPLOAD_FILE_BYTES) {
          throw new Error("Uploaded file exceeds size limit");
        }
        if (useSupabase && bucket && bytes.byteLength <= SUPABASE_DIRECT_UPLOAD_MAX_BYTES) {
          try {
            const { error } = await bucket.upload(key, new Blob([bytes], { type: normalizedMime }), {
              contentType: normalizedMime,
              upsert: true,
            });
            if (!error) {
              const staleLocal = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
              if (staleLocal && fs.existsSync(staleLocal)) {
                try { fs.unlinkSync(staleLocal); } catch {}
              }
              return;
            }
            console.warn("[MastiBase] Supabase file upload failed, falling back to local storage:", error.message);
          } catch (err: any) {
            console.warn("[MastiBase] Supabase file upload threw, falling back to local storage:", err?.message || err);
          }
        }
        writeUploadBufferLocally(key, bytes);
      },
      _saveUploadBuffer: saveUploadBuffer,
      _readUploadBuffer: readUploadBuffer,
      _readUploadText: async (name: string) => {
        const bytes = await readUploadBuffer(name);
        return new TextDecoder().decode(bytes);
      },
      _saveUploadChunk: async (uploadId: string, chunkIndex: number, totalChunks: number, bytes: Uint8Array, ownerId: string) => {
        const badReq = (msg: string, code = 400) => {
          const e: any = new Error(msg);
          e.statusCode = code;
          return e;
        };
        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
          throw badReq("Invalid uploadId");
        }
        if (!Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS || chunkIndex < 0 || chunkIndex >= totalChunks) {
          throw badReq("Invalid chunk index or totalChunks");
        }
        if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1024 * 1024) {
          throw badReq("Invalid chunk size", bytes.byteLength > 16 * 1024 * 1024 ? 413 : 400);
        }
        const chunkRelPath = `${uploadId}/part_${chunkIndex}`;
        const chunkPath = resolveContainedPath(LOCAL_CHUNKS_DIR, chunkRelPath);
        if (!chunkPath) throw badReq("Chunk path escaped storage root");
        // Unfinished uploads are owned, size-capped as parts arrive and cleared when abandoned.
        stageUploadChunk({
          root: LOCAL_CHUNKS_DIR,
          uploadDir: path.dirname(chunkPath),
          chunkPath,
          ownerId,
          bytes,
          maxUploadBytes: MAX_UPLOAD_FILE_BYTES,
        });
      },
      _assembleUploadChunks: async (uploadId: string, totalChunks: number, storedName: string, mimeType: string, ownerId: string) => {
        const badReq = (msg: string, code = 400) => {
          const e: any = new Error(msg);
          e.statusCode = code;
          return e;
        };
        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
          throw badReq("Invalid uploadId");
        }
        if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS) {
          throw badReq("Invalid totalChunks");
        }
        const key = normalizeStorageKey(storedName);
        const normalizedMime = normalizeUploadedMime(mimeType);
        if (!key || !isSupportedServeKey(key) || !normalizedMime || normalizedMime === "application/octet-stream") {
          throw badReq("Unsupported or unsafe upload file type");
        }
        const chunkDir = resolveContainedPath(LOCAL_CHUNKS_DIR, uploadId);
        if (!chunkDir) throw badReq("Chunk dir escaped storage root");
        assertUploadOwner(chunkDir, ownerId);

        const partPaths: string[] = [];
        let totalSize = 0;
        const headChunks: Buffer[] = [];
        let headLen = 0;

        for (let i = 0; i < totalChunks; i++) {
          const partPath = resolveContainedPath(LOCAL_CHUNKS_DIR, `${uploadId}/part_${i}`);
          if (!partPath || !fs.existsSync(partPath)) {
            throw badReq(`Missing upload chunk ${i + 1} of ${totalChunks}`);
          }
          const st = fs.statSync(partPath);
          totalSize += st.size;
          if (totalSize > MAX_UPLOAD_FILE_BYTES) {
            try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch {}
            throw badReq("Uploaded file exceeds size limit", 413);
          }
          if (headLen < 512 && st.size > 0) {
            const need = Math.min(512 - headLen, st.size);
            const sliceBuf = Buffer.alloc(need);
            const fd = fs.openSync(partPath, "r");
            try {
              const read = fs.readSync(fd, sliceBuf, 0, need, 0);
              if (read > 0) {
                headChunks.push(sliceBuf.subarray(0, read));
                headLen += read;
              }
            } finally {
              fs.closeSync(fd);
            }
          }
          partPaths.push(partPath);
        }

        const headBuf = Buffer.concat(headChunks, headLen);
        const sigCheck = validateUploadedFileBytes(key, new Uint8Array(headBuf.buffer, headBuf.byteOffset, headBuf.byteLength));
        if (!sigCheck.ok) {
          try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch {}
          throw badReq(sigCheck.error);
        }

        const localPath = resolveContainedPath(LOCAL_UPLOADS_DIR, key);
        if (!localPath) {
          try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch {}
          throw new Error("Upload path escaped storage root");
        }
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        const tmpTargetPath = `${localPath}.assembling.${Date.now()}`;
        const outFd = fs.openSync(tmpTargetPath, "w");
        try {
          for (const partPath of partPaths) {
            const partBuf = fs.readFileSync(partPath);
            let offset = 0;
            while (offset < partBuf.byteLength) {
              offset += fs.writeSync(outFd, partBuf, offset, partBuf.byteLength - offset);
            }
          }
        } catch (err) {
          try { fs.closeSync(outFd); } catch {}
          try { if (fs.existsSync(tmpTargetPath)) fs.unlinkSync(tmpTargetPath); } catch {}
          throw err;
        }
        fs.closeSync(outFd);
        fs.renameSync(tmpTargetPath, localPath);

        if (useSupabase && bucket && totalSize <= SUPABASE_DIRECT_UPLOAD_MAX_BYTES) {
          try {
            const fullBytes = new Uint8Array(fs.readFileSync(localPath));
            const { error } = await bucket.upload(key, new Blob([fullBytes], { type: normalizedMime }), {
              contentType: normalizedMime,
              upsert: true,
            });
            if (error) {
              console.warn("[MastiBase] Supabase chunked upload failed, serving from local disk:", error.message);
            }
          } catch (err: any) {
            console.warn("[MastiBase] Supabase chunked upload threw, serving from local disk:", err?.message || err);
          }
        }

        try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch {}
        const diskBlob = typeof (fs as any).openAsBlob === "function"
          ? await (fs as any).openAsBlob(localPath, { type: normalizedMime })
          : new Blob([new Uint8Array(fs.readFileSync(localPath))], { type: normalizedMime });
        return {
          size: totalSize,
          blob: diskBlob,
        };
      },
      _scheduleAutoQuality: (mediaId: string) => scheduleServerAutoQuality(mediaId, storageBridge),
      _sweepPendingAutoQuality: () => {
        if (!isTestRuntimeEnv()) {
          setTimeout(() => {
            try { schedulePendingVideosSweep(storageBridge); } catch {}
          }, 25);
        }
      },
    };
    const res = createRes();

    const result: any = await (app as any).handle(req, res);
    if (!res.ended) {
      if (result?.err) {
        console.error("[MastiBase] Unhandled error:", result.err);
        const status = Number(result.err?.statusCode || result.err?.status) || 400;
        res.status(status >= 400 && status < 600 ? status : 500).json({
          success: false,
          error: result.err?.message || "Server error",
        });
      } else {
        res.status(404).json({ success: false, error: "Endpoint not found" });
      }
    }

    if (!isReadOnly && (apiPath.startsWith("/api/admin") || apiPath.startsWith("/api/keys") || apiPath.startsWith("/api/auth"))) {
      clearAuthAndRoleCaches(apiPath.startsWith("/api/admin"));
    }

    if (db.__dirty) {
      mediaAccessCache.clear();
      const deletedKeys = db.consumeDeletedUploadKeys();
      if (deletedKeys.length > 0) {
        if (useSupabase && bucket) {
          try {
            await bucket.remove(deletedKeys);
          } catch (err) {
            console.warn("[MastiBase] Failed to remove deleted upload keys from cloud storage:", err);
          }
        }
        for (const k of deletedKeys) {
          const p = resolveContainedPath(LOCAL_UPLOADS_DIR, k);
          if (p && fs.existsSync(p)) {
            try { fs.unlinkSync(p); } catch {}
          }
        }
      }
      if (useSupabase && supabaseAdmin && allowSupabaseWrite) {
        try {
          const nextUpdatedAt = computeNextUpdatedAt();
          const { data: savedRow, error } = await supabaseAdmin
            .from("app_state")
            .upsert({ id: 1, data: db.__snapshot() as any, updated_at: nextUpdatedAt })
            .select("updated_at")
            .maybeSingle();
          if (error) {
            lastKnownAppStateUpdatedAt = null;
            supabaseHydrated = false;
            console.warn("[MastiBase] Failed to save data to Supabase, persisting locally:", error.message);
            persistLocalStateFile();
          } else {
            supabaseHydrated = true;
            lastKnownAppStateUpdatedAt = savedRow?.updated_at || nextUpdatedAt;
          }
        } catch (err: any) {
          lastKnownAppStateUpdatedAt = null;
          supabaseHydrated = false;
          console.warn("[MastiBase] Supabase save threw, persisting locally:", err?.message || err);
          persistLocalStateFile();
        }
      } else {
        persistLocalStateFile();
      }
      db.__dirty = false;
    }

    const out = new Headers(res.headers);
    Object.entries(CORS).forEach(([k, v]) => { if (!out.has(k)) out.set(k, v); });
    const isHlsOrStreamRoute =
      url.pathname.startsWith("/api/v1/hls/") ||
      url.pathname.startsWith("/api/hls/") ||
      url.pathname.startsWith("/api/v1/media/stream/") ||
      url.pathname.startsWith("/api/media/stream/");
    if (!url.pathname.startsWith("/uploads/") && !isHlsOrStreamRoute) {
      out.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      out.set("Pragma", "no-cache");
      out.set("Expires", "0");
    }
    return new Response(request.method === "HEAD" ? null : res.body, { status: res.statusCode, headers: out });
  };

  if (isReadOnly) {
    // Ensure GET waits for any in-flight write commit so latest social/profile data is returned.
    await writeTail;
    return executeWithDb();
  }

  return runWithWriteLock(executeWithDb);
}
