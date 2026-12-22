import type { BookingStore, PendingDelivery } from './booking-store.ts';

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

export type DeliveryAttempt =
  | { deliveryId: string; reservationId: string; outcome: 'delivered' }
  | { deliveryId: string; reservationId: string; outcome: 'failed'; error: unknown; failures: number; retryInMs: number };

export interface CycleReport {
  attempted: number;
  delivered: number;
  failed: number;
}

export interface DeliveryWorkerOptions {
  store: BookingStore;
  endpoint: URL;
  fetch?: Fetch;
  /** Clock for backoff decisions; tests inject a fake one. */
  now?: () => number;
  /** Pause between the end of one cycle and the start of the next. */
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Backoff after the first failure; doubles per consecutive failure up to maxDelayMs. */
  initialDelayMs?: number;
  maxDelayMs?: number;
  onAttempt?: (attempt: DeliveryAttempt) => void;
}

interface RetryState {
  failures: number;
  nextAttemptAt: number;
}

// Retry until 204 with the same persisted delivery ID. Backoff resets on restart.
export class DeliveryWorker {
  readonly #store: BookingStore;
  readonly #endpoint: URL;
  readonly #fetch: Fetch;
  readonly #now: () => number;
  readonly #pollIntervalMs: number;
  readonly #timeoutMs: number;
  readonly #initialDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #onAttempt: (attempt: DeliveryAttempt) => void;
  readonly #retries = new Map<string, RetryState>();
  #cycle: Promise<CycleReport> | undefined;
  #running = false;
  #timer: NodeJS.Timeout | undefined;
  #shutdown = new AbortController();

  constructor(options: DeliveryWorkerOptions) {
    this.#store = options.store;
    this.#endpoint = options.endpoint;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#pollIntervalMs = options.pollIntervalMs ?? 250;
    this.#timeoutMs = options.timeoutMs ?? 5000;
    this.#initialDelayMs = options.initialDelayMs ?? 500;
    this.#maxDelayMs = options.maxDelayMs ?? 10_000;
    this.#onAttempt = options.onAttempt ?? (() => undefined);
  }

  start(): void {
    if (this.#running) return;
    if (this.#shutdown.signal.aborted) this.#shutdown = new AbortController();
    this.#running = true;
    this.#tick();
  }

  // Aborted attempts leave deliveries pending.
  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#shutdown.abort(new Error('Delivery worker stopped'));
    await this.#cycle?.catch(() => undefined);
  }

  // Concurrent callers share the same cycle.
  runCycle(): Promise<CycleReport> {
    this.#cycle ??= this.#runCycle().finally(() => {
      this.#cycle = undefined;
    });
    return this.#cycle;
  }

  #tick = () => {
    this.#timer = undefined;
    this.runCycle()
      .catch((error) => console.error('Delivery cycle failed', error))
      .finally(() => {
        if (!this.#running) return;
        this.#timer = setTimeout(this.#tick, this.#pollIntervalMs);
        this.#timer.unref();
      });
  };

  async #runCycle(): Promise<CycleReport> {
    const pending = this.#store.pendingDeliveries();
    const pendingIds = new Set(pending.map((delivery) => delivery.id));
    for (const id of this.#retries.keys()) if (!pendingIds.has(id)) this.#retries.delete(id);

    const now = this.#now();
    const due = pending.filter((delivery) => (this.#retries.get(delivery.id)?.nextAttemptAt ?? 0) <= now);
    // A slow attempt delays the next cycle, not the other attempts in this one.
    const outcomes = await Promise.all(due.map((delivery) => this.#attempt(delivery)));
    const delivered = outcomes.filter((outcome) => outcome === 'delivered').length;
    return { attempted: due.length, delivered, failed: due.length - delivered };
  }

  async #attempt(delivery: PendingDelivery): Promise<'delivered' | 'failed'> {
    const { id: deliveryId, reservationId } = delivery;
    try {
      await this.#send(delivery);
      // If this write fails after 204, the receiver must deduplicate the retry.
      await this.#store.completeDelivery(deliveryId);
      this.#retries.delete(deliveryId);
      this.#onAttempt({ deliveryId, reservationId, outcome: 'delivered' });
      return 'delivered';
    } catch (error) {
      const failures = (this.#retries.get(deliveryId)?.failures ?? 0) + 1;
      const retryInMs = Math.min(this.#maxDelayMs, this.#initialDelayMs * 2 ** Math.min(failures - 1, 30));
      this.#retries.set(deliveryId, { failures, nextAttemptAt: this.#now() + retryInMs });
      this.#onAttempt({ deliveryId, reservationId, outcome: 'failed', error, failures, retryInMs });
      return 'failed';
    }
  }

  async #send(delivery: PendingDelivery): Promise<void> {
    // Read the contact for each attempt, so a retry uses the latest one.
    const booking = this.#store.findByReservation(delivery.reservationId);
    if (!booking) throw new Error(`No booking for pending delivery ${delivery.id}`);
    const { reservationId, code, channel, guestContact, contactVersion } = booking;
    const response = await this.#fetch(this.#endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': delivery.id },
      body: JSON.stringify({ reservationId, code, channel, guestContact, contactVersion }),
      signal: AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), this.#shutdown.signal]),
    });
    await response.body?.cancel();
    if (response.status !== 204) throw new Error(`Guest receiver answered ${response.status}, expected 204`);
  }
}
