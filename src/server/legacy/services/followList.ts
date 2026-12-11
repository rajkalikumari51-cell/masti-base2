// Follower / following lists are visible to any signed-in user (like the counts),
// but other viewers only ever get public profile fields: never an email address.
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const scrub = (value: unknown): unknown =>
  typeof value === 'string' && EMAIL_LIKE.test(value.trim()) ? '' : value;

export function toPublicFollowEntry<T extends Record<string, any>>(entry: T): T {
  const out: Record<string, any> = { ...entry };
  for (const key of ['followerId', 'followingId', 'followerName', 'followingName', 'name', 'username']) {
    if (key in out) out[key] = scrub(out[key]);
  }
  delete out['email'];
  return out as T;
}
