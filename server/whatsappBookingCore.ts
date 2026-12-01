export interface FirebasePublicConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

export interface WhatsAppServerEnv {
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_RECIPIENT_NUMBER?: string;
  WHATSAPP_API_VERSION?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_DATABASE_ID?: string;
}

export interface WhatsAppBookingPayload {
  bookingReference?: unknown;
  trackingToken?: unknown;
  customerName?: unknown;
  phone?: unknown;
  email?: unknown;
  serviceType?: unknown;
  origin?: unknown;
  destination?: unknown;
  pickupDate?: unknown;
  pickupTime?: unknown;
  tripType?: unknown;
  passengerCount?: unknown;
  vehicleName?: unknown;
  notes?: unknown;
  priceDisplay?: unknown;
}

export interface ValidatedBookingNotification {
  bookingReference: string;
  trackingToken: string;
  customerName: string;
  phone: string;
  email: string;
  serviceType: string;
  origin: string;
  destination: string;
  pickupDate: string;
  pickupTime: string;
  tripType: string;
  passengerCount: number;
  vehicleName: string;
  notes: string;
  priceDisplay: string;
}

export interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec?: number;
}

export interface ProcessNotificationResult {
  statusCode: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

const REFERENCE_DEDUP_WINDOW_MS = 15 * 60 * 1000;
const BOOKING_REF_REGEX = /^PEG-(?:TRIP-)?\d{4}-[A-Z0-9]{4,16}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const textEncoder = new TextEncoder();
const dispatchedReferences = new Map<string, number>();
const whatsappRateLimitBuckets = new Map<string, RateLimitBucket>();

function resolveEnv(explicitEnv?: WhatsAppServerEnv): WhatsAppServerEnv {
  if (explicitEnv) return explicitEnv;
  if (typeof process !== 'undefined' && process.env) {
    return process.env as WhatsAppServerEnv;
  }
  return {};
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function consumeRateLimit(
  buckets: Map<string, RateLimitBucket>,
  clientKey: string,
  options: {
    windowMs: number;
    maxRequests: number;
    maxBuckets?: number;
  }
): RateLimitCheckResult {
  const now = Date.now();
  const maxBuckets = options.maxBuckets ?? 5000;

  if (buckets.size > maxBuckets) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
    if (buckets.size > maxBuckets) {
      buckets.clear();
    }
  }

  const current = buckets.get(clientKey);
  if (!current || current.resetAt <= now) {
    buckets.set(clientKey, { count: 1, resetAt: now + options.windowMs });
    return { allowed: true };
  }

  if (current.count >= options.maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  current.count += 1;
  return { allowed: true };
}

function isRecentlyDispatched(ref: string): boolean {
  const now = Date.now();
  if (dispatchedReferences.size > 2000) {
    for (const [key, expiresAt] of dispatchedReferences.entries()) {
      if (expiresAt <= now) dispatchedReferences.delete(key);
    }
  }
  const existing = dispatchedReferences.get(ref);
  return typeof existing === 'number' && existing > now;
}

function markReferenceDispatched(ref: string): void {
  dispatchedReferences.set(ref, Date.now() + REFERENCE_DEDUP_WINDOW_MS);
}

function stripControlChars(input: string): string {
  return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function sanitizeField(val: unknown, fallback = 'N/A', maxLength = 200): string {
  if (typeof val !== 'string') {
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    return fallback;
  }
  const cleaned = stripControlChars(val).replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function cleanRecipientDigits(input?: string): string {
  const digits = (input || '').replace(/\D/g, '');
  if (!digits) return '201109790984';
  if (digits.startsWith('01') && digits.length === 11) {
    return '2' + digits;
  }
  return digits;
}

export function validateWhatsAppPayload(
  raw: unknown
): { ok: true; data: ValidatedBookingNotification } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Invalid JSON object payload.' };
  }

  const payload = raw as WhatsAppBookingPayload;
  const bookingReference = sanitizeField(payload.bookingReference, '', 40).toUpperCase();
  const trackingToken = sanitizeField(payload.trackingToken, '', 80).toLowerCase();
  const customerName = sanitizeField(payload.customerName, '', 100);
  const phone = sanitizeField(payload.phone, '', 50);
  const email = sanitizeField(payload.email, '', 100).toLowerCase();

  if (!bookingReference || !customerName) {
    return { ok: false, message: 'bookingReference and customerName are required.' };
  }
  if (!BOOKING_REF_REGEX.test(bookingReference)) {
    return { ok: false, message: 'Invalid bookingReference format.' };
  }
  if (!/^[a-f0-9]{64}$/.test(trackingToken)) {
    return { ok: false, message: 'Valid trackingToken is required.' };
  }
  if (customerName.length < 2) {
    return { ok: false, message: 'customerName must be at least 2 characters.' };
  }
  if (!phone || phone.replace(/\D/g, '').length < 5) {
    return { ok: false, message: 'Valid phone number is required.' };
  }
  if (!email || !EMAIL_REGEX.test(email)) {
    return { ok: false, message: 'Valid email address is required.' };
  }

  const rawPassengers = Number(payload.passengerCount);
  const passengerCount =
    Number.isFinite(rawPassengers) && rawPassengers >= 1 && rawPassengers <= 12
      ? Math.round(rawPassengers)
      : 1;

  return {
    ok: true,
    data: {
      bookingReference,
      trackingToken,
      customerName,
      phone,
      email,
      serviceType: sanitizeField(payload.serviceType, 'private_transfer', 120),
      origin: sanitizeField(payload.origin, 'N/A', 200),
      destination: sanitizeField(payload.destination, 'N/A', 200),
      pickupDate: sanitizeField(payload.pickupDate, 'N/A', 30),
      pickupTime: sanitizeField(payload.pickupTime, 'N/A', 20),
      tripType: sanitizeField(payload.tripType, 'one_way', 30),
      passengerCount,
      vehicleName: sanitizeField(payload.vehicleName, 'N/A', 80),
      notes: sanitizeField(payload.notes, 'None', 1000),
      priceDisplay: sanitizeField(payload.priceDisplay, '', 60),
    },
  };
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = textEncoder.encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function timingSafeHexEquals(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) {
    return false;
  }
  const normA = a.toLowerCase();
  const normB = b.toLowerCase();
  let diff = normA.length ^ normB.length;
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

export function normalizeVerificationPhone(phone: string): string {
  return (phone || '').replace(/\D/g, '');
}

/**
 * Verifies against Firestore's capability-addressed /publicTracking/{trackingToken} record
 * via unauthenticated Firestore REST API — requiring NO Service Account, NO billing,
 * and NO public read on /bookings or /bookingStatus.
 */
export async function verifyBookingWithFirestore(
  data: ValidatedBookingNotification,
  firebaseConfig: FirebasePublicConfig
): Promise<{ verified: true } | { verified: false; reason: string; unavailable?: boolean }> {
  const projectId = firebaseConfig.projectId;
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  if (!projectId) {
    return { verified: false, reason: 'Firebase project configuration not found.', unavailable: true };
  }

  if (!/^[a-f0-9]{64}$/.test(data.trackingToken)) {
    return { verified: false, reason: 'Valid trackingToken is required.' };
  }

  const baseDocsUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/publicTracking`;

  try {
    const res = await fetchWithTimeout(
      `${baseDocsUrl}/${encodeURIComponent(data.trackingToken)}`,
      { method: 'GET' },
      5000
    );

    if (res.status === 404) {
      return { verified: false, reason: 'Booking verification record not found.' };
    }
    if (!res.ok) {
      return { verified: false, reason: `Verification lookup failed (HTTP ${res.status}).`, unavailable: true };
    }

    const doc = (await res.json()) as {
      fields?: Record<string, { stringValue?: string }>;
    };
    const fields = doc?.fields;
    if (!fields) {
      return { verified: false, reason: 'Invalid booking tracking document.' };
    }

    const storedKind = fields.kind?.stringValue || '';
    const storedRef = fields.reference?.stringValue || '';
    const storedStatus = fields.status?.stringValue || '';
    const storedPickupDate = sanitizeField(fields.pickupDate?.stringValue, '', 30);
    const storedOrigin = sanitizeField(fields.origin?.stringValue, '', 200);
    const storedDestination = sanitizeField(fields.destination?.stringValue, '', 200);
    const createdAtIso = fields.createdAt?.stringValue || '';

    if (storedKind !== 'booking' || storedRef !== data.bookingReference) {
      return { verified: false, reason: 'Booking reference mismatch.' };
    }

    if (
      (storedPickupDate && storedPickupDate !== data.pickupDate) ||
      (storedOrigin && storedOrigin !== data.origin) ||
      (storedDestination && storedDestination !== data.destination)
    ) {
      return { verified: false, reason: 'Booking details mismatch.' };
    }

    if (storedStatus !== 'Pending') {
      return { verified: false, reason: 'Notifications are only sent for newly created Pending bookings.' };
    }

    if (createdAtIso) {
      const createdMs = Date.parse(createdAtIso);
      if (Number.isFinite(createdMs) && Date.now() - createdMs > REFERENCE_DEDUP_WINDOW_MS) {
        return { verified: false, reason: 'Booking notification window has expired.' };
      }
    }

    return { verified: true };
  } catch {
    return { verified: false, reason: 'Firestore verification temporarily unavailable.', unavailable: true };
  }
}

export function formatNewBookingWhatsAppMessage(payload: ValidatedBookingNotification): string {
  const lines = [
    'New Booking Received',
    '',
    `- Booking Reference: ${payload.bookingReference}`,
    `- Customer Name: ${payload.customerName}`,
    `- Phone: ${payload.phone}`,
    `- Email: ${payload.email}`,
    `- Service Type: ${payload.serviceType}`,
    `- Pickup: ${payload.origin}`,
    `- Destination: ${payload.destination}`,
    `- Date: ${payload.pickupDate}`,
    `- Time: ${payload.pickupTime}`,
    `- Trip Type: ${payload.tripType}`,
    `- Passengers: ${payload.passengerCount}`,
    `- Vehicle: ${payload.vehicleName}`,
    `- Notes: ${payload.notes}`,
  ];

  if (payload.priceDisplay) {
    lines.push(`- Price: ${payload.priceDisplay}`);
  }

  return lines.join('\n');
}

export async function processWhatsAppBookingNotification(params: {
  rawBody: unknown;
  clientIp?: string;
  firebaseConfig: FirebasePublicConfig;
  env?: WhatsAppServerEnv;
}): Promise<ProcessNotificationResult> {
  const env = resolveEnv(params.env);

  const rateLimit = consumeRateLimit(whatsappRateLimitBuckets, params.clientIp || 'unknown', {
    windowMs: 10 * 60 * 1000,
    maxRequests: 5,
  });

  if (!rateLimit.allowed) {
    return {
      statusCode: 429,
      headers: {
        'Retry-After': String(rateLimit.retryAfterSec ?? 60),
      },
      body: {
        sent: false,
        status: 'RATE_LIMITED',
        message: 'Too many notification requests. Please try again later.',
      },
    };
  }

  const validation = validateWhatsAppPayload(params.rawBody);
  if (!validation.ok) {
    return {
      statusCode: 400,
      body: {
        sent: false,
        status: 'INVALID_PAYLOAD',
        message: validation.message,
      },
    };
  }

  const payload = validation.data;

  if (isRecentlyDispatched(payload.bookingReference)) {
    return {
      statusCode: 200,
      body: {
        sent: false,
        status: 'ALREADY_PROCESSED',
        message: 'Notification for this booking reference was already processed.',
      },
    };
  }

  const effectiveFirebaseConfig: FirebasePublicConfig = {
    projectId: env.FIREBASE_PROJECT_ID?.trim() || params.firebaseConfig.projectId,
    firestoreDatabaseId: env.FIREBASE_DATABASE_ID?.trim() || params.firebaseConfig.firestoreDatabaseId,
  };

  const verification = await verifyBookingWithFirestore(payload, effectiveFirebaseConfig);
  if (!verification.verified) {
    return {
      statusCode: verification.unavailable ? 503 : 403,
      body: {
        sent: false,
        status: 'BOOKING_NOT_VERIFIED',
        message: verification.reason,
      },
    };
  }

  const accessToken = env.WHATSAPP_ACCESS_TOKEN?.trim() || '';
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim() || '';
  const apiVersion = env.WHATSAPP_API_VERSION?.trim() || 'v21.0';
  const recipient = cleanRecipientDigits(env.WHATSAPP_RECIPIENT_NUMBER || '201109790984');
  const messageBody = formatNewBookingWhatsAppMessage(payload);

  const missing: string[] = [];
  if (!accessToken) missing.push('WHATSAPP_ACCESS_TOKEN');
  if (!phoneNumberId) missing.push('WHATSAPP_PHONE_NUMBER_ID');

  if (missing.length > 0) {
    console.info(
      `[WhatsApp Server Hook] Verified Booking ${payload.bookingReference} logged for ${recipient}. Missing env vars for automated Cloud API delivery: ${missing.join(', ')}`
    );
    return {
      statusCode: 200,
      body: {
        sent: false,
        status: 'NEEDS_CREDENTIALS',
        missing,
        recipient,
      },
    };
  }

  try {
    const endpoint = `https://graph.facebook.com/${encodeURIComponent(apiVersion)}/${encodeURIComponent(phoneNumberId)}/messages`;
    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipient,
          type: 'text',
          text: {
            preview_url: false,
            body: messageBody,
          },
        }),
      },
      8000
    );

    const data = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!response.ok) {
      console.error('[WhatsApp Cloud API Error]', response.status, data?.error?.message || 'Unknown error');
      return {
        statusCode: 200,
        body: {
          sent: false,
          status: 'DELIVERY_FAILED',
          error: data?.error?.message || `HTTP ${response.status}`,
          recipient,
        },
      };
    }

    markReferenceDispatched(payload.bookingReference);

    return {
      statusCode: 200,
      body: {
        sent: true,
        status: 'SENT',
        messageId: data?.messages?.[0]?.id || null,
        recipient,
      },
    };
  } catch (error) {
    console.error('[WhatsApp Cloud API Network Error]', error);
    return {
      statusCode: 200,
      body: {
        sent: false,
        status: 'DELIVERY_FAILED',
        error: 'Network error communicating with WhatsApp Cloud API',
        recipient,
      },
    };
  }
}
