// Limits for the temporary folder that holds the parts of an upload in progress.
// Parts are not app data: they only exist until the upload is finished, so an
// upload that was abandoned may be cleared to keep the disk from filling up.
import fs from 'node:fs';
import path from 'node:path';

export const CHUNK_STAGING_IDLE_MS = 2 * 60 * 60 * 1000;
export const MAX_OPEN_UPLOADS_PER_OWNER = 8;
export const MIN_FREE_DISK_BYTES = 256 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 60 * 1000;
const META_FILE = '.upload.json';

type StagingMeta = { owner: string; bytes: number; updatedAt: number };

export class ChunkStagingError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

let lastSweepAt = 0;

function readMeta(dir: string): StagingMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf-8'));
    if (parsed && typeof parsed.owner === 'string') {
      return {
        owner: parsed.owner,
        bytes: Math.max(0, Number(parsed.bytes) || 0),
        updatedAt: Number(parsed.updatedAt) || 0,
      };
    }
  } catch {}
  return null;
}

function writeMeta(dir: string, meta: StagingMeta): void {
  fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta));
}

function lastActivityMs(dir: string, meta: StagingMeta | null): number {
  if (meta?.updatedAt) return meta.updatedAt;
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

function listUploadDirs(root: string): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

/** Removes uploads nobody has added a part to for CHUNK_STAGING_IDLE_MS. */
export function sweepAbandonedUploads(root: string, now = Date.now(), force = false): number {
  if (!force && now - lastSweepAt < SWEEP_INTERVAL_MS) return 0;
  lastSweepAt = now;
  let removed = 0;
  for (const dir of listUploadDirs(root)) {
    if (now - lastActivityMs(dir, readMeta(dir)) > CHUNK_STAGING_IDLE_MS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      } catch {}
    }
  }
  return removed;
}

function freeDiskBytes(root: string): number | null {
  try {
    const statfs = (fs as any).statfsSync;
    if (typeof statfs !== 'function') return null;
    const info = statfs(root);
    const free = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/**
 * Saves one part of an upload. The upload belongs to the account that sent its
 * first part, its total size is capped while parts arrive (not only at the end),
 * each account may keep only a few unfinished uploads, and the disk keeps a reserve.
 */
export function stageUploadChunk(params: {
  root: string;
  uploadDir: string;
  chunkPath: string;
  ownerId: string;
  bytes: Uint8Array;
  maxUploadBytes: number;
  now?: number;
}): void {
  const { root, uploadDir, chunkPath, bytes, maxUploadBytes } = params;
  const ownerId = String(params.ownerId || '').trim();
  const now = params.now ?? Date.now();
  if (!ownerId) throw new ChunkStagingError('Sign in to upload.', 401);

  fs.mkdirSync(root, { recursive: true });
  sweepAbandonedUploads(root, now);

  const isNewUpload = !fs.existsSync(uploadDir);
  let meta = isNewUpload ? null : readMeta(uploadDir);
  if (meta && meta.owner !== ownerId) {
    throw new ChunkStagingError('This upload belongs to another account.', 403);
  }

  if (isNewUpload) {
    let openForOwner = 0;
    for (const dir of listUploadDirs(root)) {
      if (readMeta(dir)?.owner === ownerId) openForOwner += 1;
    }
    if (openForOwner >= MAX_OPEN_UPLOADS_PER_OWNER) {
      throw new ChunkStagingError('Too many unfinished uploads. Finish or wait for the earlier ones first.', 429);
    }
  }

  let previousSize = 0;
  try {
    previousSize = fs.statSync(chunkPath).size;
  } catch {}
  const currentBytes = meta?.bytes ?? 0;
  const nextBytes = Math.max(0, currentBytes - previousSize) + bytes.byteLength;
  if (nextBytes > maxUploadBytes) {
    try { fs.rmSync(uploadDir, { recursive: true, force: true }); } catch {}
    throw new ChunkStagingError('Uploaded file exceeds size limit', 413);
  }

  const free = freeDiskBytes(root);
  if (free !== null && free - bytes.byteLength < MIN_FREE_DISK_BYTES) {
    throw new ChunkStagingError('Server storage is full right now. Please try again later.', 507);
  }

  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(chunkPath, Buffer.from(bytes));
  meta = { owner: ownerId, bytes: nextBytes, updatedAt: now };
  writeMeta(uploadDir, meta);
}

/** Only the account that started an upload may finish it. */
export function assertUploadOwner(uploadDir: string, ownerId: string): void {
  const meta = readMeta(uploadDir);
  if (meta && meta.owner !== String(ownerId || '').trim()) {
    throw new ChunkStagingError('This upload belongs to another account.', 403);
  }
}
