import express from 'express';
import { join } from 'node:path';
import { CODE_PATTERN } from './booking-store.ts';
import { handleErrors } from './booking-routes.ts';
import { SerialQueue, isRecord, isText, nodeFs, readIfExists, replaceJson, type SnapshotFs } from './json-file.ts';

/** One confirmation as the simulated guest sees it. */
export interface Confirmation {
  deliveryId: string;
  reservationId: string;
  code: string;
  receivedAt: string;
}

/** Simulation switches for demos and tests; kept in memory only. */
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

/** The guest's own durable inbox, separate from the booking snapshot, deduplicated by delivery ID. */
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

  /** Resolves only after the confirmation is on disk; a repeated delivery ID changes nothing. */
  record(message: Omit<Confirmation, 'receivedAt'>): Promise<'added' | 'duplicate'> {
    return this.#queue.run(async () => {
      if (this.#confirmations.some((c) => c.deliveryId === message.deliveryId)) return 'duplicate';
      const confirmations = [...this.#confirmations, { ...message, receivedAt: new Date().toISOString() }];
      await replaceJson(this.#fs, this.#file, { version: 1, confirmations } satisfies InboxSnapshot);
      this.#confirmations = confirmations;
      return 'added';
    });
  }

  list(): Confirmation[] {
    return this.#confirmations.map((c) => ({ ...c }));
  }
}

/** Local HTTP receiver that simulates the guest, plus its simulation controls. */
export function guestRoutes(inbox: GuestInbox, controls: ReceiverControls) {
  const router = express.Router();

  router.post('/guest/inbox', (req, _res, next) => {
    // Simulated outage: drop the connection before reading or storing anything.
    if (controls.offline) {
      req.socket.destroy();
      return;
    }
    next();
  }, express.json({ limit: '10kb' }), async (req, res) => {
    const deliveryId = req.get('idempotency-key') ?? '';
    const body: unknown = req.body;
    if (!isText(deliveryId) || deliveryId.length > MAX_KEY_LENGTH || !isRecord(body)
      || !isText(body.reservationId) || typeof body.code !== 'string' || !CODE_PATTERN.test(body.code)) {
      res.status(400).json({ error: 'invalid_delivery' });
      return;
    }
    await inbox.record({ deliveryId, reservationId: body.reservationId, code: body.code });
    if (controls.dropNextAck) {
      // Simulated lost ACK: the confirmation is already on disk, but the sender never sees 204.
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
    if (!isRecord(item) || !isText(item.deliveryId) || !isText(item.reservationId) || !isText(item.code)
      || !isText(item.receivedAt) || ids.has(item.deliveryId)) {
      throw corrupt('invalid confirmation record');
    }
    ids.add(item.deliveryId);
    return { deliveryId: item.deliveryId, reservationId: item.reservationId, code: item.code, receivedAt: item.receivedAt };
  });
}
