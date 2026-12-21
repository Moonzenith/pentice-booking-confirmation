import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DeliveryAttempt } from '../src/delivery-worker.ts';
import { startServer, type StartOptions } from '../src/start.ts';
import { tempDataDir, waitFor } from './helpers.ts';

// These tests restart the app inside one Node process: close() the running instance, then call
// startServer() again on the same files. Nothing in memory is carried over, but this is an orderly
// stop, not a killed process or a power loss.

const BOOKINGS = 'bookings.json';
const INBOX = 'guest-inbox.json';

/**
 * Worker options for the instance that gets stopped. Its clock is frozen, so after one failed
 * attempt the retry never comes due and cannot race the shutdown.
 */
const oneAttemptOnly: StartOptions['worker'] = { now: () => 0, pollIntervalMs: 10 };

/** Starts app instances on one data directory, exposing only HTTP and observed attempts. */
async function restartable(t: TestContext) {
  // Teardown hooks run in registration order: stop the apps before removing their files.
  const running = new Set<() => Promise<void>>();
  t.after(async () => {
    for (const stop of running) await stop();
  });
  const dataDir = await tempDataDir(t);

  const start = async (worker: StartOptions['worker'] = {}) => {
    const attempts: DeliveryAttempt[] = [];
    const sentKeys: string[] = [];
    const server = await startServer({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      worker: {
        ...worker,
        onAttempt: (attempt) => attempts.push(attempt),
        fetch: (url, init) => {
          sentKeys.push(new Headers(init.headers).get('idempotency-key') ?? '');
          return fetch(url, init);
        },
      },
    });
    const close = async () => {
      running.delete(close);
      await server.close();
    };
    running.add(close);

    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${server.url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as any };
    };
    return {
      attempts, sentKeys, call,
      /** Stops the app and checks that it is really gone before anything reads its files. */
      stop: async () => {
        await close();
        await assert.rejects(fetch(`${server.url}/healthz`), 'the stopped app no longer answers');
      },
    };
  };

  /** The raw files, parsed without going through a store. */
  const readBookings = async () => JSON.parse(await readFile(join(dataDir, BOOKINGS), 'utf8'));
  const readInbox = async () => JSON.parse(await readFile(join(dataDir, INBOX), 'utf8'));
  return { dataDir, start, readBookings, readInbox };
}

test('restart with a pending delivery: a fresh app delivers it automatically with the original ID and code', { timeout: 10_000 }, async (t) => {
  const { dataDir, start, readBookings, readInbox } = await restartable(t);

  const first = await start(oneAttemptOnly);
  assert.equal((await first.call('PUT', '/guest/controls', { offline: true })).status, 200);
  assert.equal((await first.call('POST', '/bookings', { reservationId: 'RES-1', guestContact: 'guest@example.test' })).status, 201);
  await waitFor(() => first.attempts.length > 0);
  assert.equal(first.attempts[0].outcome, 'failed');
  assert.deepEqual((await first.call('GET', '/guest/inbox')).json.confirmations, []);
  await first.stop();

  // While nothing is running: the delivery is pending on disk and the guest has no confirmation.
  const before = await readBookings();
  assert.equal(before.bookings.length, 1);
  assert.equal(before.deliveries.length, 1);
  const [{ code }] = before.bookings;
  const [{ id: deliveryId }] = before.deliveries;
  assert.deepEqual(await readdir(dataDir), [BOOKINGS], 'the guest inbox was never written');

  const second = await start();
  assert.deepEqual((await second.call('GET', '/guest/controls')).json, { offline: false, dropNextAck: false }, 'controls are not carried over');
  await waitFor(() => second.attempts.length > 0);
  assert.deepEqual(second.attempts, [{ deliveryId, reservationId: 'RES-1', outcome: 'delivered' }]);
  assert.deepEqual(second.sentKeys, [deliveryId]);

  const { confirmations } = (await second.call('GET', '/guest/inbox')).json;
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].deliveryId, deliveryId);
  assert.equal(confirmations[0].code, code);
  assert.equal((await second.call('GET', `/${code}`)).json.reservationId, 'RES-1');
  await second.stop();

  assert.deepEqual(await readBookings(), { ...before, deliveries: [] }, 'completion saved, booking unchanged');
  assert.deepEqual((await readInbox()).confirmations, confirmations);
});

test('restart after the guest saved the confirmation but the ACK was lost: the retry adds nothing and clears the pending record', { timeout: 10_000 }, async (t) => {
  const { start, readBookings, readInbox } = await restartable(t);

  const first = await start(oneAttemptOnly);
  assert.equal((await first.call('PUT', '/guest/controls', { dropNextAck: true })).status, 200);
  assert.equal((await first.call('POST', '/bookings', { reservationId: 'RES-1', guestContact: 'guest@example.test' })).status, 201);
  await waitFor(() => first.attempts.length > 0);
  assert.equal(first.attempts[0].outcome, 'failed', 'the sender saw no ACK');
  await first.stop();

  // The window under test, confirmed on disk while nothing is running:
  // the guest has the confirmation and the sender still has the delivery pending.
  const before = await readBookings();
  const inboxBefore = await readInbox();
  assert.equal(before.deliveries.length, 1);
  assert.equal(inboxBefore.confirmations.length, 1);
  const [{ id: deliveryId }] = before.deliveries;
  assert.equal(inboxBefore.confirmations[0].deliveryId, deliveryId);
  assert.equal(inboxBefore.confirmations[0].code, before.bookings[0].code);

  const second = await start();
  await waitFor(() => second.attempts.length > 0);
  assert.deepEqual(second.attempts, [{ deliveryId, reservationId: 'RES-1', outcome: 'delivered' }]);
  assert.deepEqual(second.sentKeys, [deliveryId], 'retried with the original delivery ID');
  assert.deepEqual(
    (await second.call('GET', '/guest/inbox')).json.confirmations,
    inboxBefore.confirmations,
    'exactly the original confirmation, including receivedAt',
  );
  await second.stop();

  assert.deepEqual(await readInbox(), inboxBefore);
  assert.deepEqual(await readBookings(), { ...before, deliveries: [] }, 'pending record cleared on disk, booking unchanged');
});
