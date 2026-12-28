import { Request, Response } from 'express';
import prisma from '../config/db';
import { io } from '../server';
import { sendPushNotification } from '../services/firebase.service';
import { addInboxMessage, inMemoryMessages, resolveUser } from './inbox.controller';

export interface FocusRoomParticipant {
  id: string;
  email: string;
  name: string;
  handle: string;
  avatarUrl: string;
  status: 'invited' | 'ready' | 'focusing' | 'left_early' | 'completed';
  joinedAtMs?: number;
  leftAtMs?: number;
  rewardCredited?: boolean;
}

export interface FocusRoomState {
  code: string;
  hostId: string;
  hostEmail: string;
  hostName: string;
  hostHandle: string;
  durationMinutes: number;
  unbreakableHardLock: boolean;
  status: 'waiting' | 'active' | 'completed';
  createdAtMs: number;
  startsAtMs: number;
  endsAtMs: number;
  participants: FocusRoomParticipant[];
}

export const focusRooms = new Map<string, FocusRoomState>();

function pruneExpiredRooms() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [code, room] of focusRooms.entries()) {
    const refTime = room.endsAtMs > 0 ? room.endsAtMs : room.createdAtMs;
    if (refTime < cutoff) {
      focusRooms.delete(code);
    }
  }
}

function generateRoomCode(): string {
  pruneExpiredRooms();
  for (let i = 0; i < 25; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!focusRooms.has(code)) return code;
  }
  return String(Date.now()).slice(-5);
}

function emitRoomUpdate(event: string, room: FocusRoomState, extra: Record<string, any> = {}) {
  const payload = {
    ...extra,
    room,
    serverNowMs: Date.now(),
  };
  io.to(`focus_room_${room.code}`).emit(event, payload);
  for (const p of room.participants) {
    if (p.status === 'left_early') continue;
    if (p.handle) {
      io.to(p.handle.toLowerCase()).emit(event, payload);
      io.to(p.handle.replace('@', '').toLowerCase()).emit(event, payload);
    }
    if (p.email) {
      io.to(p.email.toLowerCase()).emit(event, payload);
    }
  }
}

function matchParticipant(p: FocusRoomParticipant, email?: string, handle?: string, id?: string): boolean {
  const ce = (email || '').trim().toLowerCase();
  const ch = (handle || '').trim().toLowerCase();
  const chNoAt = ch.replace(/^@/, '');
  const pe = (p.email || '').toLowerCase();
  const ph = (p.handle || '').toLowerCase();
  const phNoAt = ph.replace(/^@/, '');
  if (id && p.id === id) return true;
  if (ce && pe === ce) return true;
  if (ch && (ph === ch || phNoAt === chNoAt)) return true;
  return false;
}

export const createFocusRoom = async (req: Request, res: Response) => {
  try {
    const {
      hostEmail,
      hostHandle,
      hostName,
      hostAvatar,
      durationMinutes = 25,
      targetHandles = [],
      unbreakableHardLock = false,
    } = req.body;

    const mins = [25, 45, 60].includes(Number(durationMinutes)) ? Number(durationMinutes) : 25;
    const hostUser = await resolveUser(hostHandle || hostEmail, hostEmail, hostHandle, hostName);
    const cleanHostHandle = hostUser.handle?.startsWith('@')
      ? hostUser.handle
      : `@${(hostUser.handle || 'friend').replace(/^@/, '')}`;

    const code = generateRoomCode();
    const now = Date.now();
    const participants: FocusRoomParticipant[] = [
      {
        id: hostUser.id || cleanHostHandle,
        email: (hostUser.email || hostEmail || '').toLowerCase(),
        name: hostUser.name || hostName || 'Host',
        handle: cleanHostHandle,
        avatarUrl: hostUser.avatarUrl || hostAvatar || '',
        status: 'ready',
        joinedAtMs: now,
      },
    ];

    const targets: string[] = Array.isArray(targetHandles) ? targetHandles.slice(0, 8) : [];
    const room: FocusRoomState = {
      code,
      hostId: hostUser.id || cleanHostHandle,
      hostEmail: (hostUser.email || hostEmail || '').toLowerCase(),
      hostName: hostUser.name || hostName || 'Mindful Friend',
      hostHandle: cleanHostHandle,
      durationMinutes: mins,
      unbreakableHardLock: Boolean(unbreakableHardLock),
      status: 'waiting',
      createdAtMs: now,
      startsAtMs: 0,
      endsAtMs: 0,
      participants,
    };

    // Invite selected friends cleanly without flooding Inbox
    for (const rawTarget of targets) {
      const targetStr = String(rawTarget || '').trim();
      if (!targetStr) continue;
      const targetUser = await resolveUser(targetStr);
      if (!targetUser) continue;

      const tHandle = targetUser.handle?.startsWith('@')
        ? targetUser.handle
        : `@${(targetUser.handle || targetStr).replace(/^@/, '')}`;

      if (!participants.some((p) => matchParticipant(p, targetUser.email, tHandle, targetUser.id))) {
        participants.push({
          id: targetUser.id || tHandle,
          email: (targetUser.email || '').toLowerCase(),
          name: targetUser.name || tHandle.replace('@', ''),
          handle: tHandle,
          avatarUrl: targetUser.avatarUrl || '',
          status: 'invited',
        });
      }

      // Replace previous active Co-Op Focus invite from same host in memory to keep Inbox clean
      for (let i = inMemoryMessages.length - 1; i >= 0; i--) {
        const m = inMemoryMessages[i];
        if (
          m.tag === 'Co-Op Focus' &&
          (m.senderHandle || '').toLowerCase() === cleanHostHandle.toLowerCase() &&
          (m.receiverId === targetUser.id ||
            (m.receiverHandle || '').toLowerCase() === tHandle.toLowerCase())
        ) {
          inMemoryMessages.splice(i, 1);
        }
      }

      const title = `⚡ ${mins}m Squad Focus (#${code})`;
      const note = `COOP_ROOM|${code}|${mins}|0|${cleanHostHandle}|${room.hostName} invited you to lock apps together for ${mins} minutes (Free to join).`;

      let savedMsg: any = null;
      if (hostUser.id && targetUser.id && !String(hostUser.id).startsWith('usr-') && !String(targetUser.id).startsWith('usr-')) {
        savedMsg = await prisma.pauseMessage
          .create({
            data: {
              senderId: hostUser.id,
              receiverId: targetUser.id,
              title,
              note,
              durationSeconds: mins * 60,
              tag: 'Co-Op Focus',
              isRead: false,
            },
          })
          .catch(() => null);
      }

      const msgPayload = {
        id: savedMsg?.id || `coop-${code}-${Date.now()}`,
        senderId: hostUser.id || cleanHostHandle,
        senderEmail: room.hostEmail,
        senderHandle: cleanHostHandle,
        receiverId: targetUser.id || tHandle,
        receiverEmail: (targetUser.email || '').toLowerCase(),
        receiverHandle: tHandle,
        senderName: room.hostName,
        senderRole: 'Co-Op Focus Host',
        avatarUrl: hostUser.avatarUrl || '',
        title,
        note,
        durationSeconds: mins * 60,
        tag: 'Co-Op Focus',
        isRead: false,
        timestamp: 'Just now',
        createdAt: new Date().toISOString(),
        expiresInDays: 1,
      };
      addInboxMessage(msgPayload);

      io.to(tHandle.toLowerCase()).emit('new_pause_received', msgPayload);
      io.to(tHandle.replace('@', '').toLowerCase()).emit('new_pause_received', msgPayload);
      if (targetUser.email) {
        io.to(targetUser.email.toLowerCase()).emit('new_pause_received', msgPayload);
      }
      if (targetUser.id) {
        io.to(targetUser.id).emit('new_pause_received', msgPayload);
      }

      void sendPushNotification({
        target: {
          userId: targetUser.id,
          email: targetUser.email,
          handle: tHandle,
        },
        title: `⚡ ${room.hostName} started a ${mins}m Focus Room`,
        body: `Tap to lock in together (#${code}) — Free instant join!`,
        data: {
          type: 'coop_focus_invite',
          roomCode: code,
          durationMinutes: String(mins),
          hostHandle: cleanHostHandle,
        },
      });
    }

    focusRooms.set(code, room);
    emitRoomUpdate('focus_room_created', room);

    return res.status(201).json({
      success: true,
      room,
      serverNowMs: Date.now(),
      inviteLink: `https://instaloop-backend.onrender.com/invite?from=${encodeURIComponent(cleanHostHandle)}&room=${code}`,
    });
  } catch (error) {
    console.error('createFocusRoom error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create Focus Room' });
  }
};

export const getFocusRoom = async (req: Request, res: Response) => {
  try {
    const code = String(req.params.code || '').trim();
    const room = focusRooms.get(code);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Focus Room not found or ended' });
    }
    if (room.status === 'active' && room.endsAtMs > 0 && Date.now() >= room.endsAtMs) {
      room.status = 'completed';
    }
    return res.json({ success: true, room, serverNowMs: Date.now() });
  } catch (_) {
    return res.status(500).json({ success: false, message: 'Failed to fetch room' });
  }
};

export const joinFocusRoom = async (req: Request, res: Response) => {
  try {
    const { roomCode, email, handle, name, avatarUrl } = req.body;
    const code = String(roomCode || '').trim();
    const room = focusRooms.get(code);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Focus Room expired or not found' });
    }

    const now = Date.now();
    if (room.status === 'active' && room.endsAtMs > 0 && now >= room.endsAtMs) {
      room.status = 'completed';
      return res.status(410).json({ success: false, message: 'This Focus Room has already completed', room });
    }

    const user = await resolveUser(handle || email, email, handle, name);
    const cleanHandle = user.handle?.startsWith('@')
      ? user.handle
      : `@${(user.handle || 'friend').replace(/^@/, '')}`;

    let participant = room.participants.find((p) =>
      matchParticipant(p, user.email || email, cleanHandle, user.id)
    );
    const nextStatus = room.status === 'active' ? 'focusing' : 'ready';

    if (participant) {
      participant.status = nextStatus;
      participant.joinedAtMs = participant.joinedAtMs || now;
      if (user.name) participant.name = user.name;
      if (user.avatarUrl) participant.avatarUrl = user.avatarUrl;
    } else {
      participant = {
        id: user.id || cleanHandle,
        email: (user.email || email || '').toLowerCase(),
        name: user.name || name || cleanHandle.replace('@', ''),
        handle: cleanHandle,
        avatarUrl: user.avatarUrl || avatarUrl || '',
        status: nextStatus,
        joinedAtMs: now,
      };
      room.participants.push(participant);
    }

    emitRoomUpdate('focus_room_updated', room, {
      eventMessage: `${participant.name} joined the Focus Squad!`,
    });

    return res.json({ success: true, room, serverNowMs: Date.now() });
  } catch (error) {
    console.error('joinFocusRoom error:', error);
    return res.status(500).json({ success: false, message: 'Failed to join Focus Room' });
  }
};

export const startFocusRoom = async (req: Request, res: Response) => {
  try {
    const { roomCode, unbreakableHardLock } = req.body;
    const code = String(roomCode || '').trim();
    const room = focusRooms.get(code);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Focus Room not found' });
    }

    if (typeof unbreakableHardLock === 'boolean') {
      room.unbreakableHardLock = unbreakableHardLock;
    }

    const now = Date.now();
    if (room.status === 'waiting') {
      room.status = 'active';
      room.startsAtMs = now;
      room.endsAtMs = now + room.durationMinutes * 60 * 1000;
      for (const p of room.participants) {
        if (p.status === 'ready') p.status = 'focusing';
      }
    }

    // Update pending inbox invites with exact endsAtMs so late joiners sync precisely
    for (const m of inMemoryMessages) {
      if (m.tag === 'Co-Op Focus' && typeof m.note === 'string' && m.note.startsWith(`COOP_ROOM|${code}|`)) {
        const parts = m.note.split('|');
        if (parts.length >= 6) {
          parts[3] = String(room.endsAtMs);
          m.note = parts.join('|');
        }
      }
    }

    emitRoomUpdate('focus_room_started', room, {
      eventMessage: `Focus Squad locked in for ${room.durationMinutes} minutes!`,
    });

    return res.json({ success: true, room, serverNowMs: Date.now() });
  } catch (error) {
    console.error('startFocusRoom error:', error);
    return res.status(500).json({ success: false, message: 'Failed to start Focus Room' });
  }
};

export const leaveFocusRoom = async (req: Request, res: Response) => {
  try {
    const { roomCode, email, handle, name } = req.body;
    const code = String(roomCode || '').trim();
    const room = focusRooms.get(code);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Focus Room not found' });
    }

    const participant = room.participants.find((p) => matchParticipant(p, email, handle));
    const displayName = participant?.name || name || 'A friend';
    if (participant && participant.status !== 'completed') {
      participant.status = 'left_early';
      participant.leftAtMs = Date.now();
    }

    emitRoomUpdate('focus_room_updated', room, {
      eventMessage: `${displayName} stepped out — finish strong to claim your sprint!`,
    });

    return res.json({ success: true, room, serverNowMs: Date.now() });
  } catch (_) {
    return res.status(500).json({ success: false, message: 'Failed to leave Focus Room' });
  }
};

export const completeFocusRoom = async (req: Request, res: Response) => {
  try {
    const { roomCode, email, handle, durationMinutes } = req.body;
    const code = String(roomCode || '').trim();
    const room = focusRooms.get(code);
    const creditMins = room?.durationMinutes || Number(durationMinutes) || 25;

    let alreadyCredited = false;
    if (room) {
      const p = room.participants.find((part) => matchParticipant(part, email, handle));
      if (p) {
        alreadyCredited = Boolean(p.rewardCredited);
        p.status = 'completed';
        p.rewardCredited = true;
      }
      const anyStillFocusing = room.participants.some((part) => part.status === 'focusing');
      if (!anyStillFocusing && room.endsAtMs <= Date.now()) {
        room.status = 'completed';
      }
      emitRoomUpdate('focus_room_updated', room, {
        eventMessage: `🎉 ${p?.name || 'Squad member'} finished the ${creditMins}m Focus Sprint!`,
      });
    }

    // Single Neon DB write only at sprint completion (safe for free compute limits)
    if (!alreadyCredited && (email || handle)) {
      const user = await resolveUser(handle || email, email, handle);
      if (user?.id) {
        await prisma.user
          .update({
            where: { id: user.id },
            data: {
              reclaimedToday: (user.reclaimedToday || 0) + creditMins * 60,
              loopsBrokenToday: (user.loopsBrokenToday || 0) + 1,
              completedPausesToday: (user.completedPausesToday || 0) + 1,
              bonsaiVitality: Math.min(100, (user.bonsaiVitality || 50) + 8),
            },
          })
          .catch(() => null);
      }
    }

    return res.json({ success: true, credited: !alreadyCredited, room, serverNowMs: Date.now() });
  } catch (error) {
    console.error('completeFocusRoom error:', error);
    return res.status(500).json({ success: false, message: 'Failed to complete Focus Room' });
  }
};
