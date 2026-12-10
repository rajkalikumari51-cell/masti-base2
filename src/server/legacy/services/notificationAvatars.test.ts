// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { db } from '../db';

const INLINE = 'data:image/jpeg;base64,' + 'A'.repeat(2000);

// Inline pictures must not be copied into every notification: the whole snapshot is
// loaded on each request, so the copies slow every API call down.
describe('notification avatars', () => {
  it('stores no inline picture copy but still returns the actor picture', () => {
    const previousState = JSON.parse(JSON.stringify(db.__snapshot()));
    try {
      db.__hydrate({
        users: [
          { id: 'usr_actor', name: 'Actor', email: 'actor@example.com', avatarUrl: INLINE },
          { id: 'usr_target', name: 'Target', email: 'target@example.com' },
        ],
        notifications: [
          { id: 'notif_old', userId: 'usr_target', actorId: 'usr_actor', actorName: 'Actor', actorAvatar: INLINE, type: 'follow', title: 't', message: 'm', isRead: false, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'notif_gone', userId: 'usr_target', actorId: 'usr_missing', actorName: 'Gone', actorAvatar: INLINE, type: 'follow', title: 't', message: 'm', isRead: false, createdAt: '2026-01-02T00:00:00.000Z' },
        ],
      });

      db.createNotification({ userId: 'usr_target', actorId: 'usr_actor', actorName: 'Actor', type: 'like', title: 'Like', message: 'liked' });

      const stored = db.__snapshot().notifications as any[];
      expect(stored.length).toBe(3);
      expect(stored.find(n => n.id === 'notif_old').actorAvatar).toBe('');
      expect(stored.find(n => n.type === 'like').actorAvatar).toBe('');
      // A picture that exists nowhere else is kept.
      expect(stored.find(n => n.id === 'notif_gone').actorAvatar).toBe(INLINE);

      const shown = db.getUserNotifications('usr_target');
      expect(shown.length).toBe(3);
      for (const n of shown) expect(n.actorAvatar).toBe(INLINE);
    } finally {
      db.__hydrate(previousState);
      db.__dirty = false;
    }
  });
});
