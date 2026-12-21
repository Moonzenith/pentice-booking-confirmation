import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { BookingStore } from './booking-store.ts';
import { DeliveryWorker, type DeliveryAttempt, type DeliveryWorkerOptions } from './delivery-worker.ts';
import { GuestInbox, type ReceiverControls } from './guest-receiver.ts';

export interface StartOptions {
  dataDir: string;
  host: string;
  port: number;
  worker?: Omit<DeliveryWorkerOptions, 'store' | 'endpoint'>;
}

/** Opens both stores, serves the API and the simulated guest, then starts the delivery worker. */
export async function startServer({ dataDir, host, port, worker: workerOptions }: StartOptions) {
  const bookings = await BookingStore.open({ dataDir });
  const inbox = await GuestInbox.open({ dataDir });
  const controls: ReceiverControls = { offline: false, dropNextAck: false };
  const server = createApp({ bookings, guest: { inbox, controls } }).listen(port, host);
  await once(server, 'listening');
  const url = baseUrl(server.address() as AddressInfo);

  // The worker reaches the receiver over real HTTP, like any remote guest endpoint.
  const worker = new DeliveryWorker({ onAttempt: logAttempt, ...workerOptions, store: bookings, endpoint: new URL('/guest/inbox', url) });
  worker.start();

  return {
    url, bookings, inbox, controls, worker,
    async close() {
      await worker.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

/** Loopback URL for the bound address, so the worker can connect when listening on all interfaces. */
function baseUrl({ address, port }: AddressInfo) {
  const host = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '[::1]' : address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${port}`;
}

function logAttempt(attempt: DeliveryAttempt) {
  if (attempt.outcome === 'delivered') {
    console.log(`Delivered ${attempt.deliveryId} (${attempt.reservationId})`);
    return;
  }
  const { error } = attempt;
  const reason = error instanceof Error
    ? (error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message)
    : String(error);
  console.warn(`Delivery ${attempt.deliveryId} (${attempt.reservationId}) failed: ${reason}; attempt ${attempt.failures}, retrying in ${attempt.retryInMs} ms`);
}
