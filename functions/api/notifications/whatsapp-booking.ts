import firebaseConfigJson from '../../../firebase-applet-config.json';
import {
  consumeRateLimit,
  processWhatsAppBookingNotification,
  type FirebasePublicConfig,
  type RateLimitBucket,
} from '../../../server/whatsappBookingCore.ts';
import type { CloudflareEnv, PagesFunction } from '../../types.ts';

const MAX_BODY_BYTES = 32 * 1024;
const textEncoder = new TextEncoder();

// Best-effort per-isolate rate limiter (resets across cold starts and edge POP isolates)
const apiRateBuckets = new Map<string, RateLimitBucket>();

const baseFirebaseConfig: FirebasePublicConfig = {
  projectId: firebaseConfigJson.projectId,
  firestoreDatabaseId: firebaseConfigJson.firestoreDatabaseId,
};

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...extraHeaders,
    },
  });
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  return 'unknown';
}

export const onRequestPost: PagesFunction<CloudflareEnv> = async (context) => {
  const { request, env } = context;
  const clientIp = getClientIp(request);

  const apiLimit = consumeRateLimit(apiRateBuckets, clientIp, {
    windowMs: 60 * 1000,
    maxRequests: 60,
  });

  if (!apiLimit.allowed) {
    return jsonResponse(
      429,
      { ok: false, error: 'Too many requests. Please try again shortly.' },
      { 'Retry-After': String(apiLimit.retryAfterSec ?? 60) }
    );
  }

  const declaredLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return jsonResponse(413, {
      sent: false,
      status: 'INVALID_PAYLOAD',
      message: 'Request body exceeds 32KB limit.',
    });
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse(400, {
      sent: false,
      status: 'INVALID_PAYLOAD',
      message: 'Unable to read request body.',
    });
  }

  if (textEncoder.encode(rawText).byteLength > MAX_BODY_BYTES) {
    return jsonResponse(413, {
      sent: false,
      status: 'INVALID_PAYLOAD',
      message: 'Request body exceeds 32KB limit.',
    });
  }

  let parsedBody: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, {
        sent: false,
        status: 'INVALID_PAYLOAD',
        message: 'Malformed JSON body.',
      });
    }
  }

  const result = await processWhatsAppBookingNotification({
    rawBody: parsedBody,
    clientIp,
    firebaseConfig: baseFirebaseConfig,
    env: {
      WHATSAPP_ACCESS_TOKEN: env.WHATSAPP_ACCESS_TOKEN,
      WHATSAPP_PHONE_NUMBER_ID: env.WHATSAPP_PHONE_NUMBER_ID,
      WHATSAPP_RECIPIENT_NUMBER: env.WHATSAPP_RECIPIENT_NUMBER,
      WHATSAPP_API_VERSION: env.WHATSAPP_API_VERSION,
      FIREBASE_PROJECT_ID: env.FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: env.FIREBASE_DATABASE_ID,
    },
  });

  return jsonResponse(result.statusCode, result.body, result.headers);
};

export const onRequest: PagesFunction<CloudflareEnv> = () => {
  return jsonResponse(
    405,
    {
      sent: false,
      status: 'METHOD_NOT_ALLOWED',
      message: 'Method not allowed. Use POST.',
    },
    { Allow: 'POST' }
  );
};
