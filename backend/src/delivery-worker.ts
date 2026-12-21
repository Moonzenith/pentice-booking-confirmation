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
  /** The guest receiver's delivery endpoint. */
  endpoint: URL;
  fetch?: Fetch;
  /** Clock for backoff decisions; tests inject a fake one. */
  now?: () => number;
  /** Pause between the end of one cycle and the start of the next. */
  pollIntervalMs?: number;
  /** Per-attempt HTTP timeout. */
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

/**
 * Sends pending deliveries to the guest receiver over HTTP, at least once each, until one
 * attempt gets a 204. The persisted delivery ID is the idempotency key on every attempt.
 * Retries have no attempt limit; backoff state is in memory, so a restart retries at once.
 */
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

  /** Runs cycles until stop(); the next cycle is scheduled only after the previous one ends. */
  start(): void {
    if (this.#running) return;
    if (this.#shutdown.signal.aborted) this.#shutdown = new AbortController();
    this.#running = true;
    this.#tick();
  }

  /** Stops scheduling, aborts attempts in flight (their deliveries stay pending) and waits for the cycle to end. */
  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#shutdown.abort(new Error('Delivery worker stopped'));
    await this.#cycle?.catch(() => undefined);
  }

  /** One pass over the due deliveries. Called while a cycle is running, it joins that cycle. */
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
    // Attempts run concurrently, each bounded by its own timeout, so one failing receiver
    // response cannot hold up the others.
    const outcomes = await Promise.all(due.map((delivery) => this.#attempt(delivery)));
    const delivered = outcomes.filter((outcome) => outcome === 'delivered').length;
    return { attempted: due.length, delivered, failed: due.length - delivered };
  }

  async #attempt(delivery: PendingDelivery): Promise<'delivered' | 'failed'> {
    const { id: deliveryId, reservationId } = delivery;
    try {
      await this.#send(delivery);
      // Only a 204 gets here. If this save fails, the delivery stays pending and is sent again.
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

  /** Resolves only on a 204; timeouts, network errors and any other status throw. */
  async #send(delivery: PendingDelivery): Promise<void> {
    const booking = this.#store.findByReservation(delivery.reservationId);
    if (!booking) throw new Error(`No booking for pending delivery ${delivery.id}`);
    const response = await this.#fetch(this.#endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': delivery.id },
      body: JSON.stringify({ reservationId: booking.reservationId, code: booking.code }),
      signal: AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), this.#shutdown.signal]),
    });
    await response.body?.cancel();
    if (response.status !== 204) throw new Error(`Guest receiver answered ${response.status}, expected 204`);
  }
}
