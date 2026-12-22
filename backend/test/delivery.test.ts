import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { BookingStore, type SnapshotFs } from '../src/booking-store.ts';
import { DeliveryWorker, type DeliveryAttempt, type Fetch } from '../src/delivery-worker.ts';
import { GuestInbox } from '../src/guest-receiver.ts';
import { startServer } from '../src/start.ts';
import { listen, scriptedCodes, tempDataDir, waitFor } from './helpers.ts';

const guest = 'guest@example.test';
const json = { 'content-type': 'application/json' };

/** Snapshot fs whose next `failRenames.count` renames fail, to simulate a failed save. */
function failingRenames() {
  const failRenames = { count: 0 };
  const fs: SnapshotFs = {
    ...fsp,
    rename: async (from, to) => {
      if (failRenames.count > 0) {
        failRenames.count--;
        throw new Error('injected rename failure (test)');
      }
      return fsp.rename(from, to);
    },
  };
  return { fs, failRenames };
}

/** A fetch that only settles when the worker's timeout aborts it. */
const untilAborted: Fetch = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
});

/** Holds a request open until the gate opens; rejects like a real request if the worker aborts it. */
function heldOpen(gate: Promise<void>, init: RequestInit): Promise<void> {
  return new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    void gate.then(resolve);
  });
}

const keyOf = (init: RequestInit) => new Headers(init.headers).get('idempotency-key') ?? '';

interface HarnessOptions {
  codes?: string[];
  fetch?: Fetch;
  storeFs?: SnapshotFs;
  timeoutMs?: number;
}

// Real local HTTP; tests drive each retry cycle with a fake clock.
async function harness(t: TestContext, options: HarnessOptions = {}) {
  // Teardown hooks run in registration order: stop the worker before closing the server and removing files.
  let stopWorker = async () => {};
  t.after(() => stopWorker());
  const dataDir = await tempDataDir(t);
  const inboxDir = await tempDataDir(t);
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes(...(options.codes ?? ['AAAAA', 'BBBBB'])).next, fs: options.storeFs });
  const inbox = await GuestInbox.open({ dataDir: inboxDir });
  const api = await listen(t, createApp({ bookings: store, guest: { inbox, controls: { offline: false, dropNextAck: false } } }));

  let now = 0;
  const sentKeys: string[] = [];
  const attempts: DeliveryAttempt[] = [];
  const listeners = new Set<(attempt: DeliveryAttempt) => void>();
  const send: Fetch = options.fetch ?? fetch;
  const worker = new DeliveryWorker({
    store,
    endpoint: new URL('/guest/inbox', api.base),
    now: () => now,
    initialDelayMs: 1000,
    maxDelayMs: 4000,
    timeoutMs: options.timeoutMs ?? 5000,
    fetch: (url, init) => {
      sentKeys.push(keyOf(init));
      return send(url, init);
    },
    onAttempt: (attempt) => {
      attempts.push(attempt);
      for (const listener of listeners) listener(attempt);
    },
  });
  stopWorker = () => worker.stop();

  return {
    dataDir, inboxDir, store, api, worker, sentKeys, attempts,
    advance: (ms: number) => { now += ms; },
    setControls: async (controls: { offline?: boolean; dropNextAck?: boolean }) => {
      const reply = await api.request('/guest/controls', { method: 'PUT', headers: json, body: JSON.stringify(controls) });
      assert.equal(reply.status, 200);
    },
    confirmations: async (): Promise<Array<{ deliveryId: string; reservationId: string; code: string }>> => {
      const reply = await api.get('/guest/inbox');
      assert.equal(reply.status, 200);
      return reply.json.confirmations;
    },
    attemptFor: (reservationId: string, outcome: DeliveryAttempt['outcome']) => new Promise<DeliveryAttempt>((resolve) => {
      const matches = (a: DeliveryAttempt) => a.reservationId === reservationId && a.outcome === outcome;
      const seen = attempts.find(matches);
      if (seen) return resolve(seen);
      const listener = (a: DeliveryAttempt) => {
        if (!matches(a)) return;
        listeners.delete(listener);
        resolve(a);
      };
      listeners.add(listener);
    }),
  };
}

test('lost ACK: receiver offline, then ACK dropped after persisting, then retry with the same ID yields one confirmation', async (t) => {
  const h = await harness(t, { codes: ['K7Q2M'] });
  await h.setControls({ offline: true });

  const created = await h.api.post({ reservationId: 'RES-1', guestContact: guest });
  assert.equal(created.status, 201, 'POST does not wait for the receiver');
  const [delivery] = h.store.pendingDeliveries();

  // 1. Receiver offline: the attempt fails, the delivery stays pending, nothing is visible.
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 0, failed: 1 });
  assert.deepEqual(h.store.pendingDeliveries(), [delivery]);
  assert.deepEqual(await h.confirmations(), []);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 0, delivered: 0, failed: 0 }, 'backing off');

  // 2. Receiver back, but the ACK is lost after the confirmation was persisted.
  await h.setControls({ offline: false, dropNextAck: true });
  h.advance(1000);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 0, failed: 1 });
  const visible = await h.confirmations();
  assert.equal(visible.length, 1);
  assert.deepEqual(
    { deliveryId: visible[0].deliveryId, reservationId: visible[0].reservationId, code: visible[0].code },
    { deliveryId: delivery.id, reservationId: 'RES-1', code: 'K7Q2M' },
  );
  assert.equal((await GuestInbox.open({ dataDir: h.inboxDir })).list().length, 1, 'on disk before the ACK');
  assert.deepEqual(h.store.pendingDeliveries(), [delivery], 'no ACK received, so still pending');

  // 3. Retry with the same delivery ID: still one confirmation, and the delivery is completed.
  h.advance(2000);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 1, failed: 0 });
  assert.deepEqual(await h.confirmations(), visible);
  assert.deepEqual(h.store.pendingDeliveries(), []);
  assert.deepEqual((await BookingStore.open({ dataDir: h.dataDir })).pendingDeliveries(), [], 'completion persisted');

  assert.deepEqual(h.sentKeys, [delivery.id, delivery.id, delivery.id], 'same idempotency key on every attempt');
  h.advance(60_000);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 0, delivered: 0, failed: 0 }, 'no retries after the ACK');
});

test('a failing delivery does not block another delivery', { timeout: 5000 }, async (t) => {
  let failA = true;
  let aId = '';
  let releaseA!: () => void;
  const aHeld = new Promise<void>((resolve) => { releaseA = resolve; });
  const h = await harness(t, {
    fetch: async (url, init) => {
      if (failA && keyOf(init) === aId) {
        await heldOpen(aHeld, init);
        throw new TypeError('simulated network failure for RES-A (test)');
      }
      return fetch(url, init);
    },
  });
  assert.equal((await h.api.post({ reservationId: 'RES-A', guestContact: guest })).status, 201);
  assert.equal((await h.api.post({ reservationId: 'RES-B', guestContact: guest })).status, 201);
  aId = h.store.pendingDeliveries()[0].id;

  const cycle = h.worker.runCycle();
  await h.attemptFor('RES-B', 'delivered'); // while RES-A's attempt is still outstanding
  assert.deepEqual(h.store.pendingDeliveries().map((d) => d.reservationId), ['RES-A']);
  assert.deepEqual((await h.confirmations()).map((c) => c.reservationId), ['RES-B']);
  releaseA();
  assert.deepEqual(await cycle, { attempted: 2, delivered: 1, failed: 1 });
  assert.deepEqual(h.store.pendingDeliveries().map((d) => d.reservationId), ['RES-A']);

  failA = false;
  h.advance(1000);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 1, failed: 0 });
  assert.deepEqual((await h.confirmations()).map((c) => c.reservationId).sort(), ['RES-A', 'RES-B']);
  assert.deepEqual(h.store.pendingDeliveries(), []);
});

test('non-204 responses, timeouts and network errors keep the delivery pending, with capped backoff and no attempt limit', { timeout: 5000 }, async (t) => {
  const failures: Fetch[] = [
    async () => new Response('ok', { status: 200 }),
    async () => new Response(null, { status: 503 }),
    untilAborted,
    async () => { throw new TypeError('fetch failed'); },
  ];
  let calls = 0;
  const extraFailures = 20;
  const h = await harness(t, {
    timeoutMs: 20,
    fetch: (url, init) => {
      const step = calls++;
      if (step < failures.length) return failures[step](url, init);
      if (step < failures.length + extraFailures) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });
  assert.equal((await h.api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  const [delivery] = h.store.pendingDeliveries();

  for (let i = 0; i < failures.length + extraFailures; i++) {
    assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 0, failed: 1 }, `attempt ${i + 1}`);
    assert.deepEqual(h.store.pendingDeliveries(), [delivery]);
    const last = h.attempts.at(-1);
    assert(last?.outcome === 'failed');
    h.advance(last.retryInMs);
  }
  const failed = h.attempts.filter((a) => a.outcome === 'failed');
  assert.deepEqual(failed.slice(0, 5).map((a) => a.retryInMs), [1000, 2000, 4000, 4000, 4000]);
  assert(failed.every((a) => a.retryInMs <= 4000));
  assert.equal((failed[2].error as Error).name, 'TimeoutError', 'a hung attempt is aborted by the timeout');

  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 1, failed: 0 });
  assert.deepEqual(h.store.pendingDeliveries(), []);
  assert(h.sentKeys.every((key) => key === delivery.id));
});

test('worker cycles do not overlap', async (t) => {
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness(t, {
    fetch: async (_url, init) => {
      calls++;
      await heldOpen(held, init);
      return new Response(null, { status: 204 });
    },
  });
  assert.equal((await h.api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);

  const first = h.worker.runCycle();
  const second = h.worker.runCycle();
  assert.equal(first, second, 'a cycle requested while one is running joins it');
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await first, { attempted: 1, delivered: 1, failed: 0 });
  assert.equal(calls, 1);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 0, delivered: 0, failed: 0 });
});

test('if completing the delivery cannot be saved, it stays pending and the retry adds no second confirmation', async (t) => {
  const { fs, failRenames } = failingRenames();
  const h = await harness(t, { storeFs: fs });
  assert.equal((await h.api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  const [delivery] = h.store.pendingDeliveries();

  failRenames.count = 1;
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 0, failed: 1 });
  assert.equal((await h.confirmations()).length, 1, 'the receiver persisted and acknowledged it');
  assert.deepEqual(h.store.pendingDeliveries(), [delivery]);
  assert.deepEqual((await BookingStore.open({ dataDir: h.dataDir })).pendingDeliveries(), [delivery]);

  h.advance(1000);
  assert.deepEqual(await h.worker.runCycle(), { attempted: 1, delivered: 1, failed: 0 });
  assert.equal((await h.confirmations()).length, 1);
  assert.deepEqual(h.store.pendingDeliveries(), []);
  assert.deepEqual(h.sentKeys, [delivery.id, delivery.id]);
});

test('completing an already completed delivery does not write the snapshot again', async (t) => {
  const calls: string[] = [];
  const fs: SnapshotFs = {
    ...fsp,
    writeFile: (...args: Parameters<SnapshotFs['writeFile']>) => { calls.push('writeFile'); return fsp.writeFile(...args); },
    rename: (from, to) => { calls.push('rename'); return fsp.rename(from, to); },
  };
  const store = await BookingStore.open({ dataDir: await tempDataDir(t), fs });
  await store.create({ reservationId: 'RES-1', guestContact: guest });
  const [{ id }] = store.pendingDeliveries();

  calls.length = 0;
  await store.completeDelivery(id);
  assert.deepEqual(calls, ['writeFile', 'rename'], 'the completion is saved');
  assert.deepEqual(store.pendingDeliveries(), []);

  await store.completeDelivery(id);
  assert.deepEqual(calls, ['writeFile', 'rename'], 'the repeated call writes nothing');
});

test('the receiver persists before answering 204 and acknowledges a repeated delivery ID without a second confirmation', async (t) => {
  const inboxDir = await tempDataDir(t);
  const { fs, failRenames } = failingRenames();
  const inbox = await GuestInbox.open({ dataDir: inboxDir, fs });
  const api = await listen(t, createApp({ guest: { inbox, controls: { offline: false, dropNextAck: false } } }));
  const deliver = (key: string | undefined, body: unknown) => api.request('/guest/inbox', {
    method: 'POST',
    headers: key === undefined ? json : { ...json, 'idempotency-key': key },
    body: JSON.stringify(body),
  });
  const message = { reservationId: 'RES-1', code: 'AAAAA' };

  failRenames.count = 1;
  assert.equal((await deliver('delivery-1', message)).status, 500, 'no 204 when the inbox write fails');
  assert.deepEqual((await api.get('/guest/inbox')).json.confirmations, []);

  assert.equal((await deliver('delivery-1', message)).status, 204);
  assert.equal((await deliver('delivery-1', message)).status, 204);
  const confirmations = (await api.get('/guest/inbox')).json.confirmations;
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].deliveryId, 'delivery-1');
  assert.deepEqual((await GuestInbox.open({ dataDir: inboxDir })).list(), confirmations);

  assert.equal((await deliver(undefined, message)).status, 400, 'idempotency key required');
  assert.equal((await deliver('delivery-2', { reservationId: 'RES-2' })).status, 400);
  assert.equal((await api.get('/guest/inbox')).json.confirmations.length, 1);
});

test('the server starts the worker: POST returns while the receiver is offline, and delivery completes once it is back', { timeout: 10_000 }, async (t) => {
  let close = async () => {};
  t.after(() => close());
  const dataDir = await tempDataDir(t);
  const attempts: DeliveryAttempt[] = [];
  const server = await startServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    worker: { pollIntervalMs: 10, initialDelayMs: 10, maxDelayMs: 50, onAttempt: (a) => attempts.push(a) },
  });
  close = server.close;
  const call = (path: string, method: string, body?: unknown) =>
    fetch(`${server.url}${path}`, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });

  assert.equal((await call('/guest/controls', 'PUT', { offline: true })).status, 200);
  assert.equal((await call('/bookings', 'POST', { reservationId: 'RES-1', guestContact: guest })).status, 201);
  assert.equal(server.bookings.pendingDeliveries().length, 1);

  await waitFor(() => attempts.some((a) => a.outcome === 'failed'));
  assert.deepEqual((await (await call('/guest/inbox', 'GET')).json()).confirmations, []);
  assert.equal(server.bookings.pendingDeliveries().length, 1);

  assert.equal((await call('/guest/controls', 'PUT', { offline: false })).status, 200);
  await waitFor(() => server.bookings.pendingDeliveries().length === 0);
  const { confirmations } = await (await call('/guest/inbox', 'GET')).json();
  assert.deepEqual(confirmations.map((c: { reservationId: string }) => c.reservationId), ['RES-1']);
});
