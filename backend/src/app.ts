import express from 'express';
import { fileURLToPath } from 'node:url';
import { bookingRoutes } from './booking-routes.ts';
import type { BookingStore } from './booking-store.ts';
import { guestRoutes, type GuestInbox, type ReceiverControls } from './guest-receiver.ts';

const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));

export interface AppOptions {
  bookings?: BookingStore;
  guest?: { inbox: GuestInbox; controls: ReceiverControls };
}

export function createApp({ bookings, guest }: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.use(express.static(frontend));
  if (guest) app.use(guestRoutes(guest.inbox, guest.controls, bookings));
  // Serve assets before GET /:code.
  if (bookings) app.use(bookingRoutes(bookings, guest?.inbox));
  return app;
}
