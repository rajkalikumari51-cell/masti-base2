// Decides which media record controls access to a stored upload key.
//
// A record that merely points at a file (poster, thumbnail, soundtrack, file URL)
// must never override the record the file was saved for; otherwise a user could
// reference someone else's private file from their own public post and unlock it.
import { normalizeStorageKey } from './videoQuality';

export type StorageKeyOwner = {
  found: boolean;
  isPrivate: boolean;
  ownerId: string;
  mediaId: string;
  tokenVersion: number;
};

const NOT_FOUND: StorageKeyOwner = { found: false, isPrivate: false, ownerId: '', mediaId: '', tokenVersion: 1 };

function ownsKey(media: any, safeKey: string): boolean {
  if (typeof media?.storedName === 'string' && normalizeStorageKey(media.storedName) === safeKey) return true;
  if (media?.qualityFiles && Object.values(media.qualityFiles).some((v) => v === safeKey)) return true;
  if (media?.hlsFiles) {
    for (const entry of Object.values(media.hlsFiles) as any[]) {
      if (!entry) continue;
      if (
        entry.playlist === safeKey ||
        entry.initSegment === safeKey ||
        (Array.isArray(entry.segments) && entry.segments.includes(safeKey))
      ) {
        return true;
      }
    }
  }
  return false;
}

function createdAtMs(media: any): number {
  const ms = Date.parse(String(media?.createdAt || ''));
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

// Oldest record wins (a file exists before anyone else can learn its address);
// on an exact tie the private record wins so access is never widened.
function pickController(candidates: any[]): any | undefined {
  let best: any | undefined;
  for (const media of candidates) {
    if (!best) {
      best = media;
      continue;
    }
    const a = createdAtMs(media);
    const b = createdAtMs(best);
    if (a < b || (a === b && media.visibility === 'private' && best.visibility !== 'private')) {
      best = media;
    }
  }
  return best;
}

export function resolveStorageKeyOwner(mediaList: any[], safeKey: string): StorageKeyOwner {
  if (!safeKey) return NOT_FOUND;
  const encodedKey = safeKey.split('/').map(encodeURIComponent).join('/');
  const suffixPlain = `/uploads/${safeKey}`;
  const suffixEncoded = `/uploads/${encodedKey}`;
  const matchesUrl = (raw?: unknown) => {
    if (!raw || typeof raw !== 'string') return false;
    const withoutQuery = (raw.split('?')[0] ?? '').split('#')[0] ?? '';
    return withoutQuery.endsWith(suffixPlain) || withoutQuery.endsWith(suffixEncoded);
  };

  const owners: any[] = [];
  const referrers: any[] = [];
  for (const media of mediaList) {
    if (!media) continue;
    if (ownsKey(media, safeKey)) {
      owners.push(media);
    } else if (
      matchesUrl(media.fileUrl) ||
      matchesUrl(media.videoUrl) ||
      matchesUrl(media.posterUrl) ||
      matchesUrl(media.thumbnailUrl) ||
      matchesUrl(media.music?.url)
    ) {
      referrers.push(media);
    }
  }

  const controller = pickController(owners.length > 0 ? owners : referrers);
  if (!controller) return NOT_FOUND;
  return {
    found: true,
    isPrivate: controller.visibility === 'private',
    ownerId: controller.userId,
    mediaId: controller.id,
    tokenVersion: Math.max(1, Math.floor(Number(controller.tokenVersion) || 1)),
  };
}
