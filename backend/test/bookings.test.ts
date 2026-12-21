import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { BookingStore, type SnapshotFs } from '../src/booking-store.ts';

const SNAPSHOT = 'bookings.json';
const guest = 'guest@example.test';
const otherGuest = 'other@example.test';

/** Test-only code generator: hands out the given codes in order and records each call. */
function scriptedCodes(...codes: string[]) {
  const calls: string[] = [];
  const next = () => {
    const code = codes[calls.length];
    if (code === undefined) throw new Error('scripted code generator exhausted');
    calls.push(code);
    return code;
  };
  return { next, calls };
}

/** Delays every snapshot write so concurrent requests overlap while a mutation is in flight. */
function slowWrites(ms: number): SnapshotFs {
  return {
    ...fsp,
    writeFile: async (...args: Parameters<SnapshotFs['writeFile']>) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return fsp.writeFile(...args);
    },
  };
}

async function tempDataDir(t: TestContext) {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'pentice-bookings-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

interface Reply {
  status: number;
  text: string;
  json: any;
}

async function serve(t: TestContext, store: BookingStore) {
  const server = createApp({ bookings: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  t.after(close);
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  const request = async (path: string, init?: RequestInit): Promise<Reply> => {
    const res = await fetch(`${base}${path}`, init);
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : undefined;
    return { status: res.status, text, json };
  };
  const post = (body: unknown) => request('/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { request, post, get: (path: string) => request(path), close };
}

test('POST /bookings stores a booking and pending delivery, returns 201 without the code; GET /:code omits the contact', async (t) => {
  const dataDir = await tempDataDir(t);
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes('K7Q2M').next });
  const api = await serve(t, store);

  const created = await api.post({ reservationId: 'RES-1001', guestContact: guest });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json, { reservationId: 'RES-1001' });
  assert(!created.text.includes('K7Q2M'), 'POST response must not reveal the code');

  const deliveries = store.pendingDeliveries();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].reservationId, 'RES-1001');
  assert.equal(deliveries[0].status, 'pending');
  assert.equal(typeof deliveries[0].id, 'string');
  assert(deliveries[0].id.length > 0);
  assert.deepEqual(await fsp.readdir(dataDir), [SNAPSHOT], 'one snapshot, no leftover temp files');

  const found = await api.get('/K7Q2M');
  assert.equal(found.status, 200);
  assert.deepEqual(Object.keys(found.json).sort(), ['code', 'createdAt', 'reservationId']);
  assert.equal(found.json.reservationId, 'RES-1001');
  assert.equal(found.json.code, 'K7Q2M');
  assert(!Number.isNaN(Date.parse(found.json.createdAt)));
  assert(!found.text.includes(guest), 'GET response must not include the guest contact');

  const unknown = await api.get('/ZZZ99');
  assert.equal(unknown.status, 404);
});

test('bookings and pending deliveries survive a restart from the same data directory', async (t) => {
  const dataDir = await tempDataDir(t);
  const first = await BookingStore.open({ dataDir, generateCode: scriptedCodes('AAAAA').next });
  const before = await serve(t, first);
  assert.equal((await before.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  const deliveriesBefore = first.pendingDeliveries();
  await before.close();

  // The restarted process proposes the already-stored code first; it must be rejected.
  const codes = scriptedCodes('AAAAA', 'BBBBB');
  const second = await BookingStore.open({ dataDir, generateCode: codes.next });
  assert.deepEqual(second.pendingDeliveries(), deliveriesBefore);
  const after = await serve(t, second);

  const found = await after.get('/AAAAA');
  assert.equal(found.status, 200);
  assert.equal(found.json.reservationId, 'RES-1');

  const repeat = await after.post({ reservationId: 'RES-1', guestContact: guest });
  assert.equal(repeat.status, 200);
  assert.deepEqual(second.pendingDeliveries(), deliveriesBefore, 'same delivery, same stable ID');

  assert.equal((await after.post({ reservationId: 'RES-2', guestContact: guest })).status, 201);
  assert.deepEqual(codes.calls, ['AAAAA', 'BBBBB']);
  assert.equal((await after.get('/BBBBB')).json.reservationId, 'RES-2');
});

test('repeating the same normalized request returns 200 without a second booking or delivery', async (t) => {
  const dataDir = await tempDataDir(t);
  const codes = scriptedCodes('AAAAA');
  const store = await BookingStore.open({ dataDir, generateCode: codes.next });
  const api = await serve(t, store);

  assert.equal((await api.post({ reservationId: 'RES-1', guestContact: 'Guest@Example.TEST' })).status, 201);
  const [delivery] = store.pendingDeliveries();

  const repeat = await api.post({ reservationId: '  RES-1 ', guestContact: '  guest@example.test ' });
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.json, { reservationId: 'RES-1' });
  assert(!repeat.text.includes('AAAAA'));
  assert.deepEqual(codes.calls, ['AAAAA']);
  assert.deepEqual(store.pendingDeliveries(), [delivery]);

  const reopened = await BookingStore.open({ dataDir });
  assert.deepEqual(reopened.pendingDeliveries(), [delivery]);
});

test('reusing a reservation ID with different data returns 409 and keeps the original booking', async (t) => {
  const dataDir = await tempDataDir(t);
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes('AAAAA').next });
  const api = await serve(t, store);

  assert.equal((await api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  const conflict = await api.post({ reservationId: 'RES-1', guestContact: otherGuest });
  assert.equal(conflict.status, 409);
  assert(!conflict.text.includes('AAAAA'));

  assert.equal(store.findByCode('AAAAA')?.guestContact, guest);
  assert.equal(store.pendingDeliveries().length, 1);
  const reopened = await BookingStore.open({ dataDir });
  assert.equal(reopened.findByCode('AAAAA')?.guestContact, guest);
  assert.equal(reopened.pendingDeliveries().length, 1);
});

test('invalid input returns 400 and stores nothing', async (t) => {
  const dataDir = await tempDataDir(t);
  let generated = 0;
  const store = await BookingStore.open({ dataDir, generateCode: () => { generated++; return 'AAAAA'; } });
  const api = await serve(t, store);
  const json = (body: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const cases: Array<[string, RequestInit]> = [
    ['missing reservationId', json({ guestContact: guest })],
    ['missing guestContact', json({ reservationId: 'RES-1' })],
    ['blank reservationId', json({ reservationId: '   ', guestContact: guest })],
    ['non-string reservationId', json({ reservationId: 1001, guestContact: guest })],
    ['reservationId with unsupported characters', json({ reservationId: 'RES 1/2', guestContact: guest })],
    ['over-long reservationId', json({ reservationId: 'R'.repeat(65), guestContact: guest })],
    ['contact is not an email address', json({ reservationId: 'RES-1', guestContact: 'not-an-email' })],
    ['over-long contact', json({ reservationId: 'RES-1', guestContact: `${'a'.repeat(250)}@example.test` })],
    ['unknown field', json({ reservationId: 'RES-1', guestContact: guest, code: 'AAAAA' })],
    ['array body', json([{ reservationId: 'RES-1', guestContact: guest }])],
    ['malformed JSON', { headers: { 'content-type': 'application/json' }, body: '{"reservationId":' }],
    ['non-JSON content type', { headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ reservationId: 'RES-1', guestContact: guest }) }],
  ];
  for (const [name, init] of cases) {
    const res = await api.request('/bookings', { method: 'POST', ...init });
    assert.equal(res.status, 400, name);
    assert.equal(res.json?.error, 'invalid_request', name);
  }

  assert.equal(generated, 0);
  assert.deepEqual(store.pendingDeliveries(), []);
  assert.deepEqual(await fsp.readdir(dataDir), [], 'nothing written for invalid input');
});

test('concurrent bookings with a forced code collision receive distinct codes', async (t) => {
  const dataDir = await tempDataDir(t);
  const codes = scriptedCodes('AAAAA', 'AAAAA', 'BBBBB');
  const store = await BookingStore.open({ dataDir, generateCode: codes.next, fs: slowWrites(25) });
  const api = await serve(t, store);

  const replies = await Promise.all([
    api.post({ reservationId: 'RES-A', guestContact: guest }),
    api.post({ reservationId: 'RES-B', guestContact: otherGuest }),
  ]);
  assert.deepEqual(replies.map((r) => r.status), [201, 201]);
  assert.deepEqual(codes.calls, ['AAAAA', 'AAAAA', 'BBBBB'], 'second booking retried after the collision');

  const owners = await Promise.all(['/AAAAA', '/BBBBB'].map((path) => api.get(path)));
  assert.deepEqual(owners.map((r) => r.status), [200, 200]);
  assert.deepEqual(owners.map((r) => r.json.reservationId).sort(), ['RES-A', 'RES-B']);

  const deliveries = store.pendingDeliveries();
  assert.deepEqual(deliveries.map((d) => d.reservationId).sort(), ['RES-A', 'RES-B']);
  assert.notEqual(deliveries[0].id, deliveries[1].id);

  const reopened = await BookingStore.open({ dataDir });
  assert.deepEqual(
    ['AAAAA', 'BBBBB'].map((code) => reopened.findByCode(code)?.reservationId).sort(),
    ['RES-A', 'RES-B'],
  );
});

test('concurrent identical requests create exactly one booking and one delivery', async (t) => {
  const dataDir = await tempDataDir(t);
  const codes = scriptedCodes('AAAAA');
  const store = await BookingStore.open({ dataDir, generateCode: codes.next, fs: slowWrites(25) });
  const api = await serve(t, store);

  const replies = await Promise.all(Array.from({ length: 8 }, () => api.post({ reservationId: 'RES-1', guestContact: guest })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  assert.deepEqual(codes.calls, ['AAAAA']);
  assert.equal(store.pendingDeliveries().length, 1);
});

test('concurrent conflicting requests for one reservation: one 201, one 409', async (t) => {
  const dataDir = await tempDataDir(t);
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes('AAAAA').next, fs: slowWrites(25) });
  const api = await serve(t, store);

  const replies = await Promise.all([
    api.post({ reservationId: 'RES-1', guestContact: guest }),
    api.post({ reservationId: 'RES-1', guestContact: otherGuest }),
  ]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409]);
  assert.equal(store.pendingDeliveries().length, 1);
});

test('a failed snapshot write returns 500 and leaves no unsaved booking visible', async (t) => {
  const dataDir = await tempDataDir(t);
  let failRenames = 0;
  const fs: SnapshotFs = {
    ...fsp,
    rename: async (from, to) => {
      if (failRenames > 0) {
        failRenames--;
        throw new Error('injected rename failure (test)');
      }
      return fsp.rename(from, to);
    },
  };
  const store = await BookingStore.open({ dataDir, generateCode: scriptedCodes('AAAAA', 'BBBBB', 'CCCCC').next, fs });
  const api = await serve(t, store);
  assert.equal((await api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  const committed = store.pendingDeliveries();

  failRenames = 1;
  const failed = await api.post({ reservationId: 'RES-2', guestContact: guest });
  assert.equal(failed.status, 500);
  assert(!failed.text.includes('BBBBB'));
  assert.equal((await api.get('/BBBBB')).status, 404);
  assert.deepEqual(store.pendingDeliveries(), committed);
  assert.deepEqual(await fsp.readdir(dataDir), [SNAPSHOT], 'temp file removed after the failed write');

  const reopened = await BookingStore.open({ dataDir });
  assert.equal(reopened.findByCode('BBBBB'), undefined);
  assert.deepEqual(reopened.pendingDeliveries(), committed);

  // The failed attempt left nothing behind, so a retry is a fresh creation, not a duplicate.
  const retry = await api.post({ reservationId: 'RES-2', guestContact: guest });
  assert.equal(retry.status, 201);
  assert.equal((await api.get('/CCCCC')).json.reservationId, 'RES-2');
});

test('when no unique code can be found, POST returns 500 and saves nothing', async (t) => {
  const dataDir = await tempDataDir(t);
  let generated = 0;
  const store = await BookingStore.open({ dataDir, generateCode: () => { generated++; return 'AAAAA'; } });
  const api = await serve(t, store);

  assert.equal((await api.post({ reservationId: 'RES-1', guestContact: guest })).status, 201);
  assert.equal((await api.post({ reservationId: 'RES-2', guestContact: guest })).status, 500);
  assert(generated > 2, 'retried before giving up');
  assert.equal(store.pendingDeliveries().length, 1);
  assert.equal((await BookingStore.open({ dataDir })).pendingDeliveries().length, 1);
});

test('opening a corrupt snapshot fails instead of starting empty', async (t) => {
  const dataDir = await tempDataDir(t);
  const corrupt = '{"version":1,"bookings":[';
  await fsp.writeFile(join(dataDir, SNAPSHOT), corrupt);
  await assert.rejects(BookingStore.open({ dataDir }));
  assert.equal(await fsp.readFile(join(dataDir, SNAPSHOT), 'utf8'), corrupt);
});
