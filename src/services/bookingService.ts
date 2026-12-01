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
  orderBy,
  onSnapshot
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { Booking, BookingPublicStatus, BookingStatus } from '../types';
import { sendServerWhatsAppBookingNotification } from './notificationService';
import {
  generateTrackingToken,
  isValidTrackingToken,
  normalizeTrackingToken,
} from '../utils/trackingVerification';

const COLLECTION_NAME = 'bookings';
const STATUS_COLLECTION = 'bookingStatus';
const PUBLIC_TRACKING_COLLECTION = 'publicTracking';

/**
 * Generates an unguessable, cryptographically secure booking reference.
 * 8 alphanumeric chars from base32 without confusing characters (no 0, O, 1, I, L).
 * Total ~656 billion combinations per year, impossible to guess.
 */
export function generateBookingReference(): string {
  const year = new Date().getFullYear();
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const array = new Uint8Array(8);
  crypto.getRandomValues(array);
  let randomPart = '';
  for (let i = 0; i < array.length; i++) {
    randomPart += alphabet[array[i] % alphabet.length];
  }
  return `PEG-${year}-${randomPart}`;
}

export function maskName(name: string): string {
  if (!name) return 'Customer';
  const parts = name.trim().split(/\s+/);
  return parts
    .map((p) => {
      if (p.length <= 1) return p;
      return p[0] + '*'.repeat(Math.min(p.length - 1, 4));
    })
    .join(' ');
}

function buildPublicTrackingBookingDoc(source: {
  bookingReference: string;
  bookingDocId: string;
  status: BookingStatus;
  pickupDate: string;
  pickupTime: string;
  origin: string;
  destination: string;
  vehicleType: string;
  serviceType: string;
  passengerCount: number;
  customerMessage: string;
  updatedAt: string;
  createdAt: string;
  vehicleName?: string;
  quotedPrice?: number | null;
  priceCurrency?: string;
  priceStatus?: string;
  tripType?: string;
  pickupLocation?: Booking['pickupLocation'];
  destinationLocation?: Booking['destinationLocation'];
  tourTitle?: string;
}): Record<string, unknown> {
  // Strictly non-PII tracking card: NO names, NO emails, NO phones, NO hashes, NO trackingToken field, NO adminNotes
  const docData: Record<string, unknown> = {
    kind: 'booking',
    reference: source.bookingReference,
    bookingReference: source.bookingReference,
    bookingDocId: source.bookingDocId,
    status: source.status,
    pickupDate: source.pickupDate,
    pickupTime: source.pickupTime || '12:00',
    origin: source.origin,
    destination: source.destination,
    vehicleType: source.vehicleType || 'toyota_corolla',
    serviceType: source.serviceType || 'airport_pickup',
    passengerCount: source.passengerCount,
    customerMessage: source.customerMessage || '',
    updatedAt: source.updatedAt,
    createdAt: source.createdAt,
  };

  if (source.vehicleName) docData.vehicleName = source.vehicleName;
  if (typeof source.quotedPrice === 'number' && Number.isFinite(source.quotedPrice) && source.quotedPrice > 0) {
    docData.quotedPrice = source.quotedPrice;
  }
  if (source.priceCurrency) docData.priceCurrency = source.priceCurrency;
  if (source.priceStatus) docData.priceStatus = source.priceStatus;
  if (source.tripType) docData.tripType = source.tripType;
  if (source.pickupLocation) docData.pickupLocation = source.pickupLocation;
  if (source.destinationLocation) docData.destinationLocation = source.destinationLocation;
  if (source.tourTitle) docData.tourTitle = source.tourTitle;

  return docData;
}

export async function createBooking(
  bookingData: Omit<Booking, 'id' | 'status' | 'bookingReference' | 'createdAt' | 'updatedAt' | 'trackingToken'>
): Promise<Booking> {
  const bookingReference = generateBookingReference();
  const docRef = doc(collection(db, COLLECTION_NAME));
  const trackingToken = generateTrackingToken();
  const now = new Date().toISOString();

  // Enforce passenger limit: up to 8 for Toyota Hiace only, 4 max for all other vehicles
  const maxAllowedPassengers = bookingData.vehicleType === 'toyota_hiace' ? 8 : 4;
  const passengerCountInt = Math.min(maxAllowedPassengers, Math.max(1, Math.round(Number(bookingData.passengerCount) || 1)));
  const luggageCountInt = Math.max(0, Math.round(Number(bookingData.luggageCount) || 0));

  // Confidential master record (Admin only)
  const cleanBooking: Record<string, any> = {
    id: docRef.id,
    bookingReference,
    trackingToken,
    customerName: bookingData.customerName.trim(),
    phone: bookingData.phone.trim(),
    email: bookingData.email.trim(),
    nationality: bookingData.nationality?.trim() || 'International',
    passengerCount: passengerCountInt,
    luggageCount: luggageCountInt,
    pickupDate: bookingData.pickupDate,
    pickupTime: bookingData.pickupTime || '12:00',
    serviceType: bookingData.serviceType || 'airport_pickup',
    origin: bookingData.origin.trim(),
    destination: bookingData.destination.trim(),
    vehicleType: bookingData.vehicleType || 'toyota_corolla',
    status: 'Pending',
    adminNotes: bookingData.adminNotes?.trim() || '', // Admin internal notes ONLY
    customerMessage: '',                             // Public message to customer
    createdAt: now,
    updatedAt: now,
  };

  if (bookingData.vehicleName && bookingData.vehicleName.trim()) {
    cleanBooking.vehicleName = bookingData.vehicleName.trim();
  }
  if (typeof bookingData.quotedPrice === 'number' && Number.isFinite(bookingData.quotedPrice) && bookingData.quotedPrice > 0) {
    cleanBooking.quotedPrice = bookingData.quotedPrice;
  }
  if (bookingData.priceCurrency && bookingData.priceCurrency.trim()) {
    cleanBooking.priceCurrency = bookingData.priceCurrency.trim();
  }
  if (bookingData.priceStatus) {
    cleanBooking.priceStatus = bookingData.priceStatus;
  }
  if (bookingData.tripType) {
    cleanBooking.tripType = bookingData.tripType;
  }
  if (bookingData.flightNumber && bookingData.flightNumber.trim()) {
    cleanBooking.flightNumber = bookingData.flightNumber.trim().toUpperCase();
  }
  if (bookingData.airline && bookingData.airline.trim()) {
    cleanBooking.airline = bookingData.airline.trim();
  }
  if (bookingData.flightDirection) {
    cleanBooking.flightDirection = bookingData.flightDirection;
  }
  if (bookingData.flightTime && bookingData.flightTime.trim()) {
    cleanBooking.flightTime = bookingData.flightTime.trim();
  }
  if (bookingData.pickupLocation && bookingData.pickupLocation.name) {
    cleanBooking.pickupLocation = {
      name: bookingData.pickupLocation.name.trim(),
      address: bookingData.pickupLocation.address?.trim() || bookingData.pickupLocation.name.trim(),
      ...(bookingData.pickupLocation.latitude !== undefined && { latitude: Number(bookingData.pickupLocation.latitude) }),
      ...(bookingData.pickupLocation.longitude !== undefined && { longitude: Number(bookingData.pickupLocation.longitude) }),
    };
  }
  if (bookingData.destinationLocation && bookingData.destinationLocation.name) {
    cleanBooking.destinationLocation = {
      name: bookingData.destinationLocation.name.trim(),
      address: bookingData.destinationLocation.address?.trim() || bookingData.destinationLocation.name.trim(),
      ...(bookingData.destinationLocation.latitude !== undefined && { latitude: Number(bookingData.destinationLocation.latitude) }),
      ...(bookingData.destinationLocation.longitude !== undefined && { longitude: Number(bookingData.destinationLocation.longitude) }),
    };
  }
  if (bookingData.notes && bookingData.notes.trim()) {
    cleanBooking.notes = bookingData.notes.trim();
  }
  if (bookingData.tourId && bookingData.tourId.trim()) {
    cleanBooking.tourId = bookingData.tourId.trim();
  }
  if (bookingData.tourTitle && bookingData.tourTitle.trim()) {
    cleanBooking.tourTitle = bookingData.tourTitle.trim();
  }

  // Admin-only status summary card (no public reads allowed)
  const adminStatusDoc: BookingPublicStatus = {
    bookingId: docRef.id,
    bookingReference,
    trackingToken,
    status: 'Pending',
    maskedCustomerName: maskName(bookingData.customerName),
    pickupDate: bookingData.pickupDate,
    pickupTime: bookingData.pickupTime || '12:00',
    origin: bookingData.origin.trim(),
    destination: bookingData.destination.trim(),
    vehicleType: bookingData.vehicleType || 'toyota_corolla',
    serviceType: bookingData.serviceType || 'airport_pickup',
    passengerCount: passengerCountInt,
    customerMessage: '',
    updatedAt: now,
    createdAt: now,
  };

  if (cleanBooking.vehicleName) adminStatusDoc.vehicleName = cleanBooking.vehicleName;
  if (cleanBooking.quotedPrice !== undefined) adminStatusDoc.quotedPrice = cleanBooking.quotedPrice;
  if (cleanBooking.priceCurrency) adminStatusDoc.priceCurrency = cleanBooking.priceCurrency;
  if (cleanBooking.priceStatus) adminStatusDoc.priceStatus = cleanBooking.priceStatus;
  if (cleanBooking.tripType) adminStatusDoc.tripType = cleanBooking.tripType;
  if (cleanBooking.pickupLocation) adminStatusDoc.pickupLocation = cleanBooking.pickupLocation;
  if (cleanBooking.destinationLocation) adminStatusDoc.destinationLocation = cleanBooking.destinationLocation;
  if (cleanBooking.tourTitle) adminStatusDoc.tourTitle = cleanBooking.tourTitle;

  const publicTrackingDoc = buildPublicTrackingBookingDoc({
    bookingReference,
    bookingDocId: docRef.id,
    status: 'Pending',
    pickupDate: bookingData.pickupDate,
    pickupTime: bookingData.pickupTime || '12:00',
    origin: bookingData.origin.trim(),
    destination: bookingData.destination.trim(),
    vehicleType: bookingData.vehicleType || 'toyota_corolla',
    serviceType: bookingData.serviceType || 'airport_pickup',
    passengerCount: passengerCountInt,
    customerMessage: '',
    updatedAt: now,
    createdAt: now,
    vehicleName: cleanBooking.vehicleName,
    quotedPrice: cleanBooking.quotedPrice,
    priceCurrency: cleanBooking.priceCurrency,
    priceStatus: cleanBooking.priceStatus,
    tripType: cleanBooking.tripType,
    pickupLocation: cleanBooking.pickupLocation,
    destinationLocation: cleanBooking.destinationLocation,
    tourTitle: cleanBooking.tourTitle,
  });

  try {
    // Atomic 3-document batch: master booking + admin status card + secret-keyed tracking card
    const batch = writeBatch(db);
    batch.set(docRef, cleanBooking);
    batch.set(doc(db, STATUS_COLLECTION, bookingReference), adminStatusDoc);
    batch.set(doc(db, PUBLIC_TRACKING_COLLECTION, trackingToken), publicTrackingDoc);
    await batch.commit();

    // Fire-and-forget server-side WhatsApp notification (never blocks customer booking)
    void sendServerWhatsAppBookingNotification(cleanBooking as Booking);

    return cleanBooking as Booking;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, COLLECTION_NAME);
    throw error;
  }
}

export async function getBookingStatusByReference(
  bookingReference: string,
  trackingToken: string
): Promise<BookingPublicStatus | null> {
  const cleanRef = bookingReference.trim().toUpperCase();
  const cleanToken = normalizeTrackingToken(trackingToken);
  if (!cleanRef || !isValidTrackingToken(cleanToken)) return null;

  try {
    const snap = await getDoc(doc(db, PUBLIC_TRACKING_COLLECTION, cleanToken));
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      if (data.kind === 'booking' && data.reference === cleanRef) {
        return data as unknown as BookingPublicStatus;
      }
    }
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, PUBLIC_TRACKING_COLLECTION);
    throw error;
  }
}

export function subscribeToBookings(callback: (bookings: Booking[]) => void): () => void {
  const q = query(collection(db, COLLECTION_NAME), orderBy('createdAt', 'desc'));
  return onSnapshot(
    q,
    (snapshot) => {
      const bookings = snapshot.docs.map((d) => ({ ...d.data(), id: d.id } as Booking));
      callback(bookings);
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, COLLECTION_NAME);
      callback([]);
    }
  );
}

export async function getAllBookings(): Promise<Booking[]> {
  try {
    const q = query(collection(db, COLLECTION_NAME), orderBy('createdAt', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((d) => ({ ...d.data(), id: d.id } as Booking));
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, COLLECTION_NAME);
    return [];
  }
}

export async function updateBookingStatus(
  bookingId: string,
  bookingReference: string,
  status: BookingStatus,
  adminNotes?: string,
  customerMessage?: string
): Promise<void> {
  const now = new Date().toISOString();
  try {
    const bookingRef = doc(db, COLLECTION_NAME, bookingId);
    const masterSnap = await getDoc(bookingRef);
    const master = masterSnap.exists() ? (masterSnap.data() as Booking) : null;

    // Preserve immutable trackingToken if already present; initialize once only for legacy bookings
    const existingToken = master?.trackingToken ? normalizeTrackingToken(master.trackingToken) : '';
    const resolvedToken = isValidTrackingToken(existingToken) ? existingToken : generateTrackingToken();

    // Update private master booking
    const updateData: Record<string, any> = {
      status,
      updatedAt: now,
    };
    if (!isValidTrackingToken(existingToken)) {
      updateData.trackingToken = resolvedToken;
    }
    if (adminNotes !== undefined) {
      updateData.adminNotes = adminNotes;
    }
    if (customerMessage !== undefined) {
      updateData.customerMessage = customerMessage;
    }

    await updateDoc(bookingRef, updateData);

    // Synchronize Admin status card with status and customerMessage ONLY (never internal adminNotes)
    const publicDocRef = doc(db, STATUS_COLLECTION, bookingReference);
    const publicUpdate: Record<string, any> = {
      bookingId,
      bookingReference,
      status,
      updatedAt: now,
    };
    if (!isValidTrackingToken(existingToken)) {
      publicUpdate.trackingToken = resolvedToken;
    }
    if (customerMessage !== undefined) {
      publicUpdate.customerMessage = customerMessage;
    }
    await setDoc(publicDocRef, publicUpdate, { merge: true });

    // Synchronize capability-addressed publicTracking card using master record's trackingToken
    if (master) {
      const syncedTracking = buildPublicTrackingBookingDoc({
        bookingReference,
        bookingDocId: bookingId,
        status,
        pickupDate: master.pickupDate,
        pickupTime: master.pickupTime || '12:00',
        origin: master.origin,
        destination: master.destination,
        vehicleType: master.vehicleType || 'toyota_corolla',
        serviceType: master.serviceType || 'airport_pickup',
        passengerCount: master.passengerCount || 1,
        customerMessage: customerMessage !== undefined ? customerMessage : (master.customerMessage || ''),
        updatedAt: now,
        createdAt: master.createdAt || now,
        vehicleName: master.vehicleName,
        quotedPrice: master.quotedPrice,
        priceCurrency: master.priceCurrency,
        priceStatus: master.priceStatus,
        tripType: master.tripType,
        pickupLocation: master.pickupLocation,
        destinationLocation: master.destinationLocation,
        tourTitle: master.tourTitle,
      });

      await setDoc(doc(db, PUBLIC_TRACKING_COLLECTION, resolvedToken), syncedTracking);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${COLLECTION_NAME}/${bookingId}`);
    throw error;
  }
}

export async function deleteBooking(bookingId: string, bookingReference?: string): Promise<void> {
  try {
    const bookingRef = doc(db, COLLECTION_NAME, bookingId);
    const masterSnap = await getDoc(bookingRef);
    const master = masterSnap.exists() ? (masterSnap.data() as Booking) : null;
    const resolvedRef = bookingReference || master?.bookingReference;

    await deleteDoc(bookingRef);
    if (resolvedRef) {
      await deleteDoc(doc(db, STATUS_COLLECTION, resolvedRef));
    }
    const existingToken = master?.trackingToken ? normalizeTrackingToken(master.trackingToken) : '';
    if (isValidTrackingToken(existingToken)) {
      await deleteDoc(doc(db, PUBLIC_TRACKING_COLLECTION, existingToken));
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${COLLECTION_NAME}/${bookingId}`);
    throw error;
  }
}
