import fs from 'fs';
import path from 'path';
import { getApps, initializeApp, cert, ServiceAccount } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import prisma from '../config/db';

const inMemoryFcmTokens = new Map<string, string>();
let firebaseInitialized = false;
let initAttempted = false;

function initFirebaseAdmin(): boolean {
  if (firebaseInitialized) return true;
  if (initAttempted) return firebaseInitialized;
  initAttempted = true;

  try {
    if (getApps().length > 0) {
      firebaseInitialized = true;
      return true;
    }

    let credentialConfig: ServiceAccount | null = null;

    // 1. Environment variable with full JSON (recommended for Render/cloud)
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    if (rawJson) {
      try {
        const parsed = rawJson.startsWith('{')
          ? JSON.parse(rawJson)
          : JSON.parse(Buffer.from(rawJson, 'base64').toString('utf8'));
        credentialConfig = parsed;
      } catch (e: any) {
        console.warn('⚠️ [FCM] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', e?.message);
      }
    }

    // 2. Individual env vars fallback
    if (
      !credentialConfig &&
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      credentialConfig = {
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      };
    }

    // 3. Local service account JSON file fallback (for local development)
    if (!credentialConfig) {
      const candidatePaths = [
        path.resolve(__dirname, '../../firebase-service-account.json'),
        path.resolve(process.cwd(), 'firebase-service-account.json'),
      ];
      for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
          credentialConfig = JSON.parse(fs.readFileSync(p, 'utf8'));
          break;
        }
      }
    }

    if (!credentialConfig) {
      console.log('ℹ️ [FCM] No Firebase service account configured yet. Push notifications inactive until configured.');
      return false;
    }

    initializeApp({
      credential: cert(credentialConfig),
    });
    firebaseInitialized = true;
    console.log('🔥 [FCM] Firebase Admin SDK initialized successfully!');
    return true;
  } catch (err: any) {
    console.warn('⚠️ [FCM] Initialization warning:', err?.message);
    return false;
  }
}

export function isFcmEnabled(): boolean {
  return initFirebaseAdmin();
}

function getCandidateKeys(params: { userId?: string; email?: string; handle?: string }): string[] {
  const keys = new Set<string>();
  const { userId, email, handle } = params;

  if (userId && userId.trim() && userId !== 'usr-mindful' && userId !== 'all') {
    keys.add(userId.trim());
    keys.add(userId.trim().toLowerCase());
  }
  if (email && email.trim()) {
    const cleanEmail = email.trim().toLowerCase();
    keys.add(cleanEmail);
    const prefix = cleanEmail.split('@')[0];
    if (prefix) {
      keys.add(prefix);
      keys.add(`@${prefix}`);
    }
  }
  if (handle && handle.trim()) {
    const cleanHandle = handle.trim().toLowerCase();
    const noAt = cleanHandle.startsWith('@') ? cleanHandle.substring(1) : cleanHandle;
    keys.add(cleanHandle);
    keys.add(noAt);
    keys.add(`@${noAt}`);
  }
  return Array.from(keys);
}

export async function saveUserFcmToken(params: {
  userId?: string;
  email?: string;
  handle?: string;
  fcmToken: string;
}): Promise<boolean> {
  const token = params.fcmToken?.trim();
  if (!token) return false;

  const keys = getCandidateKeys(params);
  for (const k of keys) {
    inMemoryFcmTokens.set(k, token);
  }

  const cleanEmail = params.email?.trim().toLowerCase();
  const cleanHandle = params.handle?.trim().toLowerCase();
  const handleWithAt = cleanHandle ? (cleanHandle.startsWith('@') ? cleanHandle : `@${cleanHandle}`) : undefined;
  const handleWithoutAt = cleanHandle ? (cleanHandle.startsWith('@') ? cleanHandle.substring(1) : cleanHandle) : undefined;

  const orClauses: any[] = [];
  if (params.userId && params.userId.trim() && params.userId !== 'usr-mindful') {
    orClauses.push({ id: params.userId.trim() });
  }
  if (cleanEmail) orClauses.push({ email: cleanEmail });
  if (handleWithAt) orClauses.push({ handle: handleWithAt });
  if (handleWithoutAt) orClauses.push({ handle: handleWithoutAt });

  if (orClauses.length > 0) {
    await prisma.user
      .updateMany({
        where: { OR: orClauses },
        data: { fcmToken: token },
      })
      .catch((err) => {
        console.warn('⚠️ [FCM] Prisma save fcmToken note:', err?.message);
      });
  }

  return true;
}

export async function clearUserFcmToken(params: {
  userId?: string;
  email?: string;
  handle?: string;
  fcmToken?: string;
}): Promise<void> {
  for (const k of getCandidateKeys(params)) {
    inMemoryFcmTokens.delete(k);
  }
  if (params.fcmToken) {
    for (const [k, v] of inMemoryFcmTokens.entries()) {
      if (v === params.fcmToken) inMemoryFcmTokens.delete(k);
    }
    await prisma.user
      .updateMany({
        where: { fcmToken: params.fcmToken },
        data: { fcmToken: null },
      })
      .catch(() => {});
  }
}

export async function resolveFcmToken(params: {
  userId?: string;
  email?: string;
  handle?: string;
}): Promise<string | null> {
  const keys = getCandidateKeys(params);
  for (const k of keys) {
    const mem = inMemoryFcmTokens.get(k);
    if (mem) return mem;
  }

  const cleanEmail = params.email?.trim().toLowerCase();
  const cleanHandle = params.handle?.trim().toLowerCase();
  const handleWithAt = cleanHandle ? (cleanHandle.startsWith('@') ? cleanHandle : `@${cleanHandle}`) : undefined;
  const handleWithoutAt = cleanHandle ? (cleanHandle.startsWith('@') ? cleanHandle.substring(1) : cleanHandle) : undefined;

  const orClauses: any[] = [];
  if (params.userId && params.userId.trim() && params.userId !== 'usr-mindful' && params.userId !== 'all') {
    orClauses.push({ id: params.userId.trim() });
  }
  if (cleanEmail) orClauses.push({ email: cleanEmail });
  if (handleWithAt) orClauses.push({ handle: handleWithAt });
  if (handleWithoutAt) orClauses.push({ handle: handleWithoutAt });

  if (orClauses.length === 0) return null;

  const user = await prisma.user
    .findFirst({
      where: {
        OR: orClauses,
        fcmToken: { not: null },
      },
      select: { id: true, email: true, handle: true, fcmToken: true },
    })
    .catch(() => null);

  if (user?.fcmToken) {
    for (const k of getCandidateKeys({ userId: user.id, email: user.email, handle: user.handle })) {
      inMemoryFcmTokens.set(k, user.fcmToken);
    }
    return user.fcmToken;
  }

  return null;
}

export async function sendPushNotification(params: {
  target: { userId?: string; email?: string; handle?: string };
  title: string;
  body: string;
  data?: Record<string, string>;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!initFirebaseAdmin()) {
    return { sent: false, reason: 'fcm_not_configured' };
  }

  const token = await resolveFcmToken(params.target);
  if (!token) {
    return { sent: false, reason: 'no_fcm_token' };
  }

  const stringData: Record<string, string> = {};
  if (params.data) {
    for (const [k, v] of Object.entries(params.data)) {
      if (v !== undefined && v !== null) {
        stringData[k] = String(v);
      }
    }
  }

  try {
    await getMessaging().send({
      token,
      notification: {
        title: params.title,
        body: params.body,
      },
      data: {
        ...stringData,
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'instaloop_inbox_messages_v1',
          sound: 'default',
          priority: 'high',
          defaultVibrateTimings: true,
          visibility: 'public',
          clickAction: 'FLUTTER_NOTIFICATION_CLICK',
        },
      },
    });
    return { sent: true };
  } catch (err: any) {
    const code = err?.code || err?.errorInfo?.code || '';
    console.warn(`⚠️ [FCM] Send error (${code}):`, err?.message);
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      await clearUserFcmToken({ ...params.target, fcmToken: token });
    }
    return { sent: false, reason: code || err?.message };
  }
}
