import { Request, Response } from 'express';
import prisma from '../config/db';
import { io } from '../server';
import { sendPushNotification } from '../services/firebase.service';
import { inMemoryProfiles } from './auth.controller';

// Resilient in-memory fallback cache for friendships
interface InMemoryFriendship {
  id: string;
  requesterId: string;
  requesterHandle: string;
  requesterName: string;
  requesterAvatarUrl?: string;
  receiverId: string;
  receiverHandle: string;
  receiverName: string;
  receiverAvatarUrl?: string;
  status: 'pending' | 'accepted' | 'declined';
  createdAt: string;
}

export const inMemoryFriendships = new Map<string, InMemoryFriendship>();

async function findUserByEmailOrHandle(identifier: string) {
  if (!identifier) return null;
  const clean = identifier.trim().toLowerCase();
  const handleWithAt = clean.startsWith('@') ? clean : `@${clean}`;
  const handleWithoutAt = clean.startsWith('@') ? clean.substring(1) : clean;

  const user = await prisma.user
    .findFirst({
      where: {
        OR: [
          { email: clean },
          { handle: handleWithAt },
          { handle: handleWithoutAt },
          { handle: identifier.trim() },
        ],
      },
    })
    .catch(() => null);

  if (user) return user;

  // Fallback to in-memory profiles cache during cold-starts / transient DB hiccups
  const cached =
    inMemoryProfiles.get(clean) ||
    inMemoryProfiles.get(handleWithAt) ||
    inMemoryProfiles.get(handleWithoutAt) ||
    inMemoryProfiles.get(identifier.trim());
  if (cached) return cached;

  return null;
}

// 1. Search if a user handle exists on Instaloop
export const searchUserByHandle = async (req: Request, res: Response) => {
  try {
    const handleQuery = (req.query.handle as string)?.trim();
    if (!handleQuery) {
      return res.status(400).json({ found: false, message: 'Handle is required' });
    }

    const user = await findUserByEmailOrHandle(handleQuery);
    if (!user) {
      return res.status(404).json({
        found: false,
        message: `No user found with handle "${handleQuery}". Only registered accounts can be added as friends.`,
      });
    }

    return res.json({
      found: true,
      user: {
        id: user.id,
        name: user.name,
        handle: user.handle,
        avatarUrl: user.avatarUrl,
      },
    });
  } catch (error) {
    return res.status(500).json({ found: false, error: 'Failed to search user' });
  }
};

// 2. Send Friend Request (Real users only, status stays pending until accepted)
export const sendFriendRequest = async (req: Request, res: Response) => {
  try {
    const { requesterEmail, requesterHandle, targetHandle } = req.body;

    if (!targetHandle) {
      return res.status(400).json({ success: false, message: 'Target handle is required' });
    }

    // Resolve requester
    let requester = await findUserByEmailOrHandle(requesterEmail || requesterHandle);
    if (!requester && requesterEmail) {
      // Auto-register requester if needed
      const cleanEmail = requesterEmail.trim().toLowerCase();
      const defaultHandle = requesterHandle || `@${cleanEmail.split('@')[0]}`;
      requester = await prisma.user
        .create({
          data: {
            email: cleanEmail,
            name: defaultHandle.replace('@', ''),
            handle: defaultHandle,
          },
        })
        .catch(() => null);
    }

    if (!requester) {
      return res.status(401).json({ success: false, message: 'Please sign in to send friend requests' });
    }

    // Resolve target user
    const targetUser = await findUserByEmailOrHandle(targetHandle);
    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: `User "${targetHandle}" does not exist on Instaloop. Invite them to install the app first!`,
      });
    }

    // Cannot add yourself
    if (
      targetUser.id === requester.id ||
      targetUser.handle.toLowerCase() === requester.handle.toLowerCase() ||
      targetUser.email.toLowerCase() === requester.email.toLowerCase()
    ) {
      return res.status(400).json({
        success: false,
        message: 'You cannot send a friend request to yourself.',
      });
    }

    // Check existing friendship in DB
    const existing = await prisma.friendship
      .findFirst({
        where: {
          OR: [
            { requesterId: requester.id, receiverId: targetUser.id },
            { requesterId: targetUser.id, receiverId: requester.id },
          ],
        },
      })
      .catch(() => null);

    if (existing) {
      if (existing.status === 'accepted') {
        return res.status(400).json({
          success: false,
          message: `You are already friends with ${targetUser.handle}!`,
        });
      }
      if (existing.status === 'pending') {
        if (existing.requesterId === requester.id) {
          return res.status(400).json({
            success: false,
            message: `Friend request to ${targetUser.handle} is already pending their acceptance.`,
          });
        } else {
          // Target user already sent a request to requester: auto-accept!
          await prisma.friendship.update({
            where: { id: existing.id },
            data: { status: 'accepted' },
          });

          if (io) {
            io.to(requester.id).emit('friend_request_accepted', {
              friend: {
                id: targetUser.id,
                name: targetUser.name,
                handle: targetUser.handle,
                avatarUrl: targetUser.avatarUrl,
              },
            });
            io.to(targetUser.id).emit('friend_request_accepted', {
              friend: {
                id: requester.id,
                name: requester.name,
                handle: requester.handle,
                avatarUrl: requester.avatarUrl,
              },
            });
            io.emit('friend_request_accepted');
          }

          void sendPushNotification({
            target: { userId: targetUser.id, email: targetUser.email, handle: targetUser.handle },
            title: '✨ Mindful Circle Connected',
            body: `${requester.name} (${requester.handle}) accepted your invite!`,
            data: { type: 'friend_accepted', openTab: 'friends' },
          });

          return res.json({
            success: true,
            accepted: true,
            message: `Connected! ${targetUser.handle} had already invited you. You are now friends!`,
          });
        }
      }
    }

    // Create pending friendship in database
    const friendship = await prisma.friendship
      .create({
        data: {
          requesterId: requester.id,
          receiverId: targetUser.id,
          status: 'pending',
        },
      })
      .catch(() => null);

    const friendshipId = friendship?.id || `req-${Date.now()}`;

    // Cache in memory fallback
    inMemoryFriendships.set(friendshipId, {
      id: friendshipId,
      requesterId: requester.id,
      requesterHandle: requester.handle,
      requesterName: requester.name,
      requesterAvatarUrl: requester.avatarUrl || undefined,
      receiverId: targetUser.id,
      receiverHandle: targetUser.handle,
      receiverName: targetUser.name,
      receiverAvatarUrl: targetUser.avatarUrl || undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });

    // Notify target user via WebSocket in real time
    if (io) {
      const payload = {
        requestId: friendshipId,
        requesterId: requester.id,
        requesterName: requester.name,
        requesterHandle: requester.handle,
        requesterAvatarUrl: requester.avatarUrl,
        createdAt: new Date().toISOString(),
      };
      io.to(targetUser.id).emit('friend_request_received', payload);
      io.emit('friend_request_received', payload);
    }

    // Send instant FCM push notification
    void sendPushNotification({
      target: { userId: targetUser.id, email: targetUser.email, handle: targetUser.handle },
      title: '🤝 New Mindful Friend Request',
      body: `${requester.name} (${requester.handle}) wants to connect with you.`,
      data: {
        type: 'friend_request',
        requestId: String(friendshipId),
        requesterName: String(requester.name),
        requesterHandle: String(requester.handle),
        openTab: 'friends',
      },
    });

    return res.status(201).json({
      success: true,
      message: `Friend request sent to ${targetUser.handle}! They must accept before appearing in your circle.`,
      requestId: friendshipId,
    });
  } catch (error) {
    console.error('sendFriendRequest error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send friend request' });
  }
};

// 3. Get incoming & outgoing friend requests
export const getFriendRequests = async (req: Request, res: Response) => {
  try {
    const userEmail = (req.query.email as string)?.trim();
    const userHandle = (req.query.handle as string)?.trim();

    const user = await findUserByEmailOrHandle(userEmail || userHandle);
    if (!user) {
      return res.json({ success: true, incoming: [], outgoing: [] });
    }

    // 1. Incoming pending requests (others sent to this user)
    const dbIncoming = await prisma.friendship
      .findMany({
        where: {
          receiverId: user.id,
          status: 'pending',
        },
        include: {
          requester: true,
        },
        orderBy: { createdAt: 'desc' },
      })
      .catch(() => []);

    const incoming = dbIncoming.map((f: any) => ({
      id: f.id,
      requesterId: f.requester.id,
      requesterName: f.requester.name,
      requesterHandle: f.requester.handle,
      requesterAvatarUrl: f.requester.avatarUrl,
      createdAt: f.createdAt,
    }));

    // 2. Outgoing pending requests (this user sent to others)
    const dbOutgoing = await prisma.friendship
      .findMany({
        where: {
          requesterId: user.id,
          status: 'pending',
        },
        include: {
          receiver: true,
        },
        orderBy: { createdAt: 'desc' },
      })
      .catch(() => []);

    const outgoing = dbOutgoing.map((f: any) => ({
      id: f.id,
      receiverId: f.receiver.id,
      receiverName: f.receiver.name,
      receiverHandle: f.receiver.handle,
      receiverAvatarUrl: f.receiver.avatarUrl,
      status: 'pending',
      createdAt: f.createdAt,
    }));

    return res.json({
      success: true,
      incoming,
      outgoing,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to fetch friend requests' });
  }
};

// 4. Respond to Friend Request (Accept or Decline)
export const respondToFriendRequest = async (req: Request, res: Response) => {
  try {
    const { requestId, action, userEmail } = req.body;

    if (!requestId || !action) {
      return res.status(400).json({ success: false, message: 'requestId and action are required' });
    }

    if (action === 'accept') {
      const friendship = await prisma.friendship
        .update({
          where: { id: requestId },
          data: { status: 'accepted' },
          include: { requester: true, receiver: true },
        })
        .catch(() => null);

      if (inMemoryFriendships.has(requestId)) {
        const mem = inMemoryFriendships.get(requestId)!;
        mem.status = 'accepted';
      }

      // Notify both parties over WebSockets in real time
      if (io) {
        if (friendship) {
          io.to(friendship.requesterId).emit('friend_request_accepted', {
            friend: {
              id: friendship.receiver.id,
              name: friendship.receiver.name,
              handle: friendship.receiver.handle,
              avatarUrl: friendship.receiver.avatarUrl,
            },
          });
          io.to(friendship.receiverId).emit('friend_request_accepted', {
            friend: {
              id: friendship.requester.id,
              name: friendship.requester.name,
              handle: friendship.requester.handle,
              avatarUrl: friendship.requester.avatarUrl,
            },
          });
        }
        io.emit('friend_request_accepted');
      }

      if (friendship) {
        void sendPushNotification({
          target: {
            userId: friendship.requester.id,
            email: friendship.requester.email,
            handle: friendship.requester.handle,
          },
          title: '✨ Friend Request Accepted',
          body: `${friendship.receiver.name} (${friendship.receiver.handle}) is now in your Mindful Circle!`,
          data: { type: 'friend_accepted', openTab: 'friends' },
        });
      } else if (inMemoryFriendships.has(requestId)) {
        const mem = inMemoryFriendships.get(requestId)!;
        void sendPushNotification({
          target: { userId: mem.requesterId, handle: mem.requesterHandle },
          title: '✨ Friend Request Accepted',
          body: `${mem.receiverName} (${mem.receiverHandle}) is now in your Mindful Circle!`,
          data: { type: 'friend_accepted', openTab: 'friends' },
        });
      }

      let acceptedFriendPayload: any = undefined;
      if (friendship) {
        let cleanAvatar = friendship.requester.avatarUrl || '';
        if (cleanAvatar.includes('photo-1534528741775')) cleanAvatar = '';
        acceptedFriendPayload = {
          id: friendship.requester.id,
          name: friendship.requester.name,
          handle: friendship.requester.handle,
          avatarUrl: cleanAvatar,
          quote: friendship.requester.spiritualMantra || 'Mindful intentional pause partner.',
          status: 'Active now • Connected',
          isOnline: true,
          lastPauseTime: 'Recently',
          defaultSeconds: 15,
          syncStreakDays: 1,
          pactActiveToday: true,
        };
      } else if (inMemoryFriendships.has(requestId)) {
        const mem = inMemoryFriendships.get(requestId)!;
        let cleanAvatar = mem.requesterAvatarUrl || '';
        if (cleanAvatar.includes('photo-1534528741775')) cleanAvatar = '';
        acceptedFriendPayload = {
          id: mem.requesterId || mem.requesterHandle,
          name: mem.requesterName,
          handle: mem.requesterHandle,
          avatarUrl: cleanAvatar,
          quote: 'Mindful intentional pause partner.',
          status: 'Active now • Connected',
          isOnline: true,
          lastPauseTime: 'Recently',
          defaultSeconds: 15,
          syncStreakDays: 1,
          pactActiveToday: true,
        };
      }

      return res.json({
        success: true,
        message: 'Friend request accepted! You are now connected in your mindful circle.',
        friend: acceptedFriendPayload,
      });
    } else {
      // Decline: delete the request record
      await prisma.friendship
        .delete({
          where: { id: requestId },
        })
        .catch(() => null);

      inMemoryFriendships.delete(requestId);

      return res.json({
        success: true,
        message: 'Friend request declined.',
      });
    }
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to respond to friend request' });
  }
};

// In-memory cache for IP-based automatic invite connections when downloading the APK
export const pendingInvitesByIp = new Map<string, { inviterHandle: string; timestamp: number }>();

export function recordPendingInviteIp(req: Request, inviterHandle: string) {
  try {
    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '';
    if (clientIp && inviterHandle) {
      const clean = inviterHandle.trim();
      const withAt = clean.startsWith('@') ? clean : `@${clean}`;
      pendingInvitesByIp.set(clientIp, {
        inviterHandle: withAt,
        timestamp: Date.now(),
      });
    }
  } catch (_) {}
}

// 5. Get Accepted Real Friends List (Bidirectional: checks requester & receiver across DB & in-memory)
export const getFriendsList = async (req: Request, res: Response) => {
  try {
    const userEmail = (req.query.email as string)?.trim().toLowerCase();
    const userHandle = (req.query.handle as string)?.trim();

    const normalizedEmail = userEmail || '';
    const normalizedHandle = userHandle || '';
    const handleWithAt = normalizedHandle.startsWith('@') ? normalizedHandle.toLowerCase() : `@${normalizedHandle.toLowerCase()}`;
    const handleWithoutAt = normalizedHandle.startsWith('@') ? normalizedHandle.substring(1).toLowerCase() : normalizedHandle.toLowerCase();

    // Find ALL user profiles in database that match this user's email or handle
    const matchingUsers = await prisma.user
      .findMany({
        where: {
          OR: [
            ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
            ...(normalizedHandle
              ? [
                  { handle: handleWithAt },
                  { handle: handleWithoutAt },
                  { handle: normalizedHandle },
                ]
              : []),
          ],
        },
      })
      .catch(() => []);

    const userIds = Array.from(new Set(matchingUsers.map((u: any) => u.id)));
    if (normalizedEmail && !userIds.includes(normalizedEmail.split('@')[0])) {
      userIds.push(normalizedEmail.split('@')[0]);
    }

    const friendsMap = new Map<string, any>();

    // 1. Query Prisma DB for accepted friendships for ANY of the user's matching IDs
    if (userIds.length > 0) {
      const dbFriendships = await prisma.friendship
        .findMany({
          where: {
            status: 'accepted',
            OR: [
              { requesterId: { in: userIds } },
              { receiverId: { in: userIds } },
            ],
          },
          include: {
            requester: true,
            receiver: true,
          },
          orderBy: { updatedAt: 'desc' },
        })
        .catch(() => []);

      for (const f of dbFriendships) {
        const otherUser = userIds.includes(f.requesterId) ? f.receiver : f.requester;
        if (otherUser && !userIds.includes(otherUser.id)) {
          let cleanAvatar = otherUser.avatarUrl || '';
          if (cleanAvatar.includes('photo-1534528741775')) cleanAvatar = '';

          const key = otherUser.handle?.toLowerCase() || otherUser.id;
          friendsMap.set(key, {
            id: otherUser.id,
            name: otherUser.name,
            handle: otherUser.handle,
            avatarUrl: cleanAvatar,
            quote: otherUser.spiritualMantra || 'Mindful intentional pause partner.',
            status: 'Active now • Connected',
            isOnline: true,
            lastPauseTime: 'Recently',
            defaultSeconds: 15,
            syncStreakDays: otherUser.streakDays ?? 1,
            reclaimedTodaySeconds: otherUser.reclaimedToday ?? 0,
            loopsBrokenToday: otherUser.loopsBrokenToday ?? 0,
            bonsaiVitality: otherUser.bonsaiVitality ?? 50,
            pactActiveToday: true,
          });
        }
      }
    }

    // 2. Query in-memory friendships for fallback / real-time synchronization
    for (const [, mem] of inMemoryFriendships.entries()) {
      if (mem.status === 'accepted') {
        const isUserRequester =
          userIds.includes(mem.requesterId) ||
          (normalizedEmail && mem.requesterHandle?.toLowerCase() === normalizedEmail) ||
          (normalizedEmail && mem.requesterHandle?.toLowerCase().includes(normalizedEmail.split('@')[0])) ||
          mem.requesterHandle?.toLowerCase() === handleWithAt ||
          mem.requesterHandle?.toLowerCase() === handleWithoutAt;

        const isUserReceiver =
          userIds.includes(mem.receiverId) ||
          (normalizedEmail && mem.receiverHandle?.toLowerCase() === normalizedEmail) ||
          (normalizedEmail && mem.receiverHandle?.toLowerCase().includes(normalizedEmail.split('@')[0])) ||
          mem.receiverHandle?.toLowerCase() === handleWithAt ||
          mem.receiverHandle?.toLowerCase() === handleWithoutAt;

        if (isUserRequester) {
          const key = mem.receiverHandle?.toLowerCase() || mem.receiverId;
          if (key && !friendsMap.has(key)) {
            let cleanAvatar = mem.receiverAvatarUrl || '';
            if (cleanAvatar.includes('photo-1534528741775')) cleanAvatar = '';
            friendsMap.set(key, {
              id: mem.receiverId || key,
              name: mem.receiverName,
              handle: mem.receiverHandle,
              avatarUrl: cleanAvatar,
              quote: 'Mindful intentional pause partner.',
              status: 'Active now • Connected',
              isOnline: true,
              lastPauseTime: 'Recently',
              defaultSeconds: 15,
              syncStreakDays: 1,
              pactActiveToday: true,
            });
          }
        } else if (isUserReceiver) {
          const key = mem.requesterHandle?.toLowerCase() || mem.requesterId;
          if (key && !friendsMap.has(key)) {
            let cleanAvatar = mem.requesterAvatarUrl || '';
            if (cleanAvatar.includes('photo-1534528741775')) cleanAvatar = '';
            friendsMap.set(key, {
              id: mem.requesterId || key,
              name: mem.requesterName,
              handle: mem.requesterHandle,
              avatarUrl: cleanAvatar,
              quote: 'Mindful intentional pause partner.',
              status: 'Active now • Connected',
              isOnline: true,
              lastPauseTime: 'Recently',
              defaultSeconds: 15,
              syncStreakDays: 1,
              pactActiveToday: true,
            });
          }
        }
      }
    }

    return res.json({
      success: true,
      friends: Array.from(friendsMap.values()),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to fetch friends list' });
  }
};

// 6. Connect via Secret Invite Link (Instant mutual bidirectional connection)
export const connectViaSecretInvite = async (req: Request, res: Response) => {
  try {
    const { inviterHandle, userEmail, userHandle } = req.body;
    if (!inviterHandle) {
      return res.status(400).json({ success: false, message: 'Inviter handle is required' });
    }

    const cleanInviter = (inviterHandle as string).trim();
    const inviter = await findUserByEmailOrHandle(cleanInviter);
    if (!inviter) {
      return res.status(404).json({
        success: false,
        message: `Inviter "${cleanInviter}" not found. Please verify the secret link.`,
      });
    }

    // Resolve current user (the invitee)
    let user = await findUserByEmailOrHandle(userEmail || userHandle);
    if (!user && (userEmail || userHandle)) {
      const cleanEmail = (userEmail || `${(userHandle || 'user').replace('@', '')}@instaloop.mindful`).trim().toLowerCase();
      const defaultHandle = userHandle || `@${cleanEmail.split('@')[0]}`;
      user = await prisma.user
        .create({
          data: {
            email: cleanEmail,
            name: defaultHandle.replace('@', ''),
            handle: defaultHandle,
          },
        })
        .catch(() => null);
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Your user profile could not be verified. Please log in first.',
      });
    }

    if (inviter.id === user.id) {
      return res.status(400).json({
        success: false,
        message: 'You cannot invite yourself via your own secret link!',
      });
    }

    // Create or update friendship in database
    let friendship = await prisma.friendship
      .findFirst({
        where: {
          OR: [
            { requesterId: inviter.id, receiverId: user.id },
            { requesterId: user.id, receiverId: inviter.id },
          ],
        },
      })
      .catch(() => null);

    if (friendship) {
      if (friendship.status !== 'accepted') {
        friendship = await prisma.friendship.update({
          where: { id: friendship.id },
          data: { status: 'accepted' },
        });
      }
    } else {
      friendship = await prisma.friendship.create({
        data: {
          requesterId: inviter.id,
          receiverId: user.id,
          status: 'accepted',
        },
      }).catch(async () => {
        // Fallback update
        return await prisma.friendship.findFirst({
          where: {
            OR: [
              { requesterId: inviter.id, receiverId: user.id },
              { requesterId: user.id, receiverId: inviter.id },
            ],
          },
        });
      });
    }

    // Record in-memory bidirectional connection
    const fId = friendship?.id || `friend-${Date.now()}`;
    inMemoryFriendships.set(fId, {
      id: fId,
      requesterId: inviter.id,
      requesterHandle: inviter.handle,
      requesterName: inviter.name,
      requesterAvatarUrl: (inviter.avatarUrl?.includes('photo-1534528741775') ? '' : inviter.avatarUrl) || undefined,
      receiverId: user.id,
      receiverHandle: user.handle,
      receiverName: user.name,
      receiverAvatarUrl: (user.avatarUrl?.includes('photo-1534528741775') ? '' : user.avatarUrl) || undefined,
      status: 'accepted',
      createdAt: new Date().toISOString(),
    });

    // Real-time notification via WebSockets
    if (io) {
      io.to(inviter.id).emit('friend_connected', {
        friend: {
          id: user.id,
          name: user.name,
          handle: user.handle,
          avatarUrl: user.avatarUrl?.includes('photo-1534528741775') ? '' : user.avatarUrl,
        },
      });
      io.to(user.id).emit('friend_connected', {
        friend: {
          id: inviter.id,
          name: inviter.name,
          handle: inviter.handle,
          avatarUrl: inviter.avatarUrl?.includes('photo-1534528741775') ? '' : inviter.avatarUrl,
        },
      });
      io.emit('friend_request_accepted');
    }

    void sendPushNotification({
      target: { userId: inviter.id, email: inviter.email, handle: inviter.handle },
      title: '✨ Invite Link Accepted',
      body: `${user.name} (${user.handle}) joined your Mindful Circle!`,
      data: { type: 'friend_accepted', openTab: 'friends' },
    });

    let cleanInviterAvatar = inviter.avatarUrl || '';
    if (cleanInviterAvatar.includes('photo-1534528741775')) cleanInviterAvatar = '';

    return res.json({
      success: true,
      message: `✨ You and ${inviter.name} (${inviter.handle}) are now connected as mindful friends!`,
      friend: {
        id: inviter.id,
        name: inviter.name,
        handle: inviter.handle,
        avatarUrl: cleanInviterAvatar,
        quote: inviter.spiritualMantra || 'Mindful intentional pause partner.',
        status: 'Active now • Connected',
        isOnline: true,
        lastPauseTime: 'Just now',
        defaultSeconds: 15,
        syncStreakDays: 1,
        pactActiveToday: true,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to connect via secret invite' });
  }
};

// 7. Auto-Connect on Download (Called on app launch to connect user who downloaded via invite link)
export const autoConnectOnDownload = async (req: Request, res: Response) => {
  try {
    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '';
    const userEmail = (req.query.email as string)?.trim().toLowerCase();
    const userHandle = (req.query.handle as string)?.trim();

    if (!clientIp || !pendingInvitesByIp.has(clientIp)) {
      return res.json({ connected: false, message: 'No pending invite for this IP' });
    }

    const pending = pendingInvitesByIp.get(clientIp)!;
    // Valid for 3 hours (180 minutes)
    if (Date.now() - pending.timestamp > 3 * 60 * 60 * 1000) {
      pendingInvitesByIp.delete(clientIp);
      return res.json({ connected: false, message: 'Invite expired' });
    }

    if (!userEmail && !userHandle) {
      return res.json({ connected: false, pendingInviter: pending.inviterHandle });
    }

    const inviter = await findUserByEmailOrHandle(pending.inviterHandle);
    let user = await findUserByEmailOrHandle(userEmail || userHandle || '');
    if (!user && (userEmail || userHandle)) {
      const cleanEmail = (userEmail || `${(userHandle || 'user').replace('@', '')}@instaloop.mindful`).toLowerCase();
      const defaultHandle = userHandle || `@${cleanEmail.split('@')[0]}`;
      user = await prisma.user
        .create({
          data: {
            email: cleanEmail,
            name: defaultHandle.replace('@', ''),
            handle: defaultHandle,
          },
        })
        .catch(() => null);
    }

    if (inviter && user && inviter.id !== user.id) {
      // Connect mutually
      await prisma.friendship
        .upsert({
          where: {
            requesterId_receiverId: {
              requesterId: inviter.id,
              receiverId: user.id,
            },
          },
          update: { status: 'accepted' },
          create: {
            requesterId: inviter.id,
            receiverId: user.id,
            status: 'accepted',
          },
        })
        .catch(async () => {
          await prisma.friendship.updateMany({
            where: {
              OR: [
                { requesterId: inviter.id, receiverId: user.id },
                { requesterId: user.id, receiverId: inviter.id },
              ],
            },
            data: { status: 'accepted' },
          }).catch(() => {});
        });

      const fId = `friend-${Date.now()}`;
      inMemoryFriendships.set(fId, {
        id: fId,
        requesterId: inviter.id,
        requesterHandle: inviter.handle,
        requesterName: inviter.name,
        receiverId: user.id,
        receiverHandle: user.handle,
        receiverName: user.name,
        status: 'accepted',
        createdAt: new Date().toISOString(),
      });

      pendingInvitesByIp.delete(clientIp);

      if (io) {
        io.to(inviter.id).emit('friend_connected', { friend: user });
        io.to(user.id).emit('friend_connected', { friend: inviter });
        io.emit('friend_request_accepted');
      }

      let cleanInviterAvatar = inviter.avatarUrl || '';
      if (cleanInviterAvatar.includes('photo-1534528741775')) cleanInviterAvatar = '';

      return res.json({
        connected: true,
        message: `✨ Connected with ${inviter.name} (${inviter.handle}) automatically from download!`,
        friend: {
          id: inviter.id,
          name: inviter.name,
          handle: inviter.handle,
          avatarUrl: cleanInviterAvatar,
          quote: inviter.spiritualMantra || 'Mindful intentional pause partner.',
          status: 'Active now • Connected',
          isOnline: true,
          defaultSeconds: 15,
          syncStreakDays: 1,
          pactActiveToday: true,
        },
      });
    }

    return res.json({ connected: false });
  } catch (err) {
    return res.status(500).json({ connected: false });
  }
};

// 8. Web Landing Page for Secret Invite Link (/invite/:handle, /invite, /join)
export const serveInvitePage = async (req: Request, res: Response) => {
  try {
    const rawHandle = (req.params.handle || req.query.from || req.query.handle || '@mindful') as string;
    const cleanHandle = rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`;

    // Record IP for automatic seamless connection when they download the app
    recordPendingInviteIp(req, cleanHandle);

    const inviter = await findUserByEmailOrHandle(cleanHandle);
    const displayName = inviter?.name || cleanHandle.replace('@', '');

    // Check if user has a real custom profile picture (NEVER send the lady stock photo)
    const rawAvatar = inviter?.avatarUrl?.trim() || '';
    const hasCustomAvatar = rawAvatar.length > 0 && !rawAvatar.includes('photo-1534528741775');
    const avatarUrl = hasCustomAvatar ? rawAvatar : '';

    const roomParam = req.query.room ? `&room=${encodeURIComponent(String(req.query.room))}` : '';
    const appDeepLink = `instaloop://invite?from=${encodeURIComponent(cleanHandle)}${roomParam}`;
    const downloadApkLink = `/download/apk?ref=${encodeURIComponent(cleanHandle)}${roomParam}`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Instaloop • Mindful Invitation from ${displayName}</title>

  <!-- Open Graph Meta Tags (Logo of app shown with invite) -->
  <meta property="og:site_name" content="Instaloop">
  <meta property="og:title" content="Instaloop • Mindful Invitation from ${displayName}">
  <meta property="og:description" content="Connect with ${displayName} on Instaloop to escape infinite scrolling and exchange calming micro-pauses.">
  <meta property="og:image" content="https://instaloop-backend.onrender.com/logo.png">
  <meta property="og:image:width" content="512">
  <meta property="og:image:height" content="512">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="Instaloop • Mindful Invitation from ${displayName}">
  <meta name="twitter:description" content="Connect with ${displayName} on Instaloop to escape infinite scrolling.">
  <meta name="twitter:image" content="https://instaloop-backend.onrender.com/logo.png">

  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0B100C;
      color: #E2E8F0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      position: relative;
      overflow-x: hidden;
    }
    .aura {
      position: absolute;
      top: 15%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: 420px;
      height: 420px;
      background: radial-gradient(circle, rgba(52, 211, 153, 0.22) 0%, rgba(16, 185, 129, 0.05) 50%, transparent 70%);
      border-radius: 50%;
      pointer-events: none;
      z-index: 0;
    }
    .card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 440px;
      background: rgba(22, 32, 25, 0.92);
      border: 1px solid rgba(52, 211, 153, 0.28);
      border-radius: 28px;
      padding: 32px 24px;
      text-align: center;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(16px);
    }
    
    /* App Logo Header */
    .brand-header {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 6px 16px;
      background: rgba(14, 18, 28, 0.8);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 999px;
      margin-bottom: 20px;
      box-shadow: 0 4px 16px rgba(52, 211, 153, 0.2);
    }
    .brand-logo-img {
      width: 28px;
      height: 28px;
      border-radius: 7px;
    }
    .brand-title {
      font-size: 15px;
      font-weight: 800;
      color: #FFFFFF;
      letter-spacing: -0.3px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      background: rgba(52, 211, 153, 0.12);
      border: 1px solid rgba(52, 211, 153, 0.3);
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      color: #34D399;
      letter-spacing: 0.8px;
      text-transform: uppercase;
      margin-bottom: 18px;
    }

    .avatar-wrapper {
      position: relative;
      width: 92px;
      height: 92px;
      margin: 0 auto 16px;
    }
    .avatar-img {
      width: 92px;
      height: 92px;
      border-radius: 50%;
      object-fit: cover;
      border: 3px solid #34D399;
      box-shadow: 0 8px 24px rgba(52, 211, 153, 0.3);
    }

    /* Blank Profile Picture: Clean minimalist silhouette with emerald tone */
    .avatar-blank {
      width: 92px;
      height: 92px;
      border-radius: 50%;
      background: linear-gradient(135deg, #1C2822, #0E1612);
      border: 2.5px solid #34D399;
      box-shadow: 0 8px 24px rgba(52, 211, 153, 0.25);
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto;
    }
    .avatar-blank svg {
      width: 48px;
      height: 48px;
    }

    .title {
      font-size: 22px;
      font-weight: 700;
      color: #FFFFFF;
      margin-bottom: 6px;
      letter-spacing: -0.4px;
    }
    .subtitle {
      font-size: 14px;
      color: #94A3B8;
      line-height: 1.5;
      margin-bottom: 24px;
    }
    .highlight {
      color: #34D399;
      font-weight: 600;
    }
    .btn-app {
      display: block;
      width: 100%;
      padding: 16px 20px;
      background: linear-gradient(135deg, #10B981, #059669);
      color: #062312;
      font-weight: 700;
      font-size: 16px;
      text-decoration: none;
      border-radius: 999px;
      margin-bottom: 12px;
      box-shadow: 0 10px 20px rgba(16, 185, 129, 0.3);
      transition: all 0.2s ease;
    }
    .btn-app:hover {
      transform: translateY(-2px);
      box-shadow: 0 14px 28px rgba(16, 185, 129, 0.4);
    }
    .btn-playstore {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      width: 100%;
      padding: 16px 20px;
      background: #0B0F19;
      border: 1.5px solid #34D399;
      color: #FFFFFF;
      font-weight: 700;
      font-size: 16px;
      text-decoration: none;
      border-radius: 999px;
      margin-bottom: 16px;
      box-shadow: 0 8px 24px rgba(16, 185, 129, 0.25);
      transition: all 0.2s ease;
    }
    .btn-playstore:hover {
      transform: translateY(-2px);
      border-color: #10B981;
      box-shadow: 0 12px 30px rgba(52, 211, 153, 0.4);
      background: #111827;
    }
    .btn-playstore svg {
      width: 24px;
      height: 24px;
      flex-shrink: 0;
    }
    .code-box {
      background: rgba(15, 23, 19, 0.7);
      border: 1px dashed rgba(52, 211, 153, 0.3);
      border-radius: 14px;
      padding: 12px;
      cursor: pointer;
      font-size: 12px;
      color: #94A3B8;
    }
    .code-box strong {
      display: block;
      color: #F8FAFC;
      font-size: 15px;
      font-family: monospace;
      margin: 4px 0;
    }
    .copy-status {
      font-size: 11px;
      color: #34D399;
      font-weight: 600;
    }
    .footer {
      margin-top: 24px;
      font-size: 12px;
      color: #64748B;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="aura"></div>
  <div class="card">
    
    <!-- 1. App Brand Logo & Title -->
    <div class="brand-header">
      <img src="/logo.png" alt="Instaloop Logo" class="brand-logo-img" />
      <span class="brand-title">Instaloop</span>
    </div>

    <div><span class="pill">🌿 Secret Mindful Invite</span></div>

    <!-- 2. Inviter Avatar (Selected avatar if available, otherwise clean blank profile picture) -->
    <div class="avatar-wrapper">
      ${
        hasCustomAvatar
          ? `<img src="${avatarUrl}" alt="${displayName}" class="avatar-img">`
          : `<div class="avatar-blank">
              <svg viewBox="0 0 24 24" fill="none" stroke="#34D399" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                <circle cx="12" cy="7" r="4"></circle>
              </svg>
            </div>`
      }
    </div>

    <h1 class="title">${displayName}</h1>
    <p class="subtitle">
      has invited you to escape infinite scrolling and join <span class="highlight">Instaloop</span>.<br/>
      Connect to exchange calming micro-pauses and dual streaks.
    </p>

    <!-- Option A: Open directly in app if installed -->
    <a href="${appDeepLink}" class="btn-app" id="openAppBtn">
      ✨ Open in Instaloop App
    </a>

    <!-- Option B: Install from Google Play Store (Auto-pairs upon opening app) -->
    <a href="https://play.google.com/store/apps/details?id=com.instaloop.app&referrer=inviter%3D${encodeURIComponent(cleanHandle)}" class="btn-playstore" id="playStoreBtn" onclick="copyInviteCode()">
      <svg viewBox="0 0 24 24">
        <path fill="#4285F4" d="M3.6 1.4L13.8 11.6 3.6 21.8C3.2 21.4 3 20.8 3 20V3.2C3 2.4 3.2 1.8 3.6 1.4z"/>
        <path fill="#FBBC04" d="M17.3 8.1L13.8 11.6 3.6 1.4C4.1 1.1 4.7 1.1 5.3 1.4L17.3 8.1z"/>
        <path fill="#34A853" d="M17.3 15.1L5.3 21.8C4.7 22.1 4.1 22.1 3.6 21.8L13.8 11.6 17.3 15.1z"/>
        <path fill="#EA4335" d="M20.8 10.1L17.3 8.1 13.8 11.6 17.3 15.1 20.8 13.1C21.8 12.5 21.8 10.7 20.8 10.1z"/>
      </svg>
      <span>Install from Google Play</span>
    </a>

    <!-- Option C: Copy code -->
    <div class="code-box" id="codeBox" onclick="copyInviteCode()">
      <span>Secret Invite Handle:</span>
      <strong id="handleText">${cleanHandle}</strong>
      <span class="copy-status" id="copyStatus">Tap to copy code</span>
    </div>
  </div>

  <p class="footer">Instaloop • Anti-Scroll Finite Presence Sanctuary</p>

  <script>
    function copyInviteCode() {
      const text = "${cleanHandle}";
      try {
        navigator.clipboard.writeText(text).then(() => {
          document.getElementById('copyStatus').innerText = '✓ Copied to clipboard! When app opens you will connect automatically.';
        }).catch(() => {
          document.getElementById('copyStatus').innerText = 'Code: ' + text;
        });
      } catch(_) {}
    }

    // Try auto-copy on mobile page load so clipboard is primed when they install
    window.addEventListener('load', () => {
      try {
        navigator.clipboard.writeText("${cleanHandle}").then(() => {
          document.getElementById('copyStatus').innerText = '✓ Secret code primed on clipboard!';
        });
      } catch(_) {}
    });
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html');
    return res.send(html);
  } catch (error) {
    return res.status(500).send('Error loading invite page');
  }
};

// 9. Remove / Unfriend (Bilateral deletion from both users' friends lists)
export const removeFriend = async (req: Request, res: Response) => {
  try {
    const { userEmail, userHandle, friendId, friendHandle } = req.body;

    if ((!userEmail && !userHandle) || (!friendId && !friendHandle)) {
      return res.status(400).json({
        success: false,
        message: 'User identification and friend identification are required',
      });
    }

    const user = await findUserByEmailOrHandle(userEmail || userHandle);
    const friend = await findUserByEmailOrHandle(friendHandle || friendId);

    if (user && friend) {
      // 1. Delete friendship in Prisma database
      await prisma.friendship
        .deleteMany({
          where: {
            OR: [
              { requesterId: user.id, receiverId: friend.id },
              { requesterId: friend.id, receiverId: user.id },
            ],
          },
        })
        .catch(() => null);

      // 2. Delete from in-memory cache
      for (const [key, mem] of inMemoryFriendships.entries()) {
        const matches =
          (mem.requesterId === user.id && mem.receiverId === friend.id) ||
          (mem.requesterId === friend.id && mem.receiverId === user.id) ||
          (mem.requesterHandle?.toLowerCase() === user.handle.toLowerCase() &&
            mem.receiverHandle?.toLowerCase() === friend.handle.toLowerCase()) ||
          (mem.requesterHandle?.toLowerCase() === friend.handle.toLowerCase() &&
            mem.receiverHandle?.toLowerCase() === user.handle.toLowerCase());
        if (matches) {
          inMemoryFriendships.delete(key);
        }
      }

      // 3. Emit real-time Socket.IO notification to both users
      if (io) {
        io.to(user.id).emit('friend_removed', {
          friendId: friend.id,
          friendHandle: friend.handle,
        });
        io.to(friend.id).emit('friend_removed', {
          friendId: user.id,
          friendHandle: user.handle,
        });
        io.emit('friend_list_updated');
      }
    } else {
      // Fallback in-memory removal
      for (const [key, mem] of inMemoryFriendships.entries()) {
        const uH = (userHandle || userEmail || '').toLowerCase().replace('@', '');
        const fH = (friendHandle || friendId || '').toLowerCase().replace('@', '');
        const reqH = (mem.requesterHandle || '').toLowerCase().replace('@', '');
        const recH = (mem.receiverHandle || '').toLowerCase().replace('@', '');

        if ((reqH === uH && recH === fH) || (reqH === fH && recH === uH)) {
          inMemoryFriendships.delete(key);
        }
      }
      if (io) {
        io.emit('friend_list_updated');
      }
    }

    return res.json({
      success: true,
      message: 'Friend removed successfully from both accounts.',
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to remove friend' });
  }
};
