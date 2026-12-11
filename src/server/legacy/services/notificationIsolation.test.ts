// @vitest-environment node
import { describe, expect, it } from 'vitest';
import jwt from '../shims/jsonwebtoken';
import app from '../app';
import { db } from '../db';
import { getJwtSecret } from '../middleware/auth';
import { createRes } from '../shims/express';

const ADMIN_ID = 'usr_notif_admin';
const ADMIN_EMAIL = 'rajkalikumar8789@gmail.com';
const ADMIN_KEY = 'mb_live_notif_admin_key_123456';

const USER_A_ID = 'usr_notif_alice';
const USER_A_EMAIL = 'rahul@gmail.com';
const USER_A_FB = 'fb_notif_alice_111';
const USER_A_KEY = 'mb_live_notif_alice_key_123456';

const USER_B_ID = 'usr_notif_bob';
const USER_B_EMAIL = 'rahul@yahoo.com';
const USER_B_FB = 'fb_notif_bob_222';
const USER_B_KEY = 'mb_live_notif_bob_key_654321';

function withIsolatedDb<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = JSON.parse(JSON.stringify(db.__snapshot()));
  db.__hydrate({
    users: [
      {
        id: ADMIN_ID,
        firebaseUid: 'fb_notif_admin',
        name: 'Admin Owner',
        username: 'adminowner',
        email: ADMIN_EMAIL,
        role: 'admin',
        apiKey: ADMIN_KEY,
      },
      {
        id: USER_A_ID,
        firebaseUid: USER_A_FB,
        name: 'Rahul Gmail',
        username: 'rahul',
        email: USER_A_EMAIL,
        role: 'user',
        apiKey: USER_A_KEY,
      },
      {
        id: USER_B_ID,
        firebaseUid: USER_B_FB,
        name: 'Rahul Yahoo',
        username: 'rahul_bob',
        email: USER_B_EMAIL,
        role: 'user',
        apiKey: USER_B_KEY,
      },
    ],
    api_keys: [
      { id: 'key_na', userId: ADMIN_ID, keyName: 'Admin', key: ADMIN_KEY, createdAt: new Date().toISOString() },
      { id: 'key_a', userId: USER_A_ID, keyName: 'Alice', key: USER_A_KEY, createdAt: new Date().toISOString() },
      { id: 'key_b', userId: USER_B_ID, keyName: 'Bob', key: USER_B_KEY, createdAt: new Date().toISOString() },
    ],
    notifications: [],
  });
  db.__dirty = false;

  const restore = () => {
    db.__dirty = false;
    db.__hydrate(prev);
    db.__dirty = false;
  };

  return Promise.resolve()
    .then(fn)
    .then(
      res => {
        restore();
        return res;
      },
      err => {
        restore();
        throw err;
      }
    );
}

async function callApp(method: string, reqPath: string, headers: Record<string, string> = {}, body?: any) {
  const [pathname, rawQuery = ''] = reqPath.split('?', 2);
  const query: Record<string, string> = {};
  if (rawQuery) {
    new URLSearchParams(rawQuery).forEach((v, k) => {
      query[k] = v;
    });
  }
  const req: any = {
    method,
    url: reqPath,
    originalUrl: reqPath,
    path: pathname,
    baseUrl: '',
    query,
    params: {},
    body: body || {},
    headers: { host: 'test.local', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) },
    protocol: 'https',
    hostname: 'test.local',
    ip: '127.0.0.1',
    get(n: string) {
      return this.headers[n.toLowerCase()];
    },
    header(n: string) {
      return this.headers[n.toLowerCase()];
    },
  };
  const res = createRes();
  await (app as any).handle(req, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

function signUserToken(user: { id: string; email: string; role: string }) {
  return jwt.sign(user, getJwtSecret(), { expiresIn: '1h' });
}

describe('Permanent Owner-Isolated Notifications', () => {
  it('saves every Masti Video notification permanently until deleted and routes strictly to the exact owner inbox', async () => {
    await withIsolatedDb(async () => {
      const masterHeaders = { 'x-api-key': ADMIN_KEY };
      const authA = { Authorization: `Bearer ${signUserToken({ id: USER_A_ID, email: USER_A_EMAIL, role: 'user' })}` };
      const authB = { Authorization: `Bearer ${signUserToken({ id: USER_B_ID, email: USER_B_EMAIL, role: 'user' })}` };

      // 1. Masti Video pushes a 'like' notification for User A via /api/v1/social/notifications/create
      //    WITHOUT explicit actorId (must NOT be dropped as a self-notification!)
      const pushA1 = await callApp('POST', '/api/v1/social/notifications/create', masterHeaders, {
        userId: USER_A_FB,
        userEmail: USER_A_EMAIL,
        type: 'like',
        title: 'New Like on Reel',
        message: 'Someone liked your reel!',
        actorName: 'Priya',
      });
      expect(pushA1.status).toBe(201);
      expect(pushA1.body.success).toBe(true);
      expect(pushA1.body.ownerId).toBe(USER_A_ID);

      // 2. Masti Video pushes a 'follow' notification for User B via /api/videos/social/notifications
      const pushB1 = await callApp('POST', '/api/videos/social/notifications', masterHeaders, {
        userId: USER_B_EMAIL,
        actorId: USER_A_ID,
        actorName: 'Rahul Gmail',
        type: 'follow',
        title: 'New Follower',
        message: 'Rahul Gmail started following you',
      });
      expect(pushB1.status).toBe(201);
      expect(pushB1.body.ownerId).toBe(USER_B_ID);

      // 3. Persistence across snapshot reload (never auto-purged)
      const savedSnapshot = JSON.parse(JSON.stringify(db.__snapshot()));
      db.__hydrate(savedSnapshot);

      // 4. User A inbox gets ONLY User A's notification; User B inbox gets ONLY User B's notification
      const inboxA = await callApp('GET', `/api/v1/social/notifications/${USER_A_ID}`, authA);
      expect(inboxA.status).toBe(200);
      expect(inboxA.body.ownerId).toBe(USER_A_ID);
      expect(inboxA.body.data.map((n: any) => n.id)).toEqual([pushA1.body.data.id]);

      const inboxB = await callApp('GET', '/api/videos/social/notifications', {
        ...masterHeaders,
        'x-user-id': USER_B_FB,
      });
      expect(inboxB.status).toBe(200);
      expect(inboxB.body.ownerId).toBe(USER_B_ID);
      expect(inboxB.body.data.map((n: any) => n.id)).toEqual([pushB1.body.data.id]);

      // 5. Cross-user access & deletion are strictly blocked
      expect((await callApp('GET', `/api/v1/social/notifications/${USER_B_ID}`, authA)).status).toBe(403);
      expect((await callApp('DELETE', `/api/v1/social/notifications/${USER_B_ID}/${pushB1.body.data.id}`, authA)).status).toBe(403);
      expect((await callApp('DELETE', `/api/videos/social/notifications/${pushB1.body.data.id}`, authA)).status).toBe(404);
      expect((await callApp('DELETE', `/api/v1/social/notifications/${USER_B_ID}`, authA)).status).toBe(403);

      // User B's notification is still intact
      expect(db.getUserNotifications(USER_B_ID)).toHaveLength(1);

      // 6. Owner User A deletes their own single notification -> permanently removed while User B's stays
      const delA = await callApp('DELETE', `/api/v1/social/notifications/${USER_A_ID}/${pushA1.body.data.id}`, authA);
      expect(delA.status).toBe(200);
      expect(db.getUserNotifications(USER_A_ID)).toHaveLength(0);
      expect(db.getUserNotifications(USER_B_ID)).toHaveLength(1);
    });
  });

  it('never mixes or merges two distinct user identities or colliding email-prefix usernames', async () => {
    await withIsolatedDb(async () => {
      // Create two new users with identical email prefix ("sameprefix") on different domains
      const u1 = db.findOrCreateUserByEmail('sameprefix@gmail.com', 'Same One');
      const u2 = db.findOrCreateUserByEmail('sameprefix@yahoo.com', 'Same Two');
      expect(u1.id).not.toBe(u2.id);
      expect(u1.username).not.toBe(u2.username);

      // Attempting resolveOrSyncActor with u2.id + u1.email must NOT merge u2 into u1
      const resolved = db.resolveOrSyncActor({
        userId: u2.id,
        email: u1.email,
      });
      expect(resolved?.id).toBe(u2.id);
      expect(db.findUserById(u1.id)).toBeDefined();
      expect(db.findUserById(u2.id)).toBeDefined();

      db.createNotification({
        userId: u1.id,
        actorId: 'usr_masti_video_system',
        actorName: 'Masti Video',
        type: 'system',
        title: 'Only For Gmail',
        message: 'Private to sameprefix@gmail.com',
      });
      db.createNotification({
        userId: u2.id,
        actorId: 'usr_masti_video_system',
        actorName: 'Masti Video',
        type: 'system',
        title: 'Only For Yahoo',
        message: 'Private to sameprefix@yahoo.com',
      });

      const notifs1 = db.getUserNotifications(u1.id);
      const notifs2 = db.getUserNotifications(u2.id);
      expect(notifs1.map(n => n.title)).toEqual(['Only For Gmail']);
      expect(notifs2.map(n => n.title)).toEqual(['Only For Yahoo']);
    });
  });

  it('keeps Admin saved DP locked across snapshot reloads and Google/Firebase syncs', async () => {
    await withIsolatedDb(async () => {
      const adminAuth = { Authorization: `Bearer ${signUserToken({ id: ADMIN_ID, email: ADMIN_EMAIL, role: 'admin' })}` };
      const savedDataDp = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/ADMIN_CUSTOM_DP==';
      const externalGoogleDp = 'https://lh3.googleusercontent.com/external-overwrite-attempt.jpg';

      // 1. Admin saves custom DP via /api/admin/self-identity
      const saveRes = await callApp('POST', '/api/admin/self-identity', adminAuth, {
        avatarUrl: savedDataDp,
      });
      expect(saveRes.status).toBe(200);
      expect(saveRes.body.user.avatarUrl).toBe(savedDataDp);

      // 2. Reload snapshot (persistence check)
      db.__hydrate(JSON.parse(JSON.stringify(db.__snapshot())));
      expect(db.findUserById(ADMIN_ID)?.avatarUrl).toBe(savedDataDp);

      // 3. Subsequent Google / Masti sync attempts with a different photoURL must NEVER overwrite Admin DP
      const emailSyncRes = await callApp('POST', '/api/auth/email-sync', adminAuth, {
        email: ADMIN_EMAIL,
        name: 'External Google Name',
        avatarUrl: externalGoogleDp,
        photoURL: externalGoogleDp,
      });
      expect(emailSyncRes.status).toBe(200);
      expect(emailSyncRes.body.user.avatarUrl).toBe(savedDataDp);

      const mastiSyncRes = await callApp('POST', '/api/auth/masti-user', adminAuth, {
        userId: ADMIN_ID,
        email: ADMIN_EMAIL,
        name: 'Another Name',
        avatarUrl: externalGoogleDp,
      });
      expect(mastiSyncRes.status).toBe(200);
      expect(mastiSyncRes.body.user.avatarUrl).toBe(savedDataDp);

      db.createUserWithFirebase({
        firebaseUid: 'fb_notif_admin',
        email: ADMIN_EMAIL,
        emailVerified: true,
        avatarUrl: externalGoogleDp,
      });
      db.findOrCreateUserByEmail(ADMIN_EMAIL, 'Overwritten Name', externalGoogleDp);
      db.syncUserFromApp({
        userId: ADMIN_ID,
        userName: 'Overwritten Name',
        email: ADMIN_EMAIL,
        userAvatar: externalGoogleDp,
      });
      expect(db.findUserById(ADMIN_ID)?.avatarUrl).toBe(savedDataDp);
    });
  });

  it('attaches and renders Admin saved DP on all admin notifications while keeping normal user DPs separate', async () => {
    await withIsolatedDb(async () => {
      const adminAuth = { Authorization: `Bearer ${signUserToken({ id: ADMIN_ID, email: ADMIN_EMAIL, role: 'admin' })}` };
      const authA = { Authorization: `Bearer ${signUserToken({ id: USER_A_ID, email: USER_A_EMAIL, role: 'user' })}` };
      const masterHeaders = { 'x-api-key': ADMIN_KEY };

      const adminDp1 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/ADMIN_DP_ONE==';
      const adminDp2 = 'https://cdn.example.com/admin-dp-two.png';
      const userBDp = 'https://cdn.example.com/rahul-bob-dp.png';

      // Set Admin DP #1 and User B DP
      expect((await callApp('POST', '/api/admin/self-identity', adminAuth, { avatarUrl: adminDp1 })).status).toBe(200);
      db.updateUserAvatar(USER_B_ID, userBDp);

      // (a) Admin manually creates a notification via /api/v1/social/notifications/create
      const manualAdminNotif = await callApp('POST', '/api/v1/social/notifications/create', adminAuth, {
        userId: USER_A_ID,
        type: 'system',
        title: 'Admin Announcement',
        message: 'Welcome creator!',
      });
      expect(manualAdminNotif.status).toBe(201);
      expect(manualAdminNotif.body.data.actorAvatar).toBe(adminDp1);

      // (b) Admin system/monetization notice sent via /api/videos/social/notifications
      const videoSystemNotice = await callApp('POST', '/api/videos/social/notifications', masterHeaders, {
        userId: USER_A_ID,
        actorId: 'usr_masti_video_system',
        actorName: 'Masti Video',
        type: 'monetization',
        title: 'Monetization Notice',
        message: 'Check your payout settings',
      });
      expect(videoSystemNotice.status).toBe(201);
      expect(videoSystemNotice.body.data.actorAvatar).toBe(adminDp1);

      // (c) Support ticket resolved by Admin
      const ticket = db.createSupportTicket({
        userId: USER_A_ID,
        userName: 'Rahul Gmail',
        userEmail: USER_A_EMAIL,
        subject: 'Help',
        message: 'Need verification',
      });
      const resolveRes = await callApp('POST', `/api/v1/social/support/resolve/${ticket.id}`, adminAuth, {
        adminReply: 'Verified now!',
      });
      expect(resolveRes.status).toBe(200);

      // (d) Monetization ON by Admin
      db.updateUserMonetization(USER_A_ID, {
        isEnabled: true,
        monetizationStatus: 'active',
        walletBalance: 500,
      });

      // (e) Payout request approved by Admin
      const payout = db.requestPayout(USER_A_ID, 100, 'upi', 'rahul@upi');
      db.updatePayoutStatus(payout.id, 'completed');

      // (f) Challenge onboarding by Admin
      const ch = db.createChallenge(
        {
          challengeName: 'Upload Challenge',
          bonusAmount: 250,
          originalVideosTarget: 1,
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          status: 'active',
        },
        ADMIN_ID
      );
      expect(ch.id).toBeTruthy();

      // (g) Normal fan engagement notifications must NOT get Admin's DP
      const fanNotif = await callApp('POST', '/api/videos/social/notifications', masterHeaders, {
        userId: USER_A_ID,
        actorId: USER_B_ID,
        actorName: 'Rahul Yahoo',
        type: 'like',
        title: 'New Like',
        message: 'Rahul Yahoo liked your video',
      });
      expect(fanNotif.status).toBe(201);
      expect(fanNotif.body.data.actorAvatar).toBe(userBDp);

      const thirdPartyLike = await callApp('POST', '/api/v1/social/notifications/create', masterHeaders, {
        userId: USER_A_ID,
        actorName: 'Priya',
        type: 'like',
        title: 'Reel Like',
        message: 'Priya liked your reel',
      });
      expect(thirdPartyLike.status).toBe(201);
      expect(thirdPartyLike.body.data.actorAvatar || '').toBe('');

      // Check User A's inbox via /api/v1/social/notifications/:userId
      const inbox1 = await callApp('GET', `/api/v1/social/notifications/${USER_A_ID}`, authA);
      expect(inbox1.status).toBe(200);
      const adminSentNotifs1 = inbox1.body.data.filter(
        (n: any) => n.title !== 'New Like' && n.title !== 'Reel Like'
      );
      expect(adminSentNotifs1.length).toBeGreaterThanOrEqual(6);
      for (const n of adminSentNotifs1) {
        expect(n.actorAvatar).toBe(adminDp1);
      }

      // When Admin updates DP to adminDp2, Admin notifications dynamically show adminDp2!
      expect((await callApp('POST', `/api/admin/users/${ADMIN_ID}/avatar`, adminAuth, { avatarUrl: adminDp2 })).status).toBe(200);
      const inbox2 = await callApp('GET', '/api/videos/social/notifications', { ...masterHeaders, 'x-user-id': USER_A_ID });
      expect(inbox2.status).toBe(200);
      const adminSentNotifs2 = inbox2.body.data.filter(
        (n: any) => n.title !== 'New Like' && n.title !== 'Reel Like'
      );
      expect(adminSentNotifs2.length).toBeGreaterThanOrEqual(6);
      for (const n of adminSentNotifs2) {
        expect(n.actorAvatar).toBe(adminDp2);
      }
      // Normal user DP remains Rahul Yahoo's DP
      const rahulLike = inbox2.body.data.find((n: any) => n.title === 'New Like');
      expect(rahulLike?.actorAvatar).toBe(userBDp);
    });
  });

  it('restores 100% of user data and saved DP after logout and re-login (including phone/firebase re-link)', async () => {
    await withIsolatedDb(async () => {
      const masterHeaders = { 'x-api-key': ADMIN_KEY };
      const customDp = 'https://cdn.example.com/rahul-custom-dp.png';
      const googleFallbackDp = 'https://lh3.googleusercontent.com/default-google-dp.png';

      // 1. User A signs in, sets custom DP & bio, uploads media, gets wallet + notification + save
      const authA1 = { Authorization: `Bearer ${signUserToken({ id: USER_A_ID, email: USER_A_EMAIL, role: 'user' })}` };
      const editRes = await callApp('PUT', '/api/videos/social/profile/me', authA1, {
        name: 'Rahul Creator Real',
        username: 'rahul_real',
        avatarUrl: customDp,
        bio: 'Original creator bio',
      });
      expect(editRes.status).toBe(200);
      expect(editRes.body.user.avatarUrl).toBe(customDp);

      const media = db.addMediaFile({
        userId: USER_A_ID,
        userEmail: USER_A_EMAIL,
        userName: 'Rahul Creator Real',
        userAvatar: customDp,
        mediaType: 'video',
        originalName: 'MySavedReel.mp4',
        storedName: 'mysavedreel.mp4',
        fileSize: 2048,
        mimeType: 'video/mp4',
        fileUrl: '/uploads/mysavedreel.mp4',
        tags: [],
        folder: 'Videos',
      });
      db.toggleSave(media.id, USER_A_ID);
      db.toggleFollow(USER_A_ID, USER_B_ID, 'Rahul Creator Real', 'Rahul Yahoo');
      db.updateUserMonetization(USER_A_ID, { isEnabled: true, monetizationStatus: 'active', walletBalance: 320 });
      db.createNotification({
        userId: USER_A_ID,
        actorId: USER_B_ID,
        actorName: 'Rahul Yahoo',
        type: 'like',
        title: 'Liked your reel',
        message: 'Great reel!',
      });

      // 2. User logs out -> old token revoked, ALL user data untouched
      const logoutRes = await callApp('POST', '/api/auth/logout', authA1, {});
      expect(logoutRes.status).toBe(200);
      expect(db.findUserById(USER_A_ID)).toBeDefined();

      // 3. User logs back in (re-login via firebase-login with Google fallback DP + /user/sync with blank bio)
      const reloginRes = await callApp('POST', '/api/auth/firebase-login', masterHeaders, {
        firebaseUid: USER_A_FB,
        email: USER_A_EMAIL,
        emailVerified: true,
        name: 'Rahul Creator Real',
        avatarUrl: googleFallbackDp,
      });
      expect(reloginRes.status).toBe(200);
      expect(reloginRes.body.user.id).toBe(USER_A_ID);
      expect(reloginRes.body.user.avatarUrl).toBe(customDp);
      expect(reloginRes.body.user.bio).toBe('Original creator bio');
      expect(reloginRes.body.user.walletBalance).toBe(320);
      expect(reloginRes.body.data.uploadedMedia).toHaveLength(1);
      expect(reloginRes.body.data.savedMediaIds).toEqual([media.id]);
      expect(reloginRes.body.data.following).toHaveLength(1);
      expect(reloginRes.body.data.notifications.length).toBeGreaterThanOrEqual(2);

      // Re-sync with blank bio and fallback DP must NOT erase saved bio or saved DP
      const resync = await callApp('POST', '/api/v1/social/user/sync', { Authorization: `Bearer ${reloginRes.body.token}` }, {
        userId: USER_A_ID,
        email: USER_A_EMAIL,
        userName: 'Rahul Creator Real',
        userAvatar: googleFallbackDp,
        bio: '',
      });
      expect(resync.status).toBe(200);
      expect(resync.body.data.user.avatarUrl).toBe(customDp);
      expect(resync.body.data.user.bio).toBe('Original creator bio');

      // /api/auth/profile also returns complete saved user + data
      const profileRes = await callApp('GET', '/api/auth/profile', { Authorization: `Bearer ${reloginRes.body.token}` });
      expect(profileRes.status).toBe(200);
      expect(profileRes.body.user.avatarUrl).toBe(customDp);
      expect(profileRes.body.data.uploadedMedia).toHaveLength(1);

      // Phone OTP re-login with a brand new firebaseUid for same phoneNumber recovers same user
      db.updateUserProfile(USER_A_ID, { phoneNumber: '+919876543210' });
      const recoveredPhoneUser = db.createUserWithFirebase({
        firebaseUid: 'fb_new_phone_uid_999',
        phoneNumber: '+919876543210',
        name: 'Rahul Creator Real',
        avatarUrl: googleFallbackDp,
      });
      expect(recoveredPhoneUser.id).toBe(USER_A_ID);
      expect((recoveredPhoneUser as any).avatarUrl).toBe(customDp);
    });
  });

  it('prevents fake/bot users or bottts avatars from being created and purges synthetic placeholders', async () => {
    await withIsolatedDb(async () => {
      // 1. Synthetic / bot actors without real email/uid must NOT create User rows
      expect(db.resolveOrSyncActor({ userId: 'usr_anonymous', userName: 'Anon' })).toBeUndefined();
      expect(db.resolveOrSyncActor({ userId: 'masti_payout_bot', userName: 'Payout Bot' })).toBeUndefined();
      expect(db.resolveOrSyncActor({ userId: 'usr_masti_creator_1', userName: 'Rahul Masti Star' })).toBeUndefined();
      expect(db.ensureAppUser({ userId: 'bot_99', userName: 'Bot' })).toBeUndefined();
      expect(() =>
        db.syncUserFromApp({ userId: 'masti_creator_99', userName: 'Fake Star', userAvatar: 'https://api.dicebear.com/7.x/bottts/svg?seed=fake' })
      ).toThrow();

      // 2. Real user sync strips bottts avatar instead of saving it
      const realSynced = db.syncUserFromApp({
        userId: USER_A_ID,
        email: USER_A_EMAIL,
        userName: 'Rahul Gmail',
        userAvatar: 'https://api.dicebear.com/7.x/bottts/svg?seed=Rahul',
      });
      expect(realSynced.user.avatarUrl).toBe('');

      // 3. purgeAllFakeUsersAndMedia removes legacy fake/bot/bottts placeholder accounts while keeping real users
      db.__hydrate({
        ...db.__snapshot(),
        users: [
          ...db.__snapshot().users,
          {
            id: 'usr_bot_placeholder',
            name: 'Bot Placeholder',
            email: 'bot@mastiapp.io',
            avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=bot',
            role: 'user',
          },
          {
            id: 'masti_creator_99',
            name: 'Rahul Masti Star',
            email: 'masti_creator_99@users.mastibase.app',
            role: 'user',
          },
        ],
      });
      const purged = db.purgeAllFakeUsersAndMedia();
      expect(purged.removedUsers).toBeGreaterThanOrEqual(2);
      expect(db.findUserById('usr_bot_placeholder')).toBeUndefined();
      expect(db.findUserById('masti_creator_99')).toBeUndefined();
      expect(db.findUserById(USER_A_ID)).toBeDefined();
      expect(db.findUserById(USER_B_ID)).toBeDefined();
    });
  });
});
