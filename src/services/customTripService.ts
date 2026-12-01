import {
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  writeBatch,
  query,
  orderBy
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  CustomTripRequest,
  CustomTripPublicStatus,
  CustomTripStatus,
  CustomTripAdminPricing,
  CustomTripApprovalSubmission,
} from '../types';
import { maskName } from './bookingService';
import {
  generateTrackingToken,
  isValidTrackingToken,
  normalizeTrackingToken,
} from '../utils/trackingVerification';

const COLLECTION_NAME = 'customTripRequests';
const PUBLIC_STATUS_COLLECTION = 'customTripStatus';
const ADMIN_PRICING_COLLECTION = 'customTripAdminPricing';
const PUBLIC_TRACKING_COLLECTION = 'publicTracking';
const APPROVALS_COLLECTION = 'customTripApprovals';

/**
 * Generates an unguessable cryptographically secure custom trip reference.
 * 8 alphanumeric chars from safe base32 alphabet (no 0, O, 1, I, L).
 */
export function generateTripReference(): string {
  const year = new Date().getFullYear();
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const array = new Uint8Array(8);
  crypto.getRandomValues(array);
  let randomPart = '';
  for (let i = 0; i < array.length; i++) {
    randomPart += alphabet[array[i] % alphabet.length];
  }
  return `PEG-TRIP-${year}-${randomPart}`;
}

function buildPublicTrackingTripDoc(source: {
  referenceNumber: string;
  startDate: string;
  endDate?: string;
  passengerCount: number;
  pickup: string;
  accommodation: string;
  destination?: string;
  experiences: CustomTripRequest['experiences'];
  pricing: CustomTripRequest['pricing'];
  status: CustomTripStatus;
  customerMessage?: string;
  createdAt: string;
  updatedAt: string;
}): Record<string, unknown> {
  // Strictly non-PII tracking card: NO names, NO emails, NO phones, NO hashes, NO trackingToken field, NO internalCost/margin
  const docData: Record<string, unknown> = {
    kind: 'custom_trip',
    reference: source.referenceNumber,
    referenceNumber: source.referenceNumber,
    startDate: source.startDate,
    endDate: source.endDate || source.startDate,
    passengerCount: source.passengerCount,
    pickup: source.pickup,
    accommodation: source.accommodation,
    destination: source.destination || '',
    experiences: source.experiences || [],
    pricing: {
      currency: source.pricing?.currency || 'EUR',
      ...(typeof source.pricing?.finalPrice === 'number' && Number.isFinite(source.pricing.finalPrice)
        ? { finalPrice: source.pricing.finalPrice }
        : {}),
    },
    status: source.status,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };

  if (source.customerMessage !== undefined && source.customerMessage !== '') {
    docData.customerMessage = source.customerMessage;
  }

  return docData;
}

export async function createCustomTripRequest(
  tripData: Omit<CustomTripRequest, 'id' | 'status' | 'referenceNumber' | 'createdAt' | 'updatedAt' | 'pricing' | 'trackingToken'>
): Promise<CustomTripRequest> {
  const referenceNumber = generateTripReference();
  const trackingToken = generateTrackingToken();
  const docRef = doc(db, COLLECTION_NAME, referenceNumber);
  const statusDocRef = doc(db, PUBLIC_STATUS_COLLECTION, referenceNumber);
  const trackingDocRef = doc(db, PUBLIC_TRACKING_COLLECTION, trackingToken);
  const now = new Date().toISOString();

  // Enforce max 4 passengers
  const passengerCountInt = Math.min(4, Math.max(1, Math.round(Number(tripData.passengerCount) || 1)));

  const newRequest: CustomTripRequest = {
    id: referenceNumber,
    referenceNumber,
    trackingToken,
    customerName: tripData.customerName.trim(),
    email: tripData.email.trim(),
    phone: tripData.phone.trim(),
    country: tripData.country?.trim() || 'International',
    startDate: tripData.startDate,
    endDate: tripData.endDate || tripData.startDate,
    passengerCount: passengerCountInt,
    pickup: tripData.pickup.trim(),
    accommodation: tripData.accommodation.trim(),
    destination: tripData.destination?.trim() || '',
    experiences: tripData.experiences || [],
    specialRequests: tripData.specialRequests?.trim() || '',
    pricing: {
      currency: 'EUR',
    },
    status: 'Pending Review',
    createdAt: now,
    updatedAt: now,
  };

  // Admin-only summary card (no public reads allowed)
  const adminStatusDoc: CustomTripPublicStatus = {
    referenceNumber,
    trackingToken,
    maskedCustomerName: maskName(tripData.customerName),
    startDate: tripData.startDate,
    endDate: tripData.endDate || tripData.startDate,
    passengerCount: passengerCountInt,
    pickup: tripData.pickup.trim(),
    accommodation: tripData.accommodation.trim(),
    destination: tripData.destination?.trim() || '',
    experiences: tripData.experiences || [],
    pricing: {
      currency: 'EUR',
    },
    status: 'Pending Review',
    createdAt: now,
    updatedAt: now,
  };

  const publicTrackingDoc = buildPublicTrackingTripDoc({
    referenceNumber,
    startDate: tripData.startDate,
    endDate: tripData.endDate || tripData.startDate,
    passengerCount: passengerCountInt,
    pickup: tripData.pickup.trim(),
    accommodation: tripData.accommodation.trim(),
    destination: tripData.destination?.trim() || '',
    experiences: tripData.experiences || [],
    pricing: { currency: 'EUR' },
    status: 'Pending Review',
    createdAt: now,
    updatedAt: now,
  });

  try {
    const batch = writeBatch(db);
    batch.set(docRef, newRequest);
    batch.set(statusDocRef, adminStatusDoc);
    batch.set(trackingDocRef, publicTrackingDoc);
    await batch.commit();

    return newRequest;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, COLLECTION_NAME);
    throw error;
  }
}

export async function getCustomTripByReference(
  referenceNumber: string,
  trackingToken: string
): Promise<CustomTripPublicStatus | null> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  const cleanToken = normalizeTrackingToken(trackingToken);
  if (!cleanRef || !isValidTrackingToken(cleanToken)) return null;

  try {
    const snap = await getDoc(doc(db, PUBLIC_TRACKING_COLLECTION, cleanToken));
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      if (data.kind === 'custom_trip' && data.reference === cleanRef) {
        return { ...(data as unknown as CustomTripPublicStatus), id: cleanRef };
      }
    }
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, PUBLIC_TRACKING_COLLECTION);
    throw error;
  }
}

export async function getAllCustomTripRequests(): Promise<CustomTripRequest[]> {
  try {
    const q = query(collection(db, COLLECTION_NAME), orderBy('createdAt', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((d) => ({ ...d.data(), id: d.id } as CustomTripRequest));
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, COLLECTION_NAME);
    return [];
  }
}

export async function getAllCustomTripApprovals(): Promise<Record<string, CustomTripApprovalSubmission>> {
  try {
    const snapshot = await getDocs(collection(db, APPROVALS_COLLECTION));
    const map: Record<string, CustomTripApprovalSubmission> = {};
    for (const d of snapshot.docs) {
      const data = d.data() as CustomTripApprovalSubmission;
      if (data?.referenceNumber) {
        map[data.referenceNumber] = { ...data, id: d.id };
      }
    }
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, APPROVALS_COLLECTION);
    return {};
  }
}

async function syncCustomTripPublicTracking(
  cleanRef: string,
  overrides: {
    status?: CustomTripStatus;
    pricing?: CustomTripRequest['pricing'];
    customerMessage?: string;
    updatedAt: string;
  }
): Promise<void> {
  const masterRef = doc(db, COLLECTION_NAME, cleanRef);
  const masterSnap = await getDoc(masterRef);
  if (!masterSnap.exists()) return;

  const master = masterSnap.data() as CustomTripRequest;
  const existingToken = master.trackingToken ? normalizeTrackingToken(master.trackingToken) : '';
  const resolvedToken = isValidTrackingToken(existingToken) ? existingToken : generateTrackingToken();

  // Backfill trackingToken once if this is a legacy custom trip created before trackingToken existed
  if (!isValidTrackingToken(existingToken)) {
    await updateDoc(masterRef, { trackingToken: resolvedToken });
    await setDoc(doc(db, PUBLIC_STATUS_COLLECTION, cleanRef), { trackingToken: resolvedToken }, { merge: true });
  }

  const payload = buildPublicTrackingTripDoc({
    referenceNumber: cleanRef,
    startDate: master.startDate,
    endDate: master.endDate,
    passengerCount: master.passengerCount || 1,
    pickup: master.pickup,
    accommodation: master.accommodation,
    destination: master.destination,
    experiences: master.experiences || [],
    pricing: overrides.pricing || master.pricing || { currency: 'EUR' },
    status: overrides.status || master.status,
    customerMessage: overrides.customerMessage !== undefined ? overrides.customerMessage : master.customerMessage,
    createdAt: master.createdAt || overrides.updatedAt,
    updatedAt: overrides.updatedAt,
  });

  await setDoc(doc(db, PUBLIC_TRACKING_COLLECTION, resolvedToken), payload);
}

/**
 * Updates custom trip pricing.
 * Internal cost and margin are stored STRICTLY in admin-only collection /customTripAdminPricing.
 * Only finalPrice and currency are written to the master request, admin card, and capability tracking cards.
 */
export async function updateCustomTripPricing(
  referenceNumber: string,
  internalCost: number,
  margin: number,
  finalPrice: number,
  currency: string = 'EUR'
): Promise<void> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  const now = new Date().toISOString();

  try {
    // 1. Save confidential admin pricing in admin-only collection
    const adminPricingRef = doc(db, ADMIN_PRICING_COLLECTION, cleanRef);
    const adminPricingData: CustomTripAdminPricing = {
      referenceNumber: cleanRef,
      internalCost: Number(internalCost) || 0,
      margin: Number(margin) || 0,
      finalPrice: Number(finalPrice) || 0,
      currency: currency || 'EUR',
      updatedAt: now,
    };
    await setDoc(adminPricingRef, adminPricingData);

    // 2. Update master document
    const docRef = doc(db, COLLECTION_NAME, cleanRef);
    await updateDoc(docRef, {
      'pricing.finalPrice': Number(finalPrice) || 0,
      'pricing.currency': currency || 'EUR',
      status: 'Price Sent',
      updatedAt: now,
    });

    // 3. Synchronize Admin status card
    const statusDocRef = doc(db, PUBLIC_STATUS_COLLECTION, cleanRef);
    await setDoc(
      statusDocRef,
      {
        pricing: {
          finalPrice: Number(finalPrice) || 0,
          currency: currency || 'EUR',
        },
        status: 'Price Sent',
        updatedAt: now,
      },
      { merge: true }
    );

    // 4. Synchronize capability-addressed publicTracking card
    await syncCustomTripPublicTracking(cleanRef, {
      status: 'Price Sent',
      pricing: {
        finalPrice: Number(finalPrice) || 0,
        currency: currency || 'EUR',
      },
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${COLLECTION_NAME}/${cleanRef}`);
    throw error;
  }
}

export const saveCustomTripAdminPricing = updateCustomTripPricing;

export async function getCustomTripAdminPricing(referenceNumber: string): Promise<CustomTripAdminPricing | null> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  try {
    const snap = await getDoc(doc(db, ADMIN_PRICING_COLLECTION, cleanRef));
    if (snap.exists()) {
      return snap.data() as CustomTripAdminPricing;
    }
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `${ADMIN_PRICING_COLLECTION}/${cleanRef}`);
    return null;
  }
}

/**
 * Customer action to submit a quote approval using their secret trackingToken.
 * Writes ONCE to /customTripApprovals/{trackingToken} (verified by Firestore Rules against both
 * /publicTracking/{trackingToken} and /customTripRequests/{refNumber}.trackingToken in 'Price Sent' status).
 */
export async function approveCustomTripPrice(
  referenceNumber: string,
  trackingToken: string,
  quotedPrice?: number,
  currency: string = 'EUR'
): Promise<CustomTripPublicStatus> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  const cleanToken = normalizeTrackingToken(trackingToken);
  const now = new Date().toISOString();

  if (!cleanRef || !isValidTrackingToken(cleanToken)) {
    throw new Error('VERIFICATION_FAILED');
  }

  const snap = await getDoc(doc(db, PUBLIC_TRACKING_COLLECTION, cleanToken));
  if (!snap.exists()) {
    throw new Error('VERIFICATION_FAILED');
  }

  const data = snap.data() as Record<string, unknown>;
  if (data.kind !== 'custom_trip' || data.reference !== cleanRef) {
    throw new Error('VERIFICATION_FAILED');
  }

  const matchedTrip = { ...(data as unknown as CustomTripPublicStatus), id: cleanRef };
  if (matchedTrip.status !== 'Price Sent') {
    throw new Error('APPROVAL_NOT_PENDING');
  }

  const resolvedPrice =
    typeof quotedPrice === 'number' && Number.isFinite(quotedPrice)
      ? quotedPrice
      : matchedTrip.pricing?.finalPrice;

  const approvalPayload: CustomTripApprovalSubmission = {
    referenceNumber: cleanRef,
    ...(typeof resolvedPrice === 'number' && Number.isFinite(resolvedPrice) ? { approvedPrice: resolvedPrice } : {}),
    currency: currency || matchedTrip.pricing?.currency || 'EUR',
    createdAt: now,
  };

  try {
    await setDoc(doc(db, APPROVALS_COLLECTION, cleanToken), approvalPayload);
    return matchedTrip;
  } catch (error) {
    const code = (error as { code?: string })?.code || '';
    if (code === 'permission-denied') {
      throw new Error('ALREADY_SUBMITTED_OR_DENIED');
    }
    handleFirestoreError(error, OperationType.WRITE, `${APPROVALS_COLLECTION}/${cleanToken}`);
    throw error;
  }
}

export async function updateCustomTripStatus(
  referenceNumber: string,
  status: CustomTripStatus,
  customerMessage?: string
): Promise<void> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  const now = new Date().toISOString();
  try {
    const updatePayload: Record<string, any> = {
      status,
      updatedAt: now,
    };
    if (customerMessage !== undefined) {
      updatePayload.customerMessage = customerMessage;
    }
    await updateDoc(doc(db, COLLECTION_NAME, cleanRef), updatePayload);
    await setDoc(doc(db, PUBLIC_STATUS_COLLECTION, cleanRef), updatePayload, { merge: true });

    await syncCustomTripPublicTracking(cleanRef, {
      status,
      customerMessage,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${COLLECTION_NAME}/${cleanRef}`);
    throw error;
  }
}

export async function deleteCustomTripRequest(referenceNumber: string): Promise<void> {
  const cleanRef = referenceNumber.trim().toUpperCase();
  try {
    const masterRef = doc(db, COLLECTION_NAME, cleanRef);
    const masterSnap = await getDoc(masterRef);
    const master = masterSnap.exists() ? (masterSnap.data() as CustomTripRequest) : null;

    await deleteDoc(masterRef);
    await deleteDoc(doc(db, PUBLIC_STATUS_COLLECTION, cleanRef));
    await deleteDoc(doc(db, ADMIN_PRICING_COLLECTION, cleanRef));

    const existingToken = master?.trackingToken ? normalizeTrackingToken(master.trackingToken) : '';
    if (isValidTrackingToken(existingToken)) {
      await Promise.all([
        deleteDoc(doc(db, PUBLIC_TRACKING_COLLECTION, existingToken)),
        deleteDoc(doc(db, APPROVALS_COLLECTION, existingToken)),
      ]);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${COLLECTION_NAME}/${cleanRef}`);
    throw error;
  }
}
