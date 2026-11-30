import path from 'path';
import { fileURLToPath } from 'url';
import {
  consumeRateLimit,
  processWhatsAppBookingNotification,
  type RateLimitBucket,
} from '../../server/whatsappBookingCore.ts';
import { loadFirebasePublicConfigFromFile } from '../../server/firebaseConfigFile.ts';

const MAX_BODY_BYTES = 32 * 1024;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const firebasePublicConfig = loadFirebasePublicConfigFromFile(path.resolve(currentDir, '..', '..'));
const apiRateBuckets = new Map<string, RateLimitBucket>();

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

function getClientIp(req: Request): string {
  const netlifyIp = req.headers.get('x-nf-client-connection-ip')?.trim();
  if (netlifyIp) return netlifyIp;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  return 'unknown';
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse(
      405,
      {
        sent: false,
        status: 'METHOD_NOT_ALLOWED',
        message: 'Method not allowed. Use POST.',
      },
      { Allow: 'POST' }
    );
  }

  const clientIp = getClientIp(req);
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

  const declaredLength = Number(req.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return jsonResponse(413, {
      sent: false,
      status: 'INVALID_PAYLOAD',
      message: 'Request body exceeds 32KB limit.',
    });
  }

  let rawText = '';
  try {
    rawText = await req.text();
  } catch {
    return jsonResponse(400, {
      sent: false,
      status: 'INVALID_PAYLOAD',
      message: 'Unable to read request body.',
    });
  }

  if (Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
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
    firebaseConfig: firebasePublicConfig,
  });

  return jsonResponse(result.statusCode, result.body, result.headers);
}
