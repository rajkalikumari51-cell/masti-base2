<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

- Encode video variants within browser event handlers using dynamically imported Mediabunny, falling back to a single-threaded app-hosted FFmpeg WASM worker when native browser encoding is unavailable; the hosted server cannot run native encoders.
- Persist separately encoded MP4 variants through the existing owner/admin upload endpoint and verify MP4 dimensions before accepting them; selected resolutions must never silently serve the original.
- Build all feed/search/bookmark quality options from persisted qualityFiles, not theoretical presets; every advertised quality must have a saved file.
- Restore player quality preferences only when a saved stream exists for that video; otherwise explicitly select Auto so the label matches playback.
- Keep original-upload and quality-generation failures distinct in the upload queue; retry quality-only failures against the saved media after refreshing persisted variants to avoid duplicate originals.
- Invoke the legacy API and uploads handlers through `createServerOnlyFn`, because TanStack route modules are also included in the client route graph and must not pull server-only code into browser bundles.
- Keep HLS manifest and segment delivery in a dedicated server route; validate stored keys and route private assets through the upload signer so each playlist segment remains accessible.
- Route self-profile updates must use the authenticated user ID and an explicit profile-field allowlist, never a caller-supplied target ID.
- Treat `public.app_state` as server-only; grant access only to `service_role` because its snapshot contains private account and payout records.
- Authenticate protected legacy API paths before hydrating `app_state`; keep anonymous access limited to explicit, sanitized public routes.
- Keep storage signing tokens server-side and proxy byte-range responses through visibility-checked `/uploads` delivery.
- Do not trust client-reported watch time for creator rewards; qualify playback only through server-timed watch sessions.
- Validate HLS segment signatures before saving uploaded segments; extension-based MIME selection is not sufficient.
- Never cap or trim stored collections in `app_state` (history, events, social records); the owner requires all data to persist until they delete it. Short-lived session/token entries may still expire.
- Register the `ADMIN_API_KEY` secret as an owner API key on every `app_state` hydrate and accept it at the API gate, so companion apps holding the owner's configured key stay connected; revocation still wins.
- Serve `/uploads` media without reloading `app_state` per request: reuse the short-lived per-instance media-access memo (cleared on every save) and load the full snapshot only for the owner/admin credential path, because each HLS segment and byte-range request otherwise pays a full data load and playback stalls.
- Fetch stored objects for `/uploads` through the authenticated storage endpoint with the server credential, not a freshly signed link per request; a stable upstream address keeps storage caching effective.
- Variant HLS playlists must address saved segments directly at `/uploads/...` (signed for private videos); keep the segment route only as a fallback, since a redirect per segment doubles latency.
- Only public media may send a cacheable `Cache-Control`; private media stays `private, no-store`.
- Never copy inline (`data:`) pictures into notifications or other per-event records; store the actor ID and resolve the picture on read, because the whole `app_state` snapshot is loaded on every request and each copy slows all API calls.
- Treat an `ADMIN_API_KEY` shorter than 16 characters as unset everywhere, so a truncated secret can never become the owner's master key.
- Follower/following list routes are readable by any signed-in user; non-owner viewers receive entries through `toPublicFollowEntry` (public profile fields only, email-like values scrubbed), because profile counts are public and other apps list them on every profile.
- Store comment likes on the comment record (`likedBy`) and expose only `likesCount`/`isLiked` per viewer through `presentComment`, so likes persist across devices without leaking liker IDs.
- Decide `/uploads` access through `resolveStorageKeyOwner`: the record a file was saved for (storedName, quality, HLS files) controls it, and among posts that only reference a file the oldest wins, so pointing a public post at someone's private file can never unlock it.
- Stage chunked-upload parts only through `stageUploadChunk`: it binds an upload to the account that started it, caps size as parts arrive, limits unfinished uploads per account and clears abandoned ones; these temporary parts are not app data.
- Account recovery must never request a session before the email is verified; the client sends the verification link and signs out, and the server keeps rejecting unverified emails before any account lookup.
- Isolate hosted legacy database state with request-scoped AsyncLocalStorage; never share pending promises or write queues between requests, because a canceled request can stall other users.
- Save legacy snapshots with an atomic updated_at comparison and retry only database-only actions from fresh state; never overwrite concurrent saves or acknowledge temporary-file fallback as a Cloud save.
