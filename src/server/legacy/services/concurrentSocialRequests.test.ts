// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Simulates a shared Cloud row with independent request snapshots. No live
// accounts, notifications or uploads are created by these tests.
const cloud = vi.hoisted(() => ({
  state: {} as any,
  version: '2026-12-23T00:00:00.000Z',
  conflicts: 0,
}));
vi.mock('./serverAutoQuality', () => ({
  schedulePendingVideosSweep: () => false,
  scheduleServerAutoQuality: () => false,
}));
vi.mock('./firebaseVerify', () => ({
  verifyFirebaseIdToken: async () => { throw new Error('Unexpected external sign-in in fixture test'); },
}));

import { handleLegacy } from '../handler';
import jwt from '../shims/jsonwebtoken';
import { getJwtSecret } from '../middleware/auth';

const actors = ['alice', 'bob', 'charlie'];
beforeEach(() => {
  vi.stubEnv('VITEST', 'false');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SUPABASE_URL', 'https://storage.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-only-key');
  vi.stubEnv('JWT_SECRET', 'test-only-concurrent-requests-secret');
  // Exercise the real Cloud client at its HTTP boundary instead of mocking a
  // dynamically imported module. Every request remains inside this fixture.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const objectResponse = headers.get('accept')?.includes('object+json');
    const respond = (row: unknown) => Response.json(objectResponse ? row : row === null ? [] : [row]);
    if (url.pathname === '/rest/v1/user_roles') return Response.json([]);
    if (url.pathname !== '/rest/v1/app_state') throw new Error(`Unexpected fixture path: ${url.pathname}`);
    if (init?.method === 'PATCH') {
      if (url.searchParams.get('updated_at') !== `eq.${cloud.version}`) {
        cloud.conflicts++;
        return respond(null);
      }
      const value = JSON.parse(String(init.body));
      cloud.state = structuredClone(value.data);
      cloud.version = value.updated_at;
      return respond({ updated_at: cloud.version });
    }
    return respond({ data: structuredClone(cloud.state), updated_at: cloud.version });
  });
  cloud.version = '2026-12-23T00:00:00.000Z';
  cloud.conflicts = 0;
  cloud.state = {
    users: ['creator', ...actors].map(id => ({ id, name: id, username: id, role: 'user' })),
    media_files: [{ id: 'concurrent_video', userId: 'creator', userName: 'creator',
      originalName: 'video.mp4', storedName: 'video.mp4', mediaType: 'video', visibility: 'public' }],
    likes: [], comments: [], saves: [], shares: [], follows: [], notifications: [],
  };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function perform(id: string, path: string, body: object = {}, method = 'POST') {
  const token = jwt.sign({ id }, getJwtSecret(), { expiresIn: '1h' });
  return handleLegacy(new Request(`https://test.local${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

describe('Concurrent companion-app social requests', () => {
  it.each([
    ['like', 'likes', {}],
    ['save', 'saves', {}],
    ['comments', 'comments', { text: 'Saved comment' }],
    ['share', 'shares', { platform: 'copy' }],
  ] as const)('saves all three %s actions once, including notifications after a conflict', async (action, collection, body) => {
    const responses = await Promise.all(actors.map(id => perform(id,
      `/api/v1/videos/social/videos/concurrent_video/${action}`, body)));
    expect(responses.map(response => response.status)).toEqual(action === 'comments' ? [201, 201, 201] : [200, 200, 200]);
    expect(cloud.conflicts).toBeGreaterThan(0);
    expect(cloud.state[collection]).toHaveLength(3);
    expect(cloud.state[collection].map((record: any) => record.userId).sort()).toEqual(actors);
    expect(cloud.state.notifications).toHaveLength(3);
    expect(cloud.state.notifications.every((notification: any) => notification.userId === 'creator')).toBe(true);
  });

  it('saves simultaneous follows without losing a follower or mixing inboxes', async () => {
    const responses = await Promise.all(actors.map(id => perform(id, '/api/videos/social/users/creator/follow')));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(cloud.conflicts).toBeGreaterThan(0);
    expect(cloud.state.follows.map((follow: any) => follow.followerId).sort()).toEqual(actors);
    expect(cloud.state.notifications).toHaveLength(3);
    expect(cloud.state.notifications.every((notification: any) => notification.userId === 'creator')).toBe(true);
  });

  it('saves simultaneous self-profile edits only to their authenticated accounts', async () => {
    const responses = await Promise.all(actors.map(id => perform(id, '/api/videos/social/profile/me',
      { name: `${id} updated`, userId: 'creator' }, 'PUT')));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(cloud.conflicts).toBeGreaterThan(0);
    for (const id of actors) expect(cloud.state.users.find((user: any) => user.id === id).name).toBe(`${id} updated`);
    expect(cloud.state.users.find((user: any) => user.id === 'creator').name).toBe('creator');
  });
});