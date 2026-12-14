// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { db } from '../db';

function withSnapshotRestored<T>(fn: () => T): T {
  const previous = JSON.parse(JSON.stringify(db.__snapshot()));
  const prevDirty = db.__dirty;
  try {
    return fn();
  } finally {
    db.__hydrate(previous);
    db.__dirty = prevDirty;
  }
}

describe('Fast Data Paths & Cache Invalidation', () => {
  it('updates O(1) engagement counts immediately across like, comment, share, and save mutations', () => {
    withSnapshotRestored(() => {
      db.__hydrate({
        users: [
          { id: 'usr_creator', name: 'Creator', email: 'creator@example.com', role: 'user' },
          { id: 'usr_fan', name: 'Fan', email: 'fan@example.com', role: 'user' },
        ],
        media_files: [
          {
            id: 'med_fast_1',
            userId: 'usr_creator',
            userName: 'Creator',
            originalName: 'fast_reel.mp4',
            storedName: 'fast_reel.mp4',
            mediaType: 'video',
            mimeType: 'video/mp4',
            fileSize: 1024,
            fileUrl: '/uploads/fast_reel.mp4',
            tags: ['reel'],
            folder: 'Creator',
            createdAt: '2026-06-01T00:00:00.000Z',
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
        ],
        likes: [],
        comments: [],
        shares: [],
        saves: [],
      });

      // Warm cache
      expect(db.getMediaEngagementCounts('med_fast_1')).toEqual({
        likesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        savesCount: 0,
      });

      db.toggleLike('med_fast_1', 'usr_fan', 'Fan');
      const comment = db.addComment('med_fast_1', 'usr_fan', 'Fan', 'Awesome reel!');
      db.recordShare('med_fast_1', 'usr_fan', 'whatsapp');
      db.toggleSave('med_fast_1', 'usr_fan');

      expect(db.getMediaEngagementCounts('med_fast_1')).toEqual({
        likesCount: 1,
        commentsCount: 1,
        sharesCount: 1,
        savesCount: 1,
      });

      // Reverse mutations must also invalidate cache immediately
      db.toggleLike('med_fast_1', 'usr_fan', 'Fan');
      db.deleteComment(comment.id, 'usr_fan');
      db.toggleSave('med_fast_1', 'usr_fan');

      expect(db.getMediaEngagementCounts('med_fast_1')).toEqual({
        likesCount: 0,
        commentsCount: 0,
        sharesCount: 1,
        savesCount: 0,
      });
    });
  });

  it('does not dirty DB state on repeated read-only getChallengesForUser calls when metrics are unchanged', () => {
    withSnapshotRestored(() => {
      db.__hydrate({
        users: [
          {
            id: 'usr_monetized',
            name: 'Monetized Creator',
            email: 'mon@example.com',
            role: 'user',
            monetizationStatus: 'active',
            monetizationSettings: { isEnabled: true, monetizationStatus: 'active', walletBalance: 0, totalEarnings: 0 },
          },
        ],
        media_files: [],
        creator_challenges: [
          {
            id: 'chl_fast_1',
            challengeName: 'Speed Check',
            targetMode: 'all',
            originalVideosTarget: 2,
            viewsPerVideoTarget: 10,
            totalViewsTarget: 20,
            startDate: '2025-01-01',
            startTime: '00:00',
            expiryDate: '2099-01-01',
            expiryTime: '00:00',
            startsAt: '2025-01-01T00:00:00.000Z',
            expiresAt: '2099-01-01T00:00:00.000Z',
            bonusAmount: 100,
            status: 'active',
            createdBy: 'usr_rajkali_owner',
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
          },
        ],
        creator_challenge_progress: [],
      });
      db.__dirty = false;

      // First read initializes progress row -> marks dirty
      const first = db.getChallengesForUser('usr_monetized');
      expect(first).toHaveLength(1);
      expect(db.__dirty).toBe(true);

      // Subsequent read with no state changes must NOT trigger another persist/upsert
      db.__dirty = false;
      const second = db.getChallengesForUser('usr_monetized');
      expect(second).toHaveLength(1);
      expect(db.__dirty).toBe(false);
    });
  });

  it('sorts notifications newest-first with Schwartzian timestamps and preserves owner isolation', () => {
    withSnapshotRestored(() => {
      db.__hydrate({
        users: [
          { id: 'usr_owner', name: 'Owner', email: 'owner@example.com', role: 'user' },
          { id: 'usr_other', name: 'Other', email: 'other@example.com', role: 'user', avatarUrl: 'https://cdn.example.com/other.png' },
        ],
        notifications: [
          {
            id: 'n_old',
            userId: 'usr_owner',
            ownerId: 'usr_owner',
            actorId: 'usr_other',
            actorName: 'Other',
            actorAvatar: '',
            type: 'like',
            title: 'Old',
            message: 'Old notif',
            isRead: false,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'n_new',
            userId: 'usr_owner',
            ownerId: 'usr_owner',
            actorId: 'usr_other',
            actorName: 'Other',
            actorAvatar: '',
            type: 'comment',
            title: 'New',
            message: 'New notif',
            isRead: false,
            createdAt: '2026-06-01T00:00:00.000Z',
          },
        ],
      });

      const list = db.getUserNotifications('usr_owner');
      expect(list.map(n => n.id)).toEqual(['n_new', 'n_old']);
      expect(list[0]?.actorAvatar).toBe('https://cdn.example.com/other.png');
    });
  });
});
