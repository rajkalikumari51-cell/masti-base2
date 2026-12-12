// @ts-nocheck
import { Router, Response } from '../shims/express';
import bcrypt from 'bcryptjs';
import jwt from '../shims/jsonwebtoken';
import { db } from '../db';
import { AuthenticatedRequest, authenticate, optionalAuth, getJwtSecret, getTrustedBaseUrl } from '../middleware/auth';
import { verifyFirebaseIdToken } from '../services/firebaseVerify';

const router = Router();

function buildAuthUserResponse(user: any, baseUrl: string = '') {
  const synced = db.getUserSyncedProfile(user.id, baseUrl);
  const syncedUser = synced?.user;
  const monetization = synced?.monetization || db.getMonetizationData(user.id);
  return {
    synced,
    user: {
      id: user.id,
      firebaseUid: user.firebaseUid,
      username: user.username || syncedUser?.username || '',
      name: user.name || syncedUser?.name || '',
      email: user.email,
      phoneNumber: user.phoneNumber,
      authProvider: user.authProvider,
      avatarUrl: (user as any).avatarUrl || syncedUser?.avatarUrl || '',
      bio: (user as any).bio || syncedUser?.bio || '',
      socialLinks: (user as any).socialLinks || syncedUser?.socialLinks || {},
      role: user.role,
      apiKey: user.apiKey,
      followersCount: syncedUser?.followersCount ?? user.followersCount ?? 0,
      followingCount: syncedUser?.followingCount ?? user.followingCount ?? 0,
      postsCount: syncedUser?.postsCount ?? 0,
      totalVideos: syncedUser?.totalUploads ?? 0,
      totalLikes: syncedUser?.totalLikesReceived ?? 0,
      totalComments: syncedUser?.totalCommentsReceived ?? 0,
      totalShares: syncedUser?.totalSharesReceived ?? 0,
      totalSaves: syncedUser?.totalSavesReceived ?? 0,
      unreadNotificationsCount: synced?.unreadNotificationsCount ?? 0,
      unreadChatsCount: synced?.unreadChatsCount ?? 0,
      isVerified: Boolean(user.isVerified),
      isMonetized: Boolean(monetization?.isEnabled),
      monetizationStatus: monetization?.monetizationStatus || 'disabled',
      walletBalance: Number(monetization?.walletBalance || 0),
      privacySettings: user.privacySettings,
      notificationSettings: user.notificationSettings,
      createdAt: user.createdAt,
    },
  };
}

// Register new user (requires verified email flow — never mints unverified accounts or tokens)
router.post('/register', (req, res) => {
  try {
    const { name, email, password, username, phoneNumber } = req.body || {};

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Name, email, and password are required.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (!cleanEmail.includes('@')) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid email address.'
      });
    }

    if (String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters long.'
      });
    }

    db.assertUniqueNonEmailIdentityFields({
      username: typeof username === 'string' ? username : undefined,
      phoneNumber: typeof phoneNumber === 'string' ? phoneNumber.trim() : undefined,
    });

    return res.status(202).json({
      success: true,
      verificationRequired: true,
      message: 'If this email can be registered, please complete email verification before signing in.'
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    if (status === 409) {
      return res.status(409).json({
        success: false,
        error: err.message || 'Username or phone number is already in use.'
      });
    }
    if (status >= 500) {
      console.error('Registration error:', err);
    }
    return res.status(status).json({
      success: false,
      error: status >= 500 ? 'Server error during registration' : 'Unable to complete registration with the provided details.'
    });
  }
});

// Login (requires valid bcrypt passwordHash; never matches empty/placeholder hashes)
router.post('/login', (req, res) => {
  try {
    const { email, password } = req.body || {};

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Email and password are required.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = db.findUserByEmail(cleanEmail);
    if (!user || !user.passwordHash || !String(user.passwordHash).startsWith('$2')) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.'
      });
    }

    const isMatch = bcrypt.compareSync(String(password), user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.'
      });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: '365d' }
    );

    const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
    return res.json({
      success: true,
      message: 'Login successful',
      token,
      user: payload.user,
      data: payload.synced
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Server error during login'
    });
  }
});

router.post('/logout', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const authorization = String(req.headers.authorization || '');
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (bearer && req.authMethod === 'bearer') {
    try {
      const decoded = jwt.verify(bearer, getJwtSecret()) as { exp?: number };
      db.revokeInternalSessionToken(bearer, Number(decoded.exp) * 1000);
    } catch {
      // Firebase ID tokens: revoke locally until they expire (max 1 hour).
      try {
        const payload = JSON.parse(Buffer.from(bearer.split('.')[1] || '', 'base64url').toString('utf8')) as { exp?: number };
        const expMs = Number(payload?.exp) * 1000;
        db.revokeInternalSessionToken(bearer, Number.isFinite(expMs) && expMs > 0 ? expMs : Date.now() + 60 * 60 * 1000);
      } catch {
        db.revokeInternalSessionToken(bearer, Date.now() + 60 * 60 * 1000);
      }
    }
  }
  return res.json({ success: true, message: 'Signed out successfully.' });
});

// Google Authentication Route (Requires verified Firebase ID Token — no passwordless email spoofing)
router.post('/google', async (req, res) => {
  try {
    const rawToken = req.body?.firebaseIdToken || req.body?.token;
    if (!rawToken || typeof rawToken !== 'string') {
      return res.status(401).json({
        success: false,
        error: 'Verified Firebase Google token is required.'
      });
    }

    const verified = await verifyFirebaseIdToken(rawToken);
    const firebaseUid = verified.user_id || verified.sub;
    const email = verified.email;
    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Google email missing from verified token.'
      });
    }

    const user = db.createUserWithFirebase({
      firebaseUid,
      email,
      emailVerified: verified.email_verified === true,
      authProvider: 'google',
      name: verified.name || verified.display_name || req.body?.name,
      avatarUrl: verified.picture || verified.avatar_url,
      phoneNumber: verified.phone_number
    });

    const token = jwt.sign(
      { id: user.id, firebaseUid: user.firebaseUid, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: '365d' }
    );

    const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
    return res.json({
      success: true,
      message: 'Google sign-in successful',
      token,
      user: {
        ...payload.user,
        authProvider: payload.user.authProvider || 'google',
      },
      data: payload.synced
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 401;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Invalid Google Firebase token'
    });
  }
});

// Phone Number Authentication Route (Requires verified Firebase Phone Auth ID Token)
router.post('/phone', async (req, res) => {
  try {
    const rawToken = req.body?.firebaseIdToken || req.body?.token;
    if (!rawToken || typeof rawToken !== 'string') {
      return res.status(401).json({
        success: false,
        error: 'Verified Firebase Phone Auth token is required.'
      });
    }

    const verified = await verifyFirebaseIdToken(rawToken);
    const firebaseUid = verified.user_id || verified.sub;
    const cleanPhone = (verified.phone_number || '').trim();
    if (!cleanPhone) {
      return res.status(400).json({
        success: false,
        error: 'Phone number missing from verified Firebase token.'
      });
    }

    const phoneEmail = (verified.email && verified.email_verified === true)
      ? verified.email
      : `phone_${cleanPhone.replace(/\D/g, '')}@mastibash.local`;
    const user = db.createUserWithFirebase({
      firebaseUid,
      email: phoneEmail,
      emailVerified: Boolean(verified.email && verified.email_verified === true),
      authProvider: 'phone',
      name: req.body?.name || verified.name || `User ${cleanPhone.slice(-4)}`,
      phoneNumber: cleanPhone
    });

    const token = jwt.sign(
      { id: user.id, firebaseUid: user.firebaseUid, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: '365d' }
    );

    const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
    return res.json({
      success: true,
      message: 'Phone login successful',
      token,
      user: {
        ...payload.user,
        phoneNumber: payload.user.phoneNumber || cleanPhone,
        authProvider: 'phone',
      },
      data: payload.synced
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 401;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Invalid Firebase phone token'
    });
  }
});

// Seamless Email Authentication & Sync (Requires verified Firebase ID Token OR authenticated caller scoped to self/non-admin)
router.post('/email-sync', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { firebaseIdToken, token: bodyToken, email, name, username, avatarUrl, userAvatar, bio, socialLinks, followersCount, followingCount } = req.body || {};

    let verifiedEmail: string | undefined;
    let verifiedEmailFlag = false;
    let verifiedUid: string | undefined;
    let verifiedName: string | undefined;
    let verifiedAvatar: string | undefined;

    const rawFbToken = firebaseIdToken || bodyToken;
    if (rawFbToken && typeof rawFbToken === 'string') {
      try {
        const verified = await verifyFirebaseIdToken(rawFbToken);
        verifiedEmail = verified.email?.toLowerCase();
        verifiedEmailFlag = verified.email_verified === true;
        verifiedUid = verified.user_id || verified.sub;
        verifiedName = verified.name || verified.display_name;
        verifiedAvatar = verified.picture || verified.avatar_url;
      } catch (verifyErr: any) {
        return res.status(401).json({
          success: false,
          error: verifyErr?.message || 'Invalid Firebase ID token'
        });
      }
    }

    if (!verifiedUid && !req.user) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Sign in with Firebase or provide a valid API key.'
      });
    }

    const cleanEmail = verifiedEmail || (email && typeof email === 'string' && email.includes('@') ? email.trim().toLowerCase() : undefined);
    if (!cleanEmail) {
      return res.status(400).json({
        success: false,
        error: 'Valid email address is required.'
      });
    }

    const isAdminCaller = req.user?.role === 'admin';
    const isSelfCaller = req.user?.email?.toLowerCase() === cleanEmail;
    if (!verifiedUid && !isAdminCaller && !isSelfCaller) {
      return res.status(403).json({
        success: false,
        error: 'Permission denied: you can only sync your own account.'
      });
    }

    // Prevent API-key app sync from impersonating or extracting admin credentials
    const existingTarget = db.findUserByEmail(cleanEmail);
    if (existingTarget?.role === 'admin' && !verifiedUid && !(req.authMethod === 'bearer' && isSelfCaller)) {
      return res.status(403).json({
        success: false,
        error: 'Admin accounts require direct Firebase authentication.'
      });
    }

    const displayName = name || verifiedName || cleanEmail.split('@')[0];
    const explicitBodyAvatar = avatarUrl !== undefined ? avatarUrl : userAvatar;
    const effectiveAvatar =
      existingTarget && ((existingTarget as any).avatarUrl || existingTarget.role === 'admin' || (existingTarget as any).customAvatarLocked)
        ? undefined
        : (explicitBodyAvatar !== undefined ? explicitBodyAvatar : verifiedAvatar);
    const user = verifiedUid
      ? db.createUserWithFirebase({
          firebaseUid: verifiedUid,
          email: cleanEmail,
          emailVerified: verifiedEmailFlag,
          name: displayName,
          avatarUrl: effectiveAvatar,
          username
        })
      : db.findOrCreateUserByEmail(cleanEmail, displayName, effectiveAvatar);

    db.syncUserFromApp({
      userId: user.id,
      userName: displayName,
      username,
      userAvatar: effectiveAvatar,
      email: cleanEmail,
      bio,
      socialLinks,
      followersCount: followersCount !== undefined && Number.isFinite(Number(followersCount)) ? Number(followersCount) : undefined,
      followingCount: followingCount !== undefined && Number.isFinite(Number(followingCount)) ? Number(followingCount) : undefined,
      preserveExistingAvatar: true,
    });

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: '365d' }
    );

    const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
    return res.json({
      success: true,
      message: 'User authenticated and synced by email with Masti Bash Cloud',
      token,
      data: payload.synced,
      user: payload.user
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    if (status >= 500) {
      console.error('Email sync auth error:', err);
    }
    return res.status(status).json({
      success: false,
      error: err.message || 'Server error during email authentication'
    });
  }
});

// Alias: /api/auth/masti-user (Protected)
router.post('/masti-user', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const { email, name, username, avatarUrl, userAvatar, userId, bio, socialLinks, followersCount, followingCount } = req.body || {};
  const effectiveAvatar = avatarUrl !== undefined ? avatarUrl : userAvatar;
  const isAdminCaller = req.user?.role === 'admin';

  if (!email && userId) {
    const targetId = isAdminCaller ? String(userId) : req.user!.id;
    const targetUser = db.findUserByIdentifier(targetId);
    if (targetUser?.role === 'admin' && req.user!.id !== targetUser.id) {
      return res.status(403).json({ success: false, error: 'Cannot sync admin account with this credential.' });
    }
    const synced = db.syncUserFromApp({
      userId: targetId,
      username,
      userName: name || 'Masti User',
      userAvatar: effectiveAvatar,
      email,
      bio,
      socialLinks,
      followersCount: followersCount !== undefined && Number.isFinite(Number(followersCount)) ? Number(followersCount) : undefined,
      followingCount: followingCount !== undefined && Number.isFinite(Number(followingCount)) ? Number(followingCount) : undefined,
      preserveExistingAvatar: true,
    });
    return res.json({ success: true, data: synced, user: synced.user });
  }
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email or userId is required' });
  }
  const cleanEmail = String(email).trim().toLowerCase();
  const isSelf = req.user?.email?.toLowerCase() === cleanEmail;
  if (!isAdminCaller && !isSelf) {
    return res.status(403).json({ success: false, error: 'Permission denied: you can only sync your own email.' });
  }
  const existingTarget = db.findUserByEmail(cleanEmail);
  if (existingTarget?.role === 'admin' && !(req.authMethod === 'bearer' && isSelf)) {
    return res.status(403).json({ success: false, error: 'Admin accounts require direct Firebase sign-in.' });
  }

  const user = db.findOrCreateUserByEmail(cleanEmail, name, effectiveAvatar);
  const synced = db.syncUserFromApp({
    userId: user.id,
    username,
    userName: name || user.name,
    userAvatar: effectiveAvatar,
    email: cleanEmail,
    bio,
    socialLinks,
    followersCount: followersCount !== undefined && Number.isFinite(Number(followersCount)) ? Number(followersCount) : undefined,
    followingCount: followingCount !== undefined && Number.isFinite(Number(followingCount)) ? Number(followingCount) : undefined,
    preserveExistingAvatar: true,
  });
  const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, getJwtSecret(), { expiresIn: '365d' });
  const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
  return res.json({
    success: true,
    token,
    data: payload.synced,
    user: payload.user
  });
});

// Check whether an email already has saved MastiBase data (for deleted Firebase account recovery)
router.post('/check-recovery', (req, res) => {
  return res.json({
    success: true,
    message: 'If this email has saved app data, signing in with Firebase using it will reconnect that data.'
  });
});

// Firebase Login & Sync Endpoint (Requires verified Firebase ID Token, or authenticated admin x-api-key for non-admin sync)
router.post('/firebase-login', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { firebaseIdToken, token, firebaseUid, email, name, avatarUrl, phoneNumber, username } = req.body || {};

    let targetUid = firebaseUid;
    let targetEmail = email;
    let targetName = name;
    let targetAvatar = avatarUrl;
    let targetPhone = phoneNumber;
    const targetUsername = username;
    let hasVerifiedFirebaseToken = false;
    let hasVerifiedEmail = false;

    const rawToken = firebaseIdToken || token;
    if (rawToken && typeof rawToken === 'string') {
      try {
        const verifiedPayload = await verifyFirebaseIdToken(rawToken);
        targetUid = verifiedPayload.user_id || verifiedPayload.sub;
        targetEmail = verifiedPayload.email || targetEmail;
        hasVerifiedEmail = Boolean(verifiedPayload.email && verifiedPayload.email_verified === true);
        targetName = verifiedPayload.name || verifiedPayload.display_name || targetName;
        targetAvatar = verifiedPayload.picture || verifiedPayload.avatar_url || targetAvatar;
        targetPhone = verifiedPayload.phone_number || targetPhone;
        hasVerifiedFirebaseToken = true;
      } catch (verifyErr: any) {
        return res.status(401).json({
          success: false,
          error: verifyErr?.message || 'Invalid or expired Firebase ID token.'
        });
      }
    }

    if (!hasVerifiedFirebaseToken) {
      const isTrustedAdminApiKey = req.user?.role === 'admin' && req.authMethod === 'apiKey';
      if (!isTrustedAdminApiKey) {
        return res.status(401).json({
          success: false,
          error: 'Verified Firebase ID token is required to sign in.'
        });
      }
      const existingByEmail = targetEmail ? db.findUserByEmail(String(targetEmail).trim().toLowerCase()) : undefined;
      const existingByUid = targetUid ? db.findUserByIdentifier(String(targetUid).trim()) : undefined;
      if (existingByEmail?.role === 'admin' || existingByUid?.role === 'admin') {
        return res.status(403).json({
          success: false,
          error: 'Admin login requires direct Firebase ID token verification.'
        });
      }
      // Trusted admin API key delegation can explicitly sync non-admin accounts
      hasVerifiedEmail = Boolean(req.body?.emailVerified === true || existingByEmail);
    }

    if (!targetUid && !targetEmail) {
      return res.status(400).json({
        success: false,
        error: 'firebaseUid or email is required for Firebase login & MastiBase sync.'
      });
    }

    const effectiveUid = targetUid || `fb_${(targetEmail || '').replace(/[^a-zA-Z0-9]/g, '_')}`;
    const existingBeforeSync =
      (targetEmail ? db.findUserByEmail(String(targetEmail).trim().toLowerCase()) : undefined) ||
      (targetPhone ? db.findUserByPhone(String(targetPhone).trim()) : undefined);
    const wasRecoveredFromDeletedFirebase = Boolean(
      existingBeforeSync &&
      (hasVerifiedEmail || existingBeforeSync.phoneNumber) &&
      existingBeforeSync.firebaseUid &&
      existingBeforeSync.firebaseUid !== effectiveUid
    );

    const safeIncomingAvatar =
      existingBeforeSync && ((existingBeforeSync as any).avatarUrl || existingBeforeSync.role === 'admin' || (existingBeforeSync as any).customAvatarLocked)
        ? undefined
        : targetAvatar;

    const user = db.createUserWithFirebase({
      firebaseUid: effectiveUid,
      email: targetEmail,
      emailVerified: hasVerifiedEmail,
      name: targetName,
      avatarUrl: safeIncomingAvatar,
      phoneNumber: targetPhone,
      username: targetUsername
    });

    const authToken = jwt.sign(
      { id: user.id, firebaseUid: user.firebaseUid, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: '365d' }
    );

    const payload = buildAuthUserResponse(user, getTrustedBaseUrl(req));
    return res.json({
      success: true,
      recoveredAccount: wasRecoveredFromDeletedFirebase || Boolean(existingBeforeSync),
      message: wasRecoveredFromDeletedFirebase
        ? 'Welcome back! Your Firebase login was re-linked and all existing MastiBase data was recovered.'
        : 'Firebase user authenticated and mapped to permanent MastiBase identity',
      token: authToken,
      mastiBaseUserId: user.id,
      data: payload.synced,
      user: payload.user
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    if (status >= 500) {
      console.error('Firebase login error:', err);
    }
    return res.status(status).json({ success: false, error: err.message || 'Failed to authenticate Firebase user' });
  }
});

// Alias: /api/auth/firebase-sync
router.post('/firebase-sync', (req, res) => {
  return (router as any).handle({ ...req, url: '/firebase-login' }, res);
});

// Get personal Quick API Key for the currently authenticated user only
router.get('/quick-key', authenticate, (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const apiKey = req.user.apiKey || '';
  const baseUrl = getTrustedBaseUrl(req) || 'https://masti-base2.lovable.app';

  return res.json({
    success: true,
    apiKey,
    baseUrl,
    headerName: 'x-api-key',
    replitSecret: {
      key: 'MASTI_API_KEY',
      value: apiKey
    },
    sampleCurl: `curl -H "x-api-key: ${apiKey}" "${baseUrl}/api/videos/feed"`
  });
});

// Get current user profile & full recovered data
router.get(['/me', '/profile'], authenticate, (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const payload = buildAuthUserResponse(req.user, getTrustedBaseUrl(req));
  return res.json({
    success: true,
    data: payload.synced,
    user: payload.user
  });
});

export default router;
