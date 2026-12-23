// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { db, runInDatabaseContext } from '../db';
import { canReplayDatabaseAction, commitSnapshot, SnapshotConflict } from './requestState';

describe('Concurrent account requests', () => {
  it('keeps each user snapshot and dirty flag separate while another request is suspended', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const alice = runInDatabaseContext(async () => {
      db.__hydrate({ users: [{ id: 'alice', name: 'Alice' }], notifications: [] });
      db.__dirty = true;
      await gate;
      expect(db.getUsers().map(user => user.id)).toEqual(['alice']);
      expect(db.__dirty).toBe(true);
    });
    await runInDatabaseContext(async () => {
      db.__hydrate({ users: [{ id: 'bob', name: 'Bob' }], notifications: [] });
      db.__dirty = false;
      await Promise.resolve();
      expect(db.getUsers().map(user => user.id)).toEqual(['bob']);
      expect(db.__dirty).toBe(false);
    });
    release();
    await alice;
  });

  it('rejects a stale save instead of overwriting the other user, then saves a freshly recomputed action', async () => {
    let version = '2026-12-22T00:00:00.000Z';
    let stored = { users: ['alice', 'bob'], likes: [] as string[] };
    const client = {
      from: (_table: string) => ({ update: (value: { data: unknown; updated_at: string }) => ({
        eq: (_id: string, _value: string | number) => ({ eq: (_column: string, expected: string) => ({
          select: (_columns: string) => ({ maybeSingle: async () => {
            if (expected !== version) return { data: null, error: null };
            stored = structuredClone(value.data) as typeof stored;
            version = value.updated_at;
            return { data: { updated_at: version }, error: null };
          } }),
        }) }),
      }) }),
    };
    const initial = version;
    await commitSnapshot(client, { ...stored, likes: ['alice'] }, initial);
    await expect(commitSnapshot(client, { users: ['alice', 'bob'], likes: ['bob'] }, initial)).rejects.toBeInstanceOf(SnapshotConflict);
    expect(stored.likes).toEqual(['alice']);
    await commitSnapshot(client, { ...stored, likes: [...stored.likes, 'bob'] }, version);
    expect(stored).toEqual({ users: ['alice', 'bob'], likes: ['alice', 'bob'] });
  });

  it('never automatically repeats uploads, payments, sign-in or call-signal consumption', () => {
    for (const path of ['/api/media/upload', '/api/auth/firebase-login', '/api/social/monetization/payout', '/api/social/call/signal']) {
      expect(canReplayDatabaseAction('POST', path)).toBe(false);
    }
    expect(canReplayDatabaseAction('GET', '/api/social/call/signals/alice')).toBe(false);
    expect(canReplayDatabaseAction('POST', '/api/social/like')).toBe(true);
    expect(canReplayDatabaseAction('POST', '/api/videos/social/comments/comment1/like')).toBe(true);
  });

  it('retries companion-app database-only aliases but never file, financial or live-signal operations', () => {
    for (const action of ['like', 'save', 'comments', 'share', 'view', 'watch', 'report']) {
      expect(canReplayDatabaseAction('POST', `/api/videos/social/videos/video1/${action}`)).toBe(true);
    }
    for (const action of ['follow', 'block', 'mute']) {
      expect(canReplayDatabaseAction('POST', `/api/videos/social/users/user1/${action}`)).toBe(true);
    }
    expect(canReplayDatabaseAction('PUT', '/api/videos/social/profile/me')).toBe(true);
    expect(canReplayDatabaseAction('DELETE', '/api/videos/social/search/history')).toBe(true);
    expect(canReplayDatabaseAction('POST', '/api/videos/watch')).toBe(true);
    expect(canReplayDatabaseAction('POST', '/api/videos/view')).toBe(true);
    for (const path of ['/api/videos/upload', '/api/videos/video1/quality/360p', '/api/videos/video1/hls/360p',
      '/api/videos/social/monetization/payout', '/api/videos/social/monetization/earn', '/api/videos/social/live/video1/count']) {
      expect(canReplayDatabaseAction('POST', path)).toBe(false);
    }
  });

  it('keeps all three simultaneous users likes and the creators notifications after conflict retries', async () => {
    let version = '2026-12-22T00:00:00.000Z';
    let stored: unknown = {
      users: ['creator', 'alice', 'bob', 'charlie'].map(id => ({ id, name: id, role: 'user' })),
      media_files: [{ id: 'video1', userId: 'creator', originalName: 'video.mp4', likesCount: 0 }],
      likes: [], notifications: [],
    };
    const client = {
      from: (_table: string) => ({ update: (value: { data: unknown; updated_at: string }) => ({
        eq: (_id: string, _value: string | number) => ({ eq: (_column: string, expected: string) => ({
          select: (_columns: string) => ({ maybeSingle: async () => {
            if (expected !== version) return { data: null, error: null };
            stored = structuredClone(value.data);
            version = value.updated_at;
            return { data: { updated_at: version }, error: null };
          } }),
        }) }),
      }) }),
    };
    await Promise.all(['alice', 'bob', 'charlie'].map(id => runInDatabaseContext(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const expected = version;
        db.__hydrate(structuredClone(stored));
        await Promise.resolve(); // Make all three requests initially read the same version.
        db.toggleLike('video1', id, id);
        try { await commitSnapshot(client, db.__snapshot(), expected); return; }
        catch (error) { if (!(error instanceof SnapshotConflict)) throw error; }
      }
      throw new Error('Simultaneous action did not save');
    })));
    runInDatabaseContext(() => {
      db.__hydrate(stored);
      expect(db.getMediaLikes('video1').map(like => like.userId).sort()).toEqual(['alice', 'bob', 'charlie']);
      expect(db.getUserNotifications('creator')).toHaveLength(3);
      for (const id of ['alice', 'bob', 'charlie']) expect(db.getUserNotifications(id)).toHaveLength(0);
      expect(db.getUsers()).toHaveLength(4);
    });
  });
});