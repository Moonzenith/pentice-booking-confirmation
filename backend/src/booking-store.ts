import { randomInt, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';

/** The subset of node:fs/promises the store uses; injectable so tests can force write failures. */
export interface SnapshotFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { flag: 'wx'; flush: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
}

export interface BookingStoreOptions {
  dataDir: string;
  /** Defaults to a cryptographically random code; tests inject a deterministic one. */
  generateCode?: () => string;
  fs?: SnapshotFs;
}

/** A validated and normalized booking request. */
export interface BookingRequest {
  reservationId: string;
  guestContact: string;
}

export interface Booking extends BookingRequest {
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

export function randomCode(): string {
  let code = '';
  for (let i = 0; i < 5; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/**
 * Bookings and their pending deliveries, kept in one JSON snapshot.
 * Every mutation runs through a single in-process queue (the only writer), and the
 * in-memory state changes only after the new snapshot has replaced the old one on disk.
 * Assumes one process owns the data directory.
 */
export class BookingStore {
  readonly #dir: string;
  readonly #file: string;
  readonly #fs: SnapshotFs;
  readonly #generateCode: () => string;
  #bookings: Booking[];
  #deliveries: PendingDelivery[];
  readonly #byReservation = new Map<string, Booking>();
  readonly #byCode = new Map<string, Booking>();
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(dir: string, fs: SnapshotFs, generateCode: () => string, snapshot: Snapshot) {
    this.#dir = dir;
    this.#file = join(dir, SNAPSHOT_FILE);
    this.#fs = fs;
    this.#generateCode = generateCode;
    this.#bookings = snapshot.bookings;
    this.#deliveries = snapshot.deliveries;
    for (const booking of snapshot.bookings) this.#index(booking);
  }

  static async open({ dataDir, generateCode = randomCode, fs = fsp }: BookingStoreOptions): Promise<BookingStore> {
    await fs.mkdir(dataDir, { recursive: true });
    const file = join(dataDir, SNAPSHOT_FILE);
    const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    const snapshot = text === undefined ? { version: 1 as const, bookings: [], deliveries: [] } : parseSnapshot(text, file);
    return new BookingStore(dataDir, fs, generateCode, snapshot);
  }

  /** Creates the booking and its pending delivery atomically, or reports an existing/conflicting one. */
  create(request: BookingRequest): Promise<CreateResult> {
    return this.#serialize(async () => {
      const existing = this.#byReservation.get(request.reservationId);
      if (existing) {
        return existing.guestContact === request.guestContact
          ? { outcome: 'existing', booking: { ...existing } }
          : { outcome: 'conflict' };
      }

      const createdAt = new Date().toISOString();
      const booking: Booking = { ...request, code: this.#unusedCode(), createdAt };
      const delivery: PendingDelivery = { id: randomUUID(), reservationId: request.reservationId, status: 'pending', createdAt };
      const bookings = [...this.#bookings, booking];
      const deliveries = [...this.#deliveries, delivery];
      await this.#write({ version: 1, bookings, deliveries });

      // Commit to memory only after the snapshot is on disk; a failed write leaves nothing visible.
      this.#bookings = bookings;
      this.#deliveries = deliveries;
      this.#index(booking);
      return { outcome: 'created', booking: { ...booking } };
    });
  }

  findByCode(code: string): Booking | undefined {
    const booking = this.#byCode.get(code);
    return booking && { ...booking };
  }

  pendingDeliveries(): PendingDelivery[] {
    return this.#deliveries.filter((delivery) => delivery.status === 'pending').map((delivery) => ({ ...delivery }));
  }

  #serialize<T>(mutation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(mutation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  // Runs inside the serialized mutation, so the check and the save cannot interleave with another booking.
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

  async #write(snapshot: Snapshot): Promise<void> {
    const temp = join(this.#dir, `${SNAPSHOT_FILE}.${randomUUID()}.tmp`);
    try {
      await this.#fs.writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx', flush: true });
      await this.#fs.rename(temp, this.#file);
    } catch (error) {
      await this.#fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** Refuses anything unexpected rather than starting empty and overwriting stored bookings. */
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
    if (!isRecord(item) || !isText(item.reservationId) || !isText(item.guestContact) || !isText(item.createdAt)
      || typeof item.code !== 'string' || !CODE_PATTERN.test(item.code)) {
      throw corrupt('invalid booking record');
    }
    if (reservationIds.has(item.reservationId) || codes.has(item.code)) throw corrupt('duplicate reservation ID or code');
    reservationIds.add(item.reservationId);
    codes.add(item.code);
    bookings.push({ reservationId: item.reservationId, guestContact: item.guestContact, code: item.code, createdAt: item.createdAt });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
