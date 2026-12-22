import { randomInt, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SerialQueue, isRecord, isText, nodeFs, readIfExists, replaceJson, type SnapshotFs } from './json-file.ts';

export type { SnapshotFs } from './json-file.ts';

export interface BookingStoreOptions {
  dataDir: string;
  /** Defaults to a cryptographically random code; tests inject a deterministic one. */
  generateCode?: () => string;
  fs?: SnapshotFs;
}

export type Channel = 'sms' | 'email';

export interface Contact {
  channel: Channel;
  guestContact: string;
}

/** The contact one attempt is addressed to; the version tells a current attempt from a stale one. */
export interface Destination extends Contact {
  contactVersion: number;
}

/** What one delivery attempt carries. Messages from before channels existed have no destination. */
export interface DeliveryMessage extends Partial<Destination> {
  deliveryId: string;
  reservationId: string;
  code: string;
}

/** Why the receiver refuses a first attempt; also the error it answers with. */
export type Rejection = 'superseded' | 'delivery_mismatch';

export interface BookingRequest {
  reservationId: string;
  guestContact: string;
  /** Defaults to email. */
  channel?: Channel;
}

export interface Booking extends Destination {
  reservationId: string;
  code: string;
  createdAt: string;
}

export interface PendingDelivery {
  /** Generated once and persisted, so it stays the same across retries and restarts. */
  id: string;
  reservationId: string;
  status: 'pending';
  createdAt: string;
}

export type CreateResult =
  | { outcome: 'created'; booking: Booking }
  | { outcome: 'existing'; booking: Booking }
  | { outcome: 'conflict' };

interface Snapshot {
  version: 1;
  bookings: Booking[];
  deliveries: PendingDelivery[];
}

export const CODE_PATTERN = /^[A-Z0-9]{5}$/;
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const MAX_CODE_ATTEMPTS = 20;
const SNAPSHOT_FILE = 'bookings.json';
const FIRST_CONTACT_VERSION = 1;

export function isChannel(value: unknown): value is Channel {
  return value === 'sms' || value === 'email';
}

export function isContactVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= FIRST_CONTACT_VERSION;
}

function sameContact(a: Contact, b: Contact): boolean {
  return a.channel === b.channel && a.guestContact === b.guestContact;
}

export function randomCode(): string {
  let code = '';
  for (let i = 0; i < 5; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

// One process owns the data directory. One queue serializes writes to the shared snapshot.
export class BookingStore {
  readonly #file: string;
  readonly #fs: SnapshotFs;
  readonly #generateCode: () => string;
  #bookings: Booking[];
  #deliveries: PendingDelivery[];
  readonly #byReservation = new Map<string, Booking>();
  readonly #byCode = new Map<string, Booking>();
  readonly #queue = new SerialQueue();

  private constructor(dir: string, fs: SnapshotFs, generateCode: () => string, snapshot: Snapshot) {
    this.#file = join(dir, SNAPSHOT_FILE);
    this.#fs = fs;
    this.#generateCode = generateCode;
    this.#bookings = snapshot.bookings;
    this.#deliveries = snapshot.deliveries;
    for (const booking of snapshot.bookings) this.#index(booking);
  }

  static async open({ dataDir, generateCode = randomCode, fs = nodeFs }: BookingStoreOptions): Promise<BookingStore> {
    await fs.mkdir(dataDir, { recursive: true });
    const file = join(dataDir, SNAPSHOT_FILE);
    const text = await readIfExists(fs, file);
    const snapshot = text === undefined ? { version: 1 as const, bookings: [], deliveries: [] } : parseSnapshot(text, file);
    return new BookingStore(dataDir, fs, generateCode, snapshot);
  }

  create({ reservationId, guestContact, channel = 'email' }: BookingRequest): Promise<CreateResult> {
    return this.#queue.run(async () => {
      const existing = this.#byReservation.get(reservationId);
      if (existing) {
        return sameContact(existing, { channel, guestContact })
          ? { outcome: 'existing', booking: { ...existing } }
          : { outcome: 'conflict' };
      }

      const createdAt = new Date().toISOString();
      const booking: Booking = { reservationId, channel, guestContact, contactVersion: FIRST_CONTACT_VERSION, code: this.#unusedCode(), createdAt };
      const delivery: PendingDelivery = { id: randomUUID(), reservationId, status: 'pending', createdAt };
      const bookings = [...this.#bookings, booking];
      const deliveries = [...this.#deliveries, delivery];
      await replaceJson(this.#fs, this.#file, { version: 1, bookings, deliveries } satisfies Snapshot);

      // Publish the new state only after the rename succeeds.
      this.#bookings = bookings;
      this.#deliveries = deliveries;
      this.#index(booking);
      return { outcome: 'created', booking: { ...booking } };
    });
  }

  // A failed save leaves the delivery pending for another attempt.
  completeDelivery(deliveryId: string): Promise<void> {
    return this.#queue.run(async () => {
      const deliveries = this.#deliveries.filter((delivery) => delivery.id !== deliveryId);
      if (deliveries.length === this.#deliveries.length) return;
      await replaceJson(this.#fs, this.#file, { version: 1, bookings: this.#bookings, deliveries } satisfies Snapshot);
      this.#deliveries = deliveries;
    });
  }

  /**
   * Changes the contact of a pending delivery, keeping its code and delivery ID. Returns false if it is no longer pending.
   * Call it through GuestInbox.unlessAccepted, which keeps it from racing the receiver's acceptance.
   */
  updateContact(deliveryId: string, contact: Contact): Promise<boolean> {
    return this.#queue.run(async () => {
      const booking = this.#pendingBooking(deliveryId);
      if (!booking) return false;
      if (sameContact(booking, contact)) return true;

      const updated: Booking = { ...booking, ...contact, contactVersion: booking.contactVersion + 1 };
      const bookings = this.#bookings.map((item) => item === booking ? updated : item);
      await replaceJson(this.#fs, this.#file, { version: 1, bookings, deliveries: this.#deliveries } satisfies Snapshot);
      this.#bookings = bookings;
      this.#index(updated);
      return true;
    });
  }

  /** Compares a first attempt with its pending booking; undefined means everything matches. */
  findRejection({ deliveryId, reservationId, code, channel, guestContact, contactVersion }: DeliveryMessage): Rejection | undefined {
    const booking = this.#pendingBooking(deliveryId);
    if (!booking || contactVersion === undefined) return 'delivery_mismatch';
    if (contactVersion < booking.contactVersion) return 'superseded';
    const matches = contactVersion === booking.contactVersion
      && channel === booking.channel
      && guestContact === booking.guestContact
      && reservationId === booking.reservationId
      && code === booking.code;
    return matches ? undefined : 'delivery_mismatch';
  }

  findByReservation(reservationId: string): Booking | undefined {
    const booking = this.#byReservation.get(reservationId);
    return booking && { ...booking };
  }

  findByCode(code: string): Booking | undefined {
    const booking = this.#byCode.get(code);
    return booking && { ...booking };
  }

  pendingDeliveries(): PendingDelivery[] {
    return this.#deliveries.map((delivery) => ({ ...delivery }));
  }

  #pendingBooking(deliveryId: string): Booking | undefined {
    const delivery = this.#deliveries.find((item) => item.id === deliveryId);
    return delivery && this.#byReservation.get(delivery.reservationId);
  }

  // Check uniqueness under the same queue as the write.
  #unusedCode(): string {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const code = this.#generateCode();
      if (!CODE_PATTERN.test(code)) throw new Error('Code generator returned a malformed code');
      if (!this.#byCode.has(code)) return code;
    }
    throw new Error(`No unused confirmation code found after ${MAX_CODE_ATTEMPTS} attempts`);
  }

  #index(booking: Booking) {
    this.#byReservation.set(booking.reservationId, booking);
    this.#byCode.set(booking.code, booking);
  }
}

// Refuse corrupt files rather than silently overwriting them.
function parseSnapshot(text: string, file: string): Snapshot {
  const corrupt = (reason: string, cause?: unknown) => new Error(`Corrupt booking snapshot ${file}: ${reason}`, { cause });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw corrupt('not valid JSON', error);
  }
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.bookings) || !Array.isArray(data.deliveries)) {
    throw corrupt('unexpected structure');
  }

  const bookings: Booking[] = [];
  const reservationIds = new Set<string>();
  const codes = new Set<string>();
  for (const item of data.bookings) {
    if (!isRecord(item)) throw corrupt('invalid booking record');
    // Records saved before channels existed are email bookings whose contact never changed.
    const { channel = 'email', contactVersion = FIRST_CONTACT_VERSION } = item;
    if (!isText(item.reservationId) || !isText(item.guestContact) || !isText(item.createdAt)
      || !isChannel(channel) || !isContactVersion(contactVersion)
      || typeof item.code !== 'string' || !CODE_PATTERN.test(item.code)) {
      throw corrupt('invalid booking record');
    }
    if (reservationIds.has(item.reservationId) || codes.has(item.code)) throw corrupt('duplicate reservation ID or code');
    reservationIds.add(item.reservationId);
    codes.add(item.code);
    bookings.push({ reservationId: item.reservationId, channel, guestContact: item.guestContact, contactVersion, code: item.code, createdAt: item.createdAt });
  }

  const deliveries: PendingDelivery[] = [];
  const deliveryIds = new Set<string>();
  for (const item of data.deliveries) {
    if (!isRecord(item) || !isText(item.id) || !isText(item.reservationId) || !isText(item.createdAt)
      || item.status !== 'pending' || !reservationIds.has(item.reservationId) || deliveryIds.has(item.id)) {
      throw corrupt('invalid delivery record');
    }
    deliveryIds.add(item.id);
    deliveries.push({ id: item.id, reservationId: item.reservationId, status: 'pending', createdAt: item.createdAt });
  }
  return { version: 1, bookings, deliveries };
}
