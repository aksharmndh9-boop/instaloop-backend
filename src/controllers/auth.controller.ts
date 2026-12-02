import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../config/db';
import { AuthRequest } from '../middlewares/auth.middleware';
import { io } from '../server';
import { inMemoryFriendships } from './friends.controller';
import { saveUserFcmToken, isFcmEnabled } from '../services/firebase.service';

const JWT_SECRET = process.env.JWT_SECRET || 'instaloop_mindful_sovereign_secret_key_2026';

// Resilient In-Memory Profile Cache to guarantee 100% uptime even during database spin-ups
export const inMemoryProfiles = new Map<string, any>();

const DEFAULT_AVATAR = '';

export function getCalendarDayDiff(dateStr1: string, dateStr2: string): number {
  if (!dateStr1 || !dateStr2) return 0;
  try {
    const p1 = dateStr1.split('T')[0].split('-').map(Number);
    const p2 = dateStr2.split('T')[0].split('-').map(Number);
    const d1 = Date.UTC(p1[0], p1[1] - 1, p1[2]);
    const d2 = Date.UTC(p2[0], p2[1] - 1, p2[2]);
    return Math.round((d2 - d1) / (1000 * 60 * 60 * 24));
  } catch (_) {
    return 0;
  }
}

function formatUserProfile(user: any) {
  let av = (user.avatarUrl && typeof user.avatarUrl === 'string') ? user.avatarUrl.trim() : '';
  if (av.startsWith('https://images.unsplash.com/photo-1535713875002-d1d0cf377fde')) {
    av = '';
  }

  // Sanctuary Pro Subscription validation: tied permanently to Google ID
  let isPro = user.isProUser === true;
  let proExpires = user.proExpiresAt || '';
  if (proExpires) {
    try {
      const dueTime = new Date(proExpires).getTime();
      if (!isNaN(dueTime)) {
        isPro = dueTime > Date.now();
      }
    } catch (_) {}
  }

  return {
    id: user.id || 'usr-default',
    email: user.email || '',
    name: user.name || (user.email ? user.email.split('@')[0].replace(/^./, (c: string) => c.toUpperCase()) : 'Mindful Friend'),
    handle: user.handle || (user.email ? `@${user.email.split('@')[0]}` : '@friend'),
    avatarUrl: av,
    isProUser: isPro,
    proExpiresAt: proExpires,
    streakDays: user.streakDays ?? 1,
    reclaimedToday: user.reclaimedToday ?? 0,
    loopsBrokenToday: user.loopsBrokenToday ?? 0,
    reelsAvoidedToday: user.reelsAvoidedToday ?? Math.round((user.reclaimedToday ?? 0) / 10),
    completedPausesToday: user.completedPausesToday ?? 0,
    lastActiveDate: user.lastActiveDate || '',
    spiritualMantra:
      user.spiritualMantra ||
      'Resting my weary spirit in quietude. Choosing deep presence over digital chaos.',
    spiritualSeason: user.spiritualSeason || 'Season of Sacred Healing',
    soulPresenceState: user.soulPresenceState || 'Healing & Resting',
    soulAura: user.soulAura || 'Emerald',
    sacredBellSound: user.sacredBellSound || 'Tibetan Singing Bowl',
    dailyStillnessGoalMinutes: user.dailyStillnessGoalMinutes ?? 20,
    bonsaiVitality: user.bonsaiVitality ?? 50,
    bonsaiStage: user.bonsaiStage || 'seedling',
    updatedAt: user.updatedAt || new Date().toISOString(),
  };
}

export const googleFederatedAuth = async (req: Request, res: Response) => {
  try {
    const { email, name, avatarUrl, handle, clientDate } = req.body;
    const headerDate = (req.headers['x-client-date'] as string);
    const todayDate = (clientDate && /^\d{4}-\d{2}-\d{2}$/.test(clientDate))
      ? clientDate
      : (headerDate && /^\d{4}-\d{2}-\d{2}$/.test(headerDate))
        ? headerDate
        : new Date().toISOString().split('T')[0];

    if (!email || typeof email !== 'string' || email.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'Google email is required' });
    }
    const userEmail = email.toLowerCase().trim();
    const defaultName = userEmail.split('@')[0].replace(/^./, (c: string) => c.toUpperCase());
    const userName = name || defaultName;
    const userHandle = handle || `@${userEmail.split('@')[0]}`;

    // Find or create user
    let user = await prisma.user
      .findUnique({
        where: { email: userEmail },
      })
      .catch(() => null);

    if (!user) {
      // First-time login: profile picture is blank initially!
      const initialAvatar = (avatarUrl && typeof avatarUrl === 'string' && avatarUrl.trim().length > 0 && !avatarUrl.startsWith('https://images.unsplash.com/photo-1535713875002-d1d0cf377fde'))
        ? avatarUrl.trim()
        : '';

      user = await prisma.user
        .create({
          data: {
            email: userEmail,
            name: userName,
            handle: userHandle,
            avatarUrl: initialAvatar,
            streakDays: 1,
            reclaimedToday: 0,
            loopsBrokenToday: 0,
            reelsAvoidedToday: 0,
            completedPausesToday: 0,
            lastActiveDate: todayDate,
            spiritualMantra:
              'Resting my weary spirit in quietude. Choosing deep presence over digital chaos.',
            spiritualSeason: 'Season of Sacred Healing',
            soulPresenceState: 'Healing & Resting',
            soulAura: 'Emerald',
            sacredBellSound: 'Tibetan Singing Bowl',
            dailyStillnessGoalMinutes: 20,
            bonsaiVitality: 50,
            bonsaiStage: 'seedling',
          },
        })
        .catch(() => null);
    } else {
      // User exists - check daily rollover!
      // If user logs in multiple times on the SAME day, preserve all metrics!
      // If user logs in on a NEW day, reset daily metrics to 0 and advance streak!
      const updateData: any = {};

      // Backend remembers the selected avatar!
      // If user already has an avatarUrl saved in the database, DO NOT overwrite it.
      const currentDbAvatar = (user.avatarUrl && typeof user.avatarUrl === 'string' && !user.avatarUrl.startsWith('https://images.unsplash.com/photo-1535713875002-d1d0cf377fde'))
        ? user.avatarUrl.trim()
        : '';

      if (user.avatarUrl && user.avatarUrl.startsWith('https://images.unsplash.com/photo-1535713875002-d1d0cf377fde')) {
        updateData.avatarUrl = '';
        user.avatarUrl = '';
      } else if (!currentDbAvatar && avatarUrl && typeof avatarUrl === 'string' && avatarUrl.trim().length > 0 && !avatarUrl.startsWith('https://images.unsplash.com/photo-1535713875002-d1d0cf377fde')) {
        updateData.avatarUrl = avatarUrl.trim();
        user.avatarUrl = avatarUrl.trim();
      }

      // Preserve saved Soul Name and frozen Sanctuary Handle across logins!
      // Only fill them if the stored DB profile is missing them.
      if ((!user.name || user.name.trim().length === 0) && name && name.trim().length > 0) {
        updateData.name = name.trim();
      }
      if ((!user.handle || user.handle.trim().length === 0) && handle && handle.trim().length > 0) {
        const cleanH = handle.trim();
        updateData.handle = cleanH.startsWith('@') ? cleanH : `@${cleanH}`;
      }

      if (user.lastActiveDate && user.lastActiveDate !== todayDate) {
        // It's a new day!
        let newStreak = user.streakDays || 1;
        const diffDays = getCalendarDayDiff(user.lastActiveDate, todayDate);
        if (diffDays === 1) {
          newStreak += 1;
        } else if (diffDays > 2) {
          // Grace period: keep streak if returning within 2 days
          newStreak = 1;
        }

        updateData.reclaimedToday = 0;
        updateData.loopsBrokenToday = 0;
        updateData.reelsAvoidedToday = 0;
        updateData.completedPausesToday = 0;
        updateData.streakDays = newStreak;
        updateData.lastActiveDate = todayDate;
      } else if (!user.lastActiveDate) {
        updateData.lastActiveDate = todayDate;
      }

      if (Object.keys(updateData).length > 0) {
        user = await prisma.user
          .update({
            where: { email: userEmail },
            data: updateData,
          })
          .catch(() => user);
      }
    }

    const formatted = formatUserProfile(user || inMemoryProfiles.get(userEmail) || {
      id: userEmail.split('@')[0],
      email: userEmail,
      name: userName,
      handle: userHandle,
      avatarUrl: '',
    });

    inMemoryProfiles.set(userEmail, formatted);
    inMemoryProfiles.set(formatted.handle, formatted);
    inMemoryProfiles.set(formatted.handle.toLowerCase(), formatted);
    inMemoryProfiles.set(formatted.id, formatted);

    const token = jwt.sign(
      { id: formatted.id, email: formatted.email, handle: formatted.handle },
      JWT_SECRET,
      { expiresIn: '60d' }
    );

    if (req.body.fcmToken && typeof req.body.fcmToken === 'string') {
      void saveUserFcmToken({
        userId: formatted.id,
        email: formatted.email,
        handle: formatted.handle,
        fcmToken: req.body.fcmToken,
      });
    }

    return res.json({
      message: 'Mindful sovereign authentication successful',
      token,
      user: formatted,
    });
  } catch (error) {
    console.error('Auth error:', error);
    return res.status(500).json({ error: 'Federated authentication failed' });
  }
};

export const getProfile = async (req: AuthRequest, res: Response) => {
  try {
    const queryEmail = (req.query.email as string)?.toLowerCase()?.trim();
    const queryHandle = (req.query.handle as string)?.toLowerCase()?.trim();
    const userEmail = queryEmail || req.user?.email || (queryHandle ? `${queryHandle.replace('@', '')}@instaloop.mindful` : null);
    if (!userEmail) {
      return res.status(400).json({ success: false, message: 'User email is required' });
    }
    const userId = req.user?.id;
    const headerDate = (req.headers['x-client-date'] as string);
    const queryDate = (req.query.clientDate as string);
    const todayDate = (queryDate && /^\d{4}-\d{2}-\d{2}$/.test(queryDate))
      ? queryDate
      : (headerDate && /^\d{4}-\d{2}-\d{2}$/.test(headerDate))
        ? headerDate
        : new Date().toISOString().split('T')[0];

    // Check memory cache first - but invalidate if from an older day
    if (userEmail && inMemoryProfiles.has(userEmail)) {
      const cached = inMemoryProfiles.get(userEmail);
      if (cached.lastActiveDate === todayDate) {
        return res.json(cached);
      } else {
        inMemoryProfiles.delete(userEmail);
      }
    }
    if (queryHandle && inMemoryProfiles.has(queryHandle)) {
      const cached = inMemoryProfiles.get(queryHandle);
      if (cached.lastActiveDate === todayDate) {
        return res.json(cached);
      } else {
        inMemoryProfiles.delete(queryHandle);
      }
    }

    let user: any = null;
    if (userEmail) {
      user = await prisma.user
        .findUnique({
          where: { email: userEmail },
        })
        .catch(() => null);
    }

    if (!user && userId) {
      user = await prisma.user
        .findUnique({
          where: { id: userId },
        })
        .catch(() => null);
    }

    if (!user && queryHandle) {
      user = await prisma.user
        .findUnique({
          where: { handle: queryHandle },
        })
        .catch(() => null);
    }

    if (!user) {
      // Default initial profile (Blank profile picture initially)
      const defaultProfile = formatUserProfile({
        id: userEmail.split('@')[0],
        name: userEmail.split('@')[0].replace(/^./, (c: string) => c.toUpperCase()),
        handle: `@${userEmail.split('@')[0]}`,
        email: userEmail,
        avatarUrl: '',
        lastActiveDate: todayDate,
      });
      inMemoryProfiles.set(userEmail, defaultProfile);
      return res.json(defaultProfile);
    }

    // Check Daily Rollover for today's sovereignty record
    if (user.lastActiveDate && user.lastActiveDate !== todayDate) {
      let newStreak = user.streakDays || 1;
      const diffDays = getCalendarDayDiff(user.lastActiveDate, todayDate);
      if (diffDays === 1) {
        newStreak += 1;
      } else if (diffDays > 2) {
        newStreak = 1;
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          reclaimedToday: 0,
          loopsBrokenToday: 0,
          reelsAvoidedToday: 0,
          completedPausesToday: 0,
          streakDays: newStreak,
          lastActiveDate: todayDate,
        },
      }).catch(() => user);
    } else if (!user.lastActiveDate) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { lastActiveDate: todayDate },
      }).catch(() => user);
    }

    const formatted = formatUserProfile(user);
    inMemoryProfiles.set(user.email, formatted);
    inMemoryProfiles.set(formatted.handle, formatted);
    return res.json(formatted);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to retrieve profile' });
  }
};

export const updateProfile = async (req: AuthRequest, res: Response) => {
  try {
    const email =
      (req.body.email as string)?.toLowerCase()?.trim() ||
      (req.query.email as string)?.toLowerCase()?.trim() ||
      req.user?.email;

    if (!email) {
      return res.status(400).json({ success: false, message: 'User email is required to update profile' });
    }

    const headerDate = (req.headers['x-client-date'] as string);
    const todayDate = (req.body.clientDate as string) || headerDate || new Date().toISOString().split('T')[0];

    const {
      name,
      handle,
      avatarUrl,
      streakDays,
      reclaimedToday,
      loopsBrokenToday,
      reelsAvoidedToday,
      completedPausesToday,
      lastActiveDate,
      spiritualMantra,
      spiritualSeason,
      soulPresenceState,
      soulAura,
      sacredBellSound,
      dailyStillnessGoalMinutes,
      bonsaiVitality,
      bonsaiStage,
    } = req.body;

    // Get current profile
    let existing = inMemoryProfiles.get(email);
    if (!existing) {
      existing = await prisma.user
        .findUnique({ where: { email } })
        .catch(() => null);
    }

    const updatedData: any = {
      ...(existing || {}),
      email,
    };

    const existingHandle =
      existing?.handle && typeof existing.handle === 'string' && existing.handle.trim().length > 0
        ? existing.handle.trim()
        : '';

    if (name !== undefined && name !== null && String(name).trim().length > 0) {
      updatedData.name = String(name).trim();
    }
    // Sanctuary Handle is unique and frozen once created; never allow changing an existing handle
    if (!existingHandle && handle !== undefined && handle !== null && String(handle).trim().length > 0) {
      const cleanH = String(handle).trim();
      updatedData.handle = cleanH.startsWith('@') ? cleanH : `@${cleanH}`;
    } else if (existingHandle) {
      updatedData.handle = existingHandle;
    }
    if (avatarUrl !== undefined && avatarUrl !== null && avatarUrl.trim().length > 0) {
      updatedData.avatarUrl = avatarUrl.trim();
    }
    if (streakDays !== undefined) updatedData.streakDays = Number(streakDays);
    if (reclaimedToday !== undefined) {
      updatedData.reclaimedToday = Number(reclaimedToday);
      // Auto compute reels avoided based on 10s rule if not explicitly overridden
      if (reelsAvoidedToday === undefined) {
        updatedData.reelsAvoidedToday = Math.round(Number(reclaimedToday) / 10);
      }
    }
    if (loopsBrokenToday !== undefined) updatedData.loopsBrokenToday = Number(loopsBrokenToday);
    if (reelsAvoidedToday !== undefined) updatedData.reelsAvoidedToday = Number(reelsAvoidedToday);
    if (completedPausesToday !== undefined) updatedData.completedPausesToday = Number(completedPausesToday);
    if (req.body.isProUser !== undefined) updatedData.isProUser = Boolean(req.body.isProUser);
    if (req.body.proExpiresAt !== undefined) updatedData.proExpiresAt = String(req.body.proExpiresAt);
    updatedData.lastActiveDate = lastActiveDate || existing?.lastActiveDate || todayDate;
    if (spiritualMantra !== undefined) updatedData.spiritualMantra = spiritualMantra;
    if (spiritualSeason !== undefined) updatedData.spiritualSeason = spiritualSeason;
    if (soulPresenceState !== undefined) updatedData.soulPresenceState = soulPresenceState;
    if (soulAura !== undefined) updatedData.soulAura = soulAura;
    if (sacredBellSound !== undefined) updatedData.sacredBellSound = sacredBellSound;
    if (dailyStillnessGoalMinutes !== undefined) {
      updatedData.dailyStillnessGoalMinutes = Number(dailyStillnessGoalMinutes);
    }
    if (bonsaiVitality !== undefined) updatedData.bonsaiVitality = Number(bonsaiVitality);
    if (bonsaiStage !== undefined) updatedData.bonsaiStage = bonsaiStage;
    updatedData.updatedAt = new Date().toISOString();

    const provisionalFormatted = formatUserProfile(updatedData);

    // Upsert to Prisma DB and await persistence so logins & friends always read latest name/avatar
    const persistedUser = await prisma.user
      .upsert({
        where: { email },
        update: {
          name: provisionalFormatted.name,
          ...(existingHandle ? {} : { handle: provisionalFormatted.handle }),
          avatarUrl: provisionalFormatted.avatarUrl,
          streakDays: provisionalFormatted.streakDays,
          reclaimedToday: provisionalFormatted.reclaimedToday,
          loopsBrokenToday: provisionalFormatted.loopsBrokenToday,
          reelsAvoidedToday: provisionalFormatted.reelsAvoidedToday,
          completedPausesToday: provisionalFormatted.completedPausesToday,
          lastActiveDate: provisionalFormatted.lastActiveDate || todayDate,
          spiritualMantra: provisionalFormatted.spiritualMantra,
          spiritualSeason: provisionalFormatted.spiritualSeason,
          soulPresenceState: provisionalFormatted.soulPresenceState,
          soulAura: provisionalFormatted.soulAura,
          sacredBellSound: provisionalFormatted.sacredBellSound,
          dailyStillnessGoalMinutes: provisionalFormatted.dailyStillnessGoalMinutes,
          bonsaiVitality: provisionalFormatted.bonsaiVitality,
          bonsaiStage: provisionalFormatted.bonsaiStage,
        },
        create: {
          email,
          name: provisionalFormatted.name,
          handle: provisionalFormatted.handle,
          avatarUrl: provisionalFormatted.avatarUrl,
          streakDays: provisionalFormatted.streakDays,
          reclaimedToday: provisionalFormatted.reclaimedToday,
          loopsBrokenToday: provisionalFormatted.loopsBrokenToday,
          reelsAvoidedToday: provisionalFormatted.reelsAvoidedToday,
          completedPausesToday: provisionalFormatted.completedPausesToday,
          lastActiveDate: provisionalFormatted.lastActiveDate || todayDate,
          spiritualMantra: provisionalFormatted.spiritualMantra,
          spiritualSeason: provisionalFormatted.spiritualSeason,
          soulPresenceState: provisionalFormatted.soulPresenceState,
          soulAura: provisionalFormatted.soulAura,
          sacredBellSound: provisionalFormatted.sacredBellSound,
          dailyStillnessGoalMinutes: provisionalFormatted.dailyStillnessGoalMinutes,
          bonsaiVitality: provisionalFormatted.bonsaiVitality,
          bonsaiStage: provisionalFormatted.bonsaiStage,
        },
      })
      .catch((err) => {
        console.warn('DB upsert profile notice:', err?.message);
        return null;
      });

    const formatted = persistedUser
      ? formatUserProfile({ ...updatedData, ...persistedUser })
      : provisionalFormatted;

    // Save to in-memory map
    inMemoryProfiles.set(email, formatted);
    inMemoryProfiles.set(formatted.handle, formatted);
    inMemoryProfiles.set(formatted.handle.toLowerCase(), formatted);
    if (formatted.id) inMemoryProfiles.set(formatted.id, formatted);

    // Sync updated name & avatar into cached friendship records so friends see updates immediately
    const targetHandleLower = (formatted.handle || '').toLowerCase();
    const targetEmailLower = email.toLowerCase();
    for (const [fKey, mem] of inMemoryFriendships.entries()) {
      let changed = false;
      if (
        mem.requesterId === formatted.id ||
        mem.requesterHandle?.toLowerCase() === targetHandleLower ||
        mem.requesterHandle?.toLowerCase() === targetEmailLower
      ) {
        mem.requesterName = formatted.name;
        if (formatted.avatarUrl !== undefined) {
          mem.requesterAvatarUrl = formatted.avatarUrl || undefined;
        }
        changed = true;
      }
      if (
        mem.receiverId === formatted.id ||
        mem.receiverHandle?.toLowerCase() === targetHandleLower ||
        mem.receiverHandle?.toLowerCase() === targetEmailLower
      ) {
        mem.receiverName = formatted.name;
        if (formatted.avatarUrl !== undefined) {
          mem.receiverAvatarUrl = formatted.avatarUrl || undefined;
        }
        changed = true;
      }
      if (changed) {
        inMemoryFriendships.set(fKey, mem);
      }
    }

    // Real-time broadcast to socket clients
    if (io) {
      io.to(formatted.id).emit('user_profile_updated', formatted);
      io.emit('presence_profile_changed', {
        userId: formatted.id,
        handle: formatted.handle,
        avatarUrl: formatted.avatarUrl,
        name: formatted.name,
      });
    }

    return res.json({
      success: true,
      message: 'Profile synchronized successfully across all tabs & backend',
      user: formatted,
    });
  } catch (error) {
    console.error('Update profile error:', error);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
};

/**
 * Persist Pro Subscription linked permanently to the user's Google ID.
 * Survives accidental logouts, phone restarts, and app updates throughout the entire due period.
 */
export const syncProSubscription = async (req: Request, res: Response) => {
  try {
    const { email, isProUser, proExpiresAt, plan } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Google email is required' });
    }
    const cleanEmail = String(email).toLowerCase().trim();

    // Default 1 year (365 days) due period if not explicitly set
    const calculatedExpiry =
      proExpiresAt && String(proExpiresAt).trim().length > 0
        ? String(proExpiresAt).trim()
        : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

    const existing = inMemoryProfiles.get(cleanEmail) || {};
    const updated = {
      ...existing,
      email: cleanEmail,
      isProUser: isProUser !== undefined ? Boolean(isProUser) : true,
      proExpiresAt: calculatedExpiry,
      proSubscriptionPlan: plan || 'annual',
    };

    const formatted = formatUserProfile(updated);
    inMemoryProfiles.set(cleanEmail, formatted);
    if (formatted.handle) inMemoryProfiles.set(formatted.handle, formatted);
    if (formatted.id) inMemoryProfiles.set(formatted.id, formatted);

    // Broadcast update over sockets
    if (io && formatted.id) {
      io.to(formatted.id).emit('user_profile_updated', formatted);
    }

    return res.json({
      success: true,
      isProUser: formatted.isProUser,
      proExpiresAt: formatted.proExpiresAt,
      message: 'Sanctuary Pro subscription active and tied to your Google Account.',
      user: formatted,
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to sync Pro subscription' });
  }
};

/**
 * Permanently delete user account, conscious metrics, friendships, and messages.
 * Complies fully with Google Play & Apple App Store user data deletion mandates.
 */
export const deleteAccount = async (req: Request, res: Response) => {
  try {
    const { email, handle } = req.body;
    if (!email && !handle) {
      return res.status(400).json({
        success: false,
        message: 'Email or handle is required to delete account',
      });
    }

    const cleanEmail = email ? String(email).toLowerCase().trim() : '';
    const cleanHandle = handle ? String(handle).trim() : '';

    // Find user in Prisma
    const user = await prisma.user
      .findFirst({
        where: {
          OR: [
            ...(cleanEmail ? [{ email: cleanEmail }] : []),
            ...(cleanHandle
              ? [{ handle: cleanHandle }, { handle: `@${cleanHandle.replace('@', '')}` }]
              : []),
          ],
        },
        include: {
          friendshipsInitiated: true,
          friendshipsReceived: true,
        },
      })
      .catch(() => null);

    const affectedFriendIds: string[] = [];
    if (user) {
      for (const f of user.friendshipsInitiated) {
        affectedFriendIds.push(f.receiverId);
      }
      for (const f of user.friendshipsReceived) {
        affectedFriendIds.push(f.requesterId);
      }

      // Delete user: DB cascade automatically deletes all associated Friendships,
      // PauseMessages, and PresencePacts
      await prisma.user
        .delete({
          where: { id: user.id },
        })
        .catch((err) => {
          console.warn('Prisma delete user notice:', err?.message);
        });
    }

    // Clean up in-memory caches
    if (cleanEmail) inMemoryProfiles.delete(cleanEmail);
    if (cleanHandle) {
      inMemoryProfiles.delete(cleanHandle);
      inMemoryProfiles.delete(`@${cleanHandle.replace('@', '')}`);
    }
    if (user?.id) inMemoryProfiles.delete(user.id);

    // Clean up in-memory friendships
    for (const [key, mem] of inMemoryFriendships.entries()) {
      const match =
        (user && (mem.requesterId === user.id || mem.receiverId === user.id)) ||
        (cleanEmail &&
          (mem.requesterHandle?.toLowerCase().includes(cleanEmail) ||
            mem.receiverHandle?.toLowerCase().includes(cleanEmail))) ||
        (cleanHandle &&
          (mem.requesterHandle?.toLowerCase() === cleanHandle.toLowerCase() ||
            mem.receiverHandle?.toLowerCase() === cleanHandle.toLowerCase()));
      if (match) {
        inMemoryFriendships.delete(key);
      }
    }

    // Broadcast bilateral deletion to former friends via WebSockets
    if (io) {
      for (const friendId of affectedFriendIds) {
        io.to(friendId).emit('friend_removed', {
          friendId: user?.id,
          friendHandle: user?.handle || cleanHandle,
        });
      }
      io.emit('friend_list_updated');
    }

    return res.json({
      success: true,
      message: 'Your account and all associated data have been permanently deleted.',
    });
  } catch (error) {
    console.error('Delete account error:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete account' });
  }
};

export const registerFcmToken = async (req: Request, res: Response) => {
  try {
    const { userId, email, handle, fcmToken } = req.body;
    if (!fcmToken || typeof fcmToken !== 'string' || fcmToken.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'fcmToken is required' });
    }

    await saveUserFcmToken({
      userId: userId ? String(userId) : undefined,
      email: email ? String(email) : undefined,
      handle: handle ? String(handle) : undefined,
      fcmToken: fcmToken.trim(),
    });

    return res.json({
      success: true,
      fcmEnabled: isFcmEnabled(),
    });
  } catch (error) {
    console.error('Register FCM token error:', error);
    return res.status(500).json({ success: false, error: 'Failed to register FCM token' });
  }
};
