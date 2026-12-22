import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { BookingStore, type SnapshotFs } from '../src/booking-store.ts';
import { DeliveryWorker, type Fetch } from '../src/delivery-worker.ts';
import { GuestInbox } from '../src/guest-receiver.ts';
import { listen, scriptedCodes, tempDataDir } from './helpers.ts';

const CODE = 'K7Q2M';
const oldEmail = { channel: 'email', guestContact: 'old@example.test' };
const newEmail = { channel: 'email', guestContact: 'new@example.test' };
const phone = { channel: 'sms', guestContact: '+12025550123' };
const json = { 'content-type': 'application/json' };

const delivered = { attempted: 1, delivered: 1, failed: 0 };
const failed = { attempted: 1, delivered: 0, failed: 1 };

/** A promise the test resolves by hand; opened at teardown so a failing test cannot hang. */
function gate(t: TestContext) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  t.after(open);
  return { open, opened };
}

/** Snapshot fs that can pause or fail the rename that commits the next save. */
function controlledFs(t: TestContext) {
  let next: (() => Promise<void>) | undefined;
  const fs: SnapshotFs = {
    ...fsp,
    rename: async (from, to) => {
      const step = next;
      next = undefined;
      await step?.();
      return fsp.rename(from, to);
    },
  };
  return {
    fs,
    holdNextSave() {
      const reached = gate(t);
      const release = gate(t);
      next = async () => { reached.open(); await release.opened; };
      return { reached: reached.opened, release: release.open };
    },
    failNextSave() {
      next = async () => { throw new Error('injected rename failure (test)'); };
    },
  };
}

interface BootOptions {
  dataDir?: string;
  codes?: string[];
  storeFs?: SnapshotFs;
  inboxFs?: SnapshotFs;
  fetch?: Fetch;
}

// Real local HTTP and files; the test runs each delivery cycle and advances the clock. Booting the same dataDir again is a restart.
async function boot(t: TestContext, options: BootOptions = {}) {
  let stopWorker = async () => {};
  t.after(() => stopWorker());
  const dataDir = options.dataDir ?? await tempDataDir(t);
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes(...(options.codes ?? [CODE])).next, fs: options.storeFs });
  const inbox = await GuestInbox.open({ dataDir, fs: options.inboxFs });
  const api = await listen(t, createApp({ bookings: store, guest: { inbox, controls: { offline: false, dropNextAck: false } } }));

  let now = 0;
  const send: Fetch = options.fetch ?? fetch;
  const sent: Array<{ deliveryId: string; code: string; channel: string; guestContact: string; contactVersion: number }> = [];
  const replies: number[] = [];
  const worker = new DeliveryWorker({
    store,
    endpoint: new URL('/guest/inbox', api.base),
    now: () => now,
    initialDelayMs: 1000,
    fetch: async (url, init) => {
      sent.push({ deliveryId: new Headers(init.headers).get('idempotency-key') ?? '', ...JSON.parse(String(init.body)) });
      const response = await send(url, init);
      replies.push(response.status);
      return response;
    },
  });
  stopWorker = () => worker.stop();

  const put = (path: string, body: unknown) => api.request(path, { method: 'PUT', headers: json, body: JSON.stringify(body) });
  return {
    dataDir, store, inbox, api, sent, replies,
    runCycle: () => worker.runCycle(),
    /** Makes every backed-off delivery due, then runs one cycle. */
    retry: () => { now += 60_000; return worker.runCycle(); },
    setControls: async (controls: { offline?: boolean; dropNextAck?: boolean }) => {
      assert.equal((await put('/guest/controls', controls)).status, 200);
    },
    book: async (contact: object, reservationId = 'RES-1') => {
      const reply = await api.post({ reservationId, ...contact });
      assert.equal(reply.status, 201);
      assert.deepEqual(reply.json, { reservationId }, 'the booking response has no code');
      const delivery = store.pendingDeliveries().find((d) => d.reservationId === reservationId);
      assert(delivery);
      return delivery;
    },
    updateContact: async (contact: object, reservationId = 'RES-1') => {
      const reply = await put(`/bookings/${reservationId}/contact`, contact);
      assert(!reply.text.includes(CODE), 'the contact-update response has no code');
      return { status: reply.status, body: reply.json };
    },
    /** Posts one attempt straight to the receiver, bypassing the worker. */
    deliver: ({ deliveryId, ...body }: { deliveryId: string; [field: string]: unknown }) => api.request('/guest/inbox', {
      method: 'POST',
      headers: { ...json, 'idempotency-key': deliveryId },
      body: JSON.stringify(body),
    }),
    /** What the guest sees, without the timestamp. */
    received: () => inbox.list().map(({ receivedAt, ...rest }) => rest),
    stop: async () => {
      await worker.stop();
      await api.close();
    },
  };
}

const readJson = async (dir: string, file: string) => JSON.parse(await fsp.readFile(join(dir, file), 'utf8'));
const updated = { status: 200, body: { reservationId: 'RES-1' } };
const alreadyAccepted = { status: 409, body: { error: 'already_accepted' } };

test('channel selection: each confirmation goes to its channel and contact, and email is the default', async (t) => {
  const app = await boot(t, { codes: ['AAAAA', 'BBBBB', 'CCCCC'] });
  const sms = await app.book({ channel: 'sms', guestContact: ' +12025550123 ' }, 'RES-SMS');
  const email = await app.book(newEmail, 'RES-EMAIL');
  const unspecified = await app.book({ guestContact: 'old@example.test' }, 'RES-DEFAULT');

  assert.deepEqual(await app.runCycle(), { attempted: 3, delivered: 3, failed: 0 });
  assert.deepEqual(app.received().sort((a, b) => a.code.localeCompare(b.code)), [
    { deliveryId: sms.id, reservationId: 'RES-SMS', code: 'AAAAA', ...phone, contactVersion: 1 },
    { deliveryId: email.id, reservationId: 'RES-EMAIL', code: 'BBBBB', ...newEmail, contactVersion: 1 },
    { deliveryId: unspecified.id, reservationId: 'RES-DEFAULT', code: 'CCCCC', ...oldEmail, contactVersion: 1 },
  ]);
});

test('contacts are validated for their channel, and an invalid or repeated update changes nothing', async (t) => {
  const app = await boot(t);
  const invalid: Array<[string, object]> = [
    ['unknown channel', { channel: 'push', guestContact: phone.guestContact }],
    ['null channel', { channel: null, guestContact: newEmail.guestContact }],
    ['email contact for SMS', { channel: 'sms', guestContact: newEmail.guestContact }],
    ['phone contact for email', { channel: 'email', guestContact: phone.guestContact }],
    ['phone without a country code', { channel: 'sms', guestContact: '2025550123' }],
    ['phone that is too long', { channel: 'sms', guestContact: '+1234567890123456' }],
    ['phone with letters', { channel: 'sms', guestContact: '+1202555CALL' }],
    ['non-string contact', { channel: 'sms', guestContact: 12025550123 }],
    ['missing contact', { channel: 'sms' }],
    ['unknown field', { ...phone, contactVersion: 9 }],
  ];
  for (const [name, contact] of invalid) {
    assert.equal((await app.api.post({ reservationId: 'RES-1', ...contact })).status, 400, `booking: ${name}`);
  }
  assert.deepEqual(await fsp.readdir(app.dataDir), [], 'no invalid booking was saved');

  await app.book(oldEmail);
  const before = await readJson(app.dataDir, 'bookings.json');
  for (const [name, contact] of [...invalid, ['missing channel', { guestContact: newEmail.guestContact }] as const]) {
    const reply = await app.updateContact(contact);
    assert.equal(reply.status, 400, `update: ${name}`);
    assert.equal(reply.body.error, 'invalid_request', name);
  }
  assert.equal((await app.updateContact(phone, 'RES-UNKNOWN')).status, 404);
  assert.deepEqual(await app.updateContact({ channel: 'email', guestContact: ' OLD@example.test ' }), updated, 'same contact once normalized');
  assert.deepEqual(await readJson(app.dataDir, 'bookings.json'), before, 'still version 1');
});

test('repeating the original booking after a contact change conflicts instead of restoring the old contact', async (t) => {
  const app = await boot(t);
  const delivery = await app.book(oldEmail);
  assert.deepEqual(await app.updateContact(phone), updated);

  assert.equal((await app.api.post({ reservationId: 'RES-1', ...oldEmail })).status, 409);
  assert.equal((await app.api.post({ reservationId: 'RES-1', ...phone })).status, 200);
  assert.deepEqual(app.store.pendingDeliveries(), [delivery]);
  assert.deepEqual(await app.runCycle(), delivered);
  assert.deepEqual(app.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...phone, contactVersion: 2 }]);
});

test('offline contact change survives a restart and is delivered once, with the original code and delivery ID', async (t) => {
  const first = await boot(t);
  await first.setControls({ offline: true });
  const delivery = await first.book(oldEmail);
  assert.deepEqual(await first.runCycle(), failed);
  const [before] = (await readJson(first.dataDir, 'bookings.json')).bookings;
  assert.deepEqual(await first.updateContact(phone), updated);
  await first.stop();

  assert.deepEqual(await readJson(first.dataDir, 'bookings.json'), {
    version: 1,
    bookings: [{ ...before, ...phone, contactVersion: 2 }],
    deliveries: [delivery],
  }, 'only the contact and its version changed');
  assert.deepEqual(await fsp.readdir(first.dataDir), ['bookings.json'], 'the guest received nothing');

  const second = await boot(t, { dataDir: first.dataDir });
  assert.deepEqual(await second.runCycle(), delivered);
  assert.deepEqual(second.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...phone, contactVersion: 2 }]);
  assert.deepEqual(second.store.pendingDeliveries(), []);
});

for (const [name, changes, final] of [
  ['the update wins: a stale attempt that arrives after it is rejected', [phone], { ...phone, contactVersion: 2 }],
  ['ABA: a stale attempt is rejected even after the contact changes back to the same value', [phone, oldEmail], { ...oldEmail, contactVersion: 3 }],
] as const) {
  test(`race, ${name}`, { timeout: 5000 }, async (t) => {
    const sending = gate(t);
    const network = gate(t);
    let calls = 0;
    const app = await boot(t, {
      fetch: async (url, init) => {
        if (calls++ === 0) {
          sending.open();
          await network.opened; // sent, but not yet at the receiver
        }
        return fetch(url, init);
      },
    });
    const delivery = await app.book(oldEmail);

    const cycle = app.runCycle();
    await sending.opened;
    for (const change of changes) assert.deepEqual(await app.updateContact(change), updated);
    network.open();
    assert.deepEqual(await cycle, failed);
    assert.deepEqual(app.replies, [409]);
    assert.deepEqual(app.received(), [], 'nothing went to the old contact');
    assert.deepEqual(app.store.pendingDeliveries(), [delivery]);
    assert.equal((await BookingStore.open({ dataDir: app.dataDir })).findByReservation('RES-1')?.contactVersion, final.contactVersion, 'version on disk');

    assert.deepEqual(await app.retry(), delivered);
    assert.deepEqual(app.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...final }]);
    assert.deepEqual(app.sent.map((s) => [s.deliveryId, s.contactVersion]), [[delivery.id, 1], [delivery.id, final.contactVersion]]);
  });
}

test('race, the update is being saved when an attempt with the old contact arrives: the attempt waits, then is rejected', { timeout: 5000 }, async (t) => {
  const disk = controlledFs(t);
  const app = await boot(t, { storeFs: disk.fs });
  const delivery = await app.book(oldEmail);
  const arrived = gate(t);
  const record = app.inbox.record.bind(app.inbox);
  app.inbox.record = (...args) => { arrived.open(); return record(...args); };

  const save = disk.holdNextSave();
  const update = app.updateContact(phone);
  await save.reached;
  const cycle = app.runCycle();
  await arrived.opened;
  save.release();

  assert.deepEqual(await update, updated);
  assert.deepEqual(await cycle, failed);
  assert.deepEqual(app.sent.map((s) => s.contactVersion), [1], 'the attempt carried the old contact');
  assert.deepEqual(app.replies, [409]);
  assert.deepEqual(app.received(), []);

  assert.deepEqual(await app.retry(), delivered);
  assert.deepEqual(app.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...phone, contactVersion: 2 }]);
});

test('race, the acceptance wins: an update that arrives while it is being saved waits, then is refused', { timeout: 5000 }, async (t) => {
  const disk = controlledFs(t);
  const app = await boot(t, { inboxFs: disk.fs });
  const delivery = await app.book(oldEmail);
  const arrived = gate(t);
  const unlessAccepted = app.inbox.unlessAccepted.bind(app.inbox);
  app.inbox.unlessAccepted = (...args) => { arrived.open(); return unlessAccepted(...args); };

  const save = disk.holdNextSave();
  const cycle = app.runCycle();
  await save.reached;
  const update = app.updateContact(phone);
  await arrived.opened;
  save.release();

  assert.deepEqual(await update, alreadyAccepted);
  assert.deepEqual(await cycle, delivered);
  assert.deepEqual(app.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...oldEmail, contactVersion: 1 }]);
  assert.equal(app.store.findByReservation('RES-1')?.guestContact, oldEmail.guestContact);
  assert.equal(app.store.findByReservation('RES-1')?.contactVersion, 1);
});

test('accepted, ACK lost, restart: the contact can no longer change and retries only acknowledge the original confirmation', async (t) => {
  const first = await boot(t);
  await first.setControls({ dropNextAck: true });
  const delivery = await first.book(phone);
  assert.deepEqual(await first.runCycle(), failed, 'the sender saw no ACK');
  assert.deepEqual(first.store.pendingDeliveries(), [delivery]);
  assert.deepEqual(await first.updateContact(newEmail), alreadyAccepted, 'accepted, although the sender does not know');
  const accepted = await readJson(first.dataDir, 'guest-inbox.json');
  const bookings = await readJson(first.dataDir, 'bookings.json');
  await first.stop();

  const second = await boot(t, { dataDir: first.dataDir });
  assert.deepEqual(await second.updateContact(newEmail), alreadyAccepted, 'still refused after the restart, before any retry');
  assert.deepEqual(await second.runCycle(), delivered);
  assert.deepEqual(second.replies, [204]);
  const sent = { deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...phone, contactVersion: 1 };
  assert.deepEqual([...first.sent, ...second.sent], [sent, sent], 'the retry is identical');
  assert.deepEqual(second.received(), [sent]);
  assert.deepEqual(await readJson(first.dataDir, 'guest-inbox.json'), accepted, 'one confirmation, including the original receivedAt');
  assert.deepEqual(await readJson(first.dataDir, 'bookings.json'), { ...bookings, deliveries: [] });

  assert.deepEqual(await second.updateContact(newEmail), alreadyAccepted, 'and after the ACK');
  assert.deepEqual(await second.retry(), { attempted: 0, delivered: 0, failed: 0 });
});

test('the receiver checks for an accepted delivery ID before the contact version', async (t) => {
  const app = await boot(t);
  const { id: deliveryId } = await app.book(oldEmail);
  assert.deepEqual(await app.updateContact(phone), updated);
  const stale = { deliveryId, reservationId: 'RES-1', code: CODE, ...oldEmail, contactVersion: 1 };

  const early = await app.deliver(stale);
  assert.equal(early.status, 409);
  assert.deepEqual(early.json, { error: 'superseded' });
  assert.deepEqual(app.inbox.list(), []);

  assert.equal((await app.deliver({ ...stale, ...phone, contactVersion: 2 })).status, 204);
  const accepted = app.inbox.list();
  assert.equal(app.store.pendingDeliveries().length, 1, 'the sender has not seen an ACK');
  assert.equal((await app.deliver(stale)).status, 204, 'acknowledged only');
  assert.deepEqual(app.inbox.list(), accepted);
});

test('a first attempt whose data does not match the pending booking is rejected, even with the current contact version', async (t) => {
  const app = await boot(t, { codes: [CODE, 'BBBBB'] });
  const delivery = await app.book(oldEmail);
  const other = await app.book(newEmail, 'RES-2');
  assert.deepEqual(await app.updateContact(phone), updated);
  const matching = { deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...phone, contactVersion: 2 };
  const mismatches: Array<[string, object]> = [
    ['unknown delivery ID', { deliveryId: 'unknown-delivery' }],
    ["another booking's delivery ID", { deliveryId: other.id }],
    ["another booking's reservation ID", { reservationId: 'RES-2' }],
    ["another booking's code", { code: 'BBBBB' }],
    ['wrong channel', { channel: 'email' }],
    ['wrong contact', { guestContact: '+12025550199' }],
    ['old contact labelled with the current version', oldEmail],
    ['version that does not exist yet', { contactVersion: 3 }],
    ['no channel, contact or version', { channel: undefined, guestContact: undefined, contactVersion: undefined }],
  ];

  const before = await readJson(app.dataDir, 'bookings.json');
  for (const [name, change] of mismatches) {
    const reply = await app.deliver({ ...matching, ...change });
    assert.equal(reply.status, 409, name);
    assert.deepEqual(reply.json, { error: 'delivery_mismatch' }, name);
  }
  assert.equal((await app.deliver({ ...matching, contactVersion: 0 })).status, 400, 'malformed version');
  assert.deepEqual(app.inbox.list(), []);
  assert.deepEqual(await fsp.readdir(app.dataDir), ['bookings.json'], 'the inbox was never written');
  assert.deepEqual(app.store.pendingDeliveries(), [delivery, other]);
  assert.deepEqual(await readJson(app.dataDir, 'bookings.json'), before);

  assert.deepEqual(await app.runCycle(), { attempted: 2, delivered: 2, failed: 0 }, 'the real attempts still match');
  const accepted = await readJson(app.dataDir, 'guest-inbox.json');
  assert.deepEqual(app.received().find((c) => c.deliveryId === delivery.id), matching);
  for (const [name, change] of mismatches.slice(2)) {
    assert.equal((await app.deliver({ ...matching, ...change })).status, 204, `accepted ID, acknowledged only: ${name}`);
  }
  assert.deepEqual(await readJson(app.dataDir, 'guest-inbox.json'), accepted);
});

test('a contact change that cannot be saved returns 500 and the old contact stays current', async (t) => {
  const disk = controlledFs(t);
  const app = await boot(t, { storeFs: disk.fs });
  const delivery = await app.book(oldEmail);

  disk.failNextSave();
  assert.equal((await app.updateContact(phone)).status, 500);
  assert.deepEqual(await app.runCycle(), delivered);
  assert.deepEqual(app.received(), [{ deliveryId: delivery.id, reservationId: 'RES-1', code: CODE, ...oldEmail, contactVersion: 1 }]);
});

test('files saved before channels existed load as version 1 email bookings; invalid channels and versions are refused', async (t) => {
  const dataDir = await tempDataDir(t);
  const at = '2026-01-01T00:00:00.000Z';
  const booking = (n: number) => ({ reservationId: `RES-${n}`, guestContact: 'old@example.test', code: `AAAA${n}`, createdAt: at });
  const pending = (n: number) => ({ id: `delivery-${n}`, reservationId: `RES-${n}`, status: 'pending', createdAt: at });
  // RES-1 was never accepted. RES-2 was accepted, but its ACK was lost.
  const bookings = { version: 1, bookings: [booking(1), booking(2)], deliveries: [pending(1), pending(2)] };
  const legacyEntry = { deliveryId: 'delivery-2', reservationId: 'RES-2', code: 'AAAA2', receivedAt: at };
  await fsp.writeFile(join(dataDir, 'bookings.json'), JSON.stringify(bookings));
  await fsp.writeFile(join(dataDir, 'guest-inbox.json'), JSON.stringify({ version: 1, confirmations: [legacyEntry] }));

  const app = await boot(t, { dataDir });
  assert.equal((await app.api.post({ reservationId: 'RES-1', guestContact: 'old@example.test' })).status, 200, 'same booking as before');
  assert.deepEqual(await app.updateContact(phone), updated);
  assert.deepEqual(await app.updateContact(phone, 'RES-2'), alreadyAccepted);
  assert.deepEqual(await app.runCycle(), { attempted: 2, delivered: 2, failed: 0 });
  const [first, second] = (await readJson(dataDir, 'guest-inbox.json')).confirmations;
  assert.deepEqual(first, legacyEntry);
  assert.deepEqual({ ...second, receivedAt: at }, { deliveryId: 'delivery-1', reservationId: 'RES-1', code: 'AAAA1', ...phone, contactVersion: 2, receivedAt: at });

  for (const bad of [{ channel: 'push' }, { contactVersion: 0 }, { contactVersion: 1.5 }, { contactVersion: '1' }]) {
    const otherDir = await tempDataDir(t);
    await fsp.writeFile(join(otherDir, 'bookings.json'), JSON.stringify({ ...bookings, bookings: [{ ...booking(1), ...bad }], deliveries: [] }));
    await assert.rejects(BookingStore.open({ dataDir: otherDir }), /invalid booking record/, JSON.stringify(bad));
  }
});
