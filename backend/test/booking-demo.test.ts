import assert from 'node:assert/strict';
import { test } from 'node:test';

// Stub browser APIs to control polling response order without a browser.

interface Part {
  textContent: string;
  children: unknown[];
}

interface Demo {
  shadowRoot: { querySelector(selector: string): Part };
  connectedCallback(): void;
  disconnectedCallback(): void;
}

interface HeldRequest {
  path: string;
  reply(body: unknown): void;
  fail(): void;
}

const newPart = () => ({
  textContent: '',
  children: [] as unknown[],
  addEventListener() {},
  append() {},
  replaceChildren(...children: unknown[]) { this.children = children; },
});

let BookingDemo!: new () => Demo;
let held: HeldRequest[] = [];

Object.assign(globalThis, {
  HTMLElement: class {
    shadowRoot: unknown = null;
    attachShadow() {
      const parts = new Map<string, Part>();
      this.shadowRoot = {
        append() {},
        querySelectorAll: () => [],
        querySelector(selector: string) {
          if (!parts.has(selector)) parts.set(selector, newPart());
          return parts.get(selector);
        },
      };
      return this.shadowRoot;
    }
  },
  CSSStyleSheet: class { replaceSync() {} },
  customElements: { define: (_name: string, element: new () => Demo) => { BookingDemo = element; } },
  document: { createElement: (tag: string) => tag === 'template' ? { content: { cloneNode() {} } } : newPart() },
  fetch: (target: URL | string) => target instanceof URL
    ? Promise.resolve(new Response('')) // the component's own HTML and CSS
    : new Promise((resolve, reject) => held.push({
      path: target,
      reply: (body) => resolve({ ok: true, status: 200, json: async () => body }),
      fail: () => reject(new TypeError('fetch failed')),
    })),
});
await import(new URL('../../frontend/src/booking-demo/booking-demo.js', import.meta.url).href);

function takePoll() {
  const poll = held;
  held = [];
  assert.deepEqual(poll.map((request) => request.path), ['/guest/inbox', '/guest/controls']);
  return poll;
}

async function answer([inbox, controls]: HeldRequest[], confirmations: unknown[]) {
  inbox.reply({ confirmations });
  controls.reply({ offline: false, dropNextAck: false });
  await new Promise((resolve) => setImmediate(resolve));
}

async function fail(poll: HeldRequest[]) {
  for (const request of poll) request.fail();
  await new Promise((resolve) => setImmediate(resolve));
}

const confirmation = { reservationId: 'RES-1', code: 'K7Q2M', receivedAt: '2026-01-01T00:00:00.000Z' };

for (const [late, settle] of [
  ['reply', (poll: HeldRequest[]) => answer(poll, [])],
  ['failure', fail],
] as const) {
  test(`a late ${late} from before a reconnect does not replace newer data or add a second polling loop`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    held = [];
    const demo = new BookingDemo();
    const inboxRows = () => demo.shadowRoot.querySelector('tbody').children.length;
    const problem = () => demo.shadowRoot.querySelector('#connection').textContent;

    demo.connectedCallback();
    const older = takePoll();
    demo.disconnectedCallback();
    demo.connectedCallback();
    await answer(takePoll(), [confirmation]);
    assert.equal(inboxRows(), 1);

    await settle(older);
    assert.equal(inboxRows(), 1, 'the confirmation stays visible');
    assert.equal(problem(), '', 'no error over an up-to-date inbox');

    t.mock.timers.tick(1000);
    const inFlight = takePoll(); // exactly one poll, so one loop

    demo.disconnectedCallback();
    await settle(inFlight);
    t.mock.timers.tick(1000);
    assert.deepEqual(held, [], 'disconnected during a poll: no more polling');

    demo.connectedCallback();
    await answer(takePoll(), [confirmation]);
    demo.disconnectedCallback();
    t.mock.timers.tick(1000);
    assert.deepEqual(held, [], 'disconnected between polls: no more polling');
  });
}
