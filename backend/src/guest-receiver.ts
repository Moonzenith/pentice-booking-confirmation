import express from 'express';
import { join } from 'node:path';
import { CODE_PATTERN, isChannel, isContactVersion, type BookingStore, type DeliveryMessage, type Destination, type Rejection } from './booking-store.ts';
import { handleErrors } from './booking-routes.ts';
import { SerialQueue, isRecord, isText, nodeFs, readIfExists, replaceJson, type SnapshotFs } from './json-file.ts';

export interface Confirmation extends DeliveryMessage {
  receivedAt: string;
}

// Simulation controls reset on restart.
export interface ReceiverControls {
  /** Close every delivery connection without storing anything. */
  offline: boolean;
  /** Store the next delivery, then close the connection instead of sending 204. Resets itself. */
  dropNextAck: boolean;
}

export interface GuestInboxOptions {
  dataDir: string;
  fs?: SnapshotFs;
}

interface InboxSnapshot {
  version: 1;
  confirmations: Confirmation[];
}

const INBOX_FILE = 'guest-inbox.json';
const MAX_KEY_LENGTH = 128;

// Keep guest deduplication state separate from sender state.
// Acceptances and contact updates share #queue, so one finishes before the other starts. A contact update takes the
// booking store's queue while holding this one, never the reverse. Neither queue is held while waiting on the network.
export class GuestInbox {
  readonly #file: string;
  readonly #fs: SnapshotFs;
  readonly #queue = new SerialQueue();
  #confirmations: Confirmation[];

  private constructor(file: string, fs: SnapshotFs, confirmations: Confirmation[]) {
    this.#file = file;
    this.#fs = fs;
    this.#confirmations = confirmations;
  }

  static async open({ dataDir, fs = nodeFs }: GuestInboxOptions): Promise<GuestInbox> {
    await fs.mkdir(dataDir, { recursive: true });
    const file = join(dataDir, INBOX_FILE);
    const text = await readIfExists(fs, file);
    return new GuestInbox(file, fs, text === undefined ? [] : parseInbox(text, file));
  }

  /**
   * Durable acceptance, the delivery boundary: resolves to 'accepted' only after the confirmation is on disk.
   * A repeated delivery ID changes nothing, so it is checked first. `findRejection` runs inside the queue.
   */
  record(message: DeliveryMessage, findRejection: () => Rejection | undefined): Promise<'accepted' | Rejection> {
    return this.#queue.run(async () => {
      if (this.#has(message.deliveryId)) return 'accepted';
      const rejection = findRejection();
      if (rejection) return rejection;
      const confirmations = [...this.#confirmations, { ...message, receivedAt: new Date().toISOString() }];
      await replaceJson(this.#fs, this.#file, { version: 1, confirmations } satisfies InboxSnapshot);
      this.#confirmations = confirmations;
      return 'accepted';
    });
  }

  /** Runs a contact update unless the delivery was accepted; no acceptance can happen while it runs. */
  unlessAccepted(deliveryId: string, update: () => Promise<boolean>): Promise<boolean> {
    return this.#queue.run(async () => !this.#has(deliveryId) && update());
  }

  list(): Confirmation[] {
    return this.#confirmations.map((c) => ({ ...c }));
  }

  #has(deliveryId: string): boolean {
    return this.#confirmations.some((c) => c.deliveryId === deliveryId);
  }
}

/** Without a booking store there is nothing to compare attempts with, so every valid one is accepted. */
export function guestRoutes(inbox: GuestInbox, controls: ReceiverControls, bookings?: BookingStore) {
  const router = express.Router();

  router.post('/guest/inbox', (req, _res, next) => {
    if (controls.offline) {
      req.socket.destroy();
      return;
    }
    next();
  }, express.json({ limit: '10kb' }), async (req, res) => {
    const deliveryId = req.get('idempotency-key') ?? '';
    const body: unknown = req.body;
    const destination = parseDestination(body);
    if (!isText(deliveryId) || deliveryId.length > MAX_KEY_LENGTH || !isRecord(body) || !destination
      || !isText(body.reservationId) || typeof body.code !== 'string' || !CODE_PATTERN.test(body.code)) {
      res.status(400).json({ error: 'invalid_delivery' });
      return;
    }
    const message = { deliveryId, reservationId: body.reservationId, code: body.code, ...destination };
    const outcome = await inbox.record(message, () => bookings?.findRejection(message));
    if (outcome !== 'accepted') {
      res.status(409).json({ error: outcome });
      return;
    }
    if (controls.dropNextAck) {
      // The inbox write succeeded; only the ACK is lost.
      controls.dropNextAck = false;
      req.socket.destroy();
      return;
    }
    res.status(204).end();
  });

  router.get('/guest/inbox', (_req, res) => {
    res.json({ confirmations: inbox.list() });
  });

  router.get('/guest/controls', (_req, res) => {
    res.json(controls);
  });

  router.put('/guest/controls', express.json(), (req, res) => {
    const body: unknown = req.body;
    const valid = isRecord(body) && Object.entries(body).every(([key, value]) =>
      (key === 'offline' || key === 'dropNextAck') && typeof value === 'boolean');
    if (!valid) {
      res.status(400).json({ error: 'invalid_request', issues: ['only boolean offline and dropNextAck are accepted'] });
      return;
    }
    Object.assign(controls, body);
    res.json(controls);
  });

  router.use(handleErrors);
  return router;
}

/** Accepts a complete destination, or none at all as in data from before channels existed; anything else is invalid. */
function parseDestination(value: unknown): Partial<Destination> | undefined {
  if (!isRecord(value)) return undefined;
  const { channel, guestContact, contactVersion } = value;
  if (channel === undefined && guestContact === undefined && contactVersion === undefined) return {};
  if (!isChannel(channel) || !isText(guestContact) || !isContactVersion(contactVersion)) return undefined;
  return { channel, guestContact, contactVersion };
}

function parseInbox(text: string, file: string): Confirmation[] {
  const corrupt = (reason: string, cause?: unknown) => new Error(`Corrupt guest inbox ${file}: ${reason}`, { cause });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw corrupt('not valid JSON', error);
  }
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.confirmations)) throw corrupt('unexpected structure');
  const ids = new Set<string>();
  return data.confirmations.map((item: unknown) => {
    const destination = parseDestination(item);
    if (!isRecord(item) || !destination || !isText(item.deliveryId) || !isText(item.reservationId) || !isText(item.code)
      || !isText(item.receivedAt) || ids.has(item.deliveryId)) {
      throw corrupt('invalid confirmation record');
    }
    ids.add(item.deliveryId);
    return { deliveryId: item.deliveryId, reservationId: item.reservationId, code: item.code, ...destination, receivedAt: item.receivedAt };
  });
}
