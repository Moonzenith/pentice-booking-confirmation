import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Express } from 'express';

/** Test-only code generator: hands out the given codes in order and records each call. */
export function scriptedCodes(...codes: string[]) {
  const calls: string[] = [];
  const next = () => {
    const code = codes[calls.length];
    if (code === undefined) throw new Error('scripted code generator exhausted');
    calls.push(code);
    return code;
  };
  return { next, calls };
}

export async function tempDataDir(t: TestContext) {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'pentice-bookings-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

export interface Reply {
  status: number;
  text: string;
  json: any;
}

/** Serves the app on an ephemeral local port for the duration of the test. */
export async function listen(t: TestContext, app: Express) {
  const server = app.listen(0, '127.0.0.1');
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
  return { base, request, post, get: (path: string) => request(path), close };
}

/** Polls a condition for tests that run the real timer loop; fails instead of hanging. */
export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
