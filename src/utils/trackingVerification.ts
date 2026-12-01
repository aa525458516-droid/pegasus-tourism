/**
 * Cryptographically random 256-bit tracking token helpers.
 * Used as the capability document ID for /publicTracking/{trackingToken}
 * and stored inside the private master booking/custom trip record so
 * Firestore Rules can verify ownership binding atomically on create.
 */

const TRACKING_TOKEN_REGEX = /^[a-f0-9]{64}$/;

export function generateTrackingToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function normalizeTrackingToken(token: string): string {
  return (token || '').trim().toLowerCase();
}

export function isValidTrackingToken(token: string): boolean {
  return TRACKING_TOKEN_REGEX.test(normalizeTrackingToken(token));
}

export function normalizeVerificationPhone(phone: string): string {
  return (phone || '').replace(/\D/g, '');
}
