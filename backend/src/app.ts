import express from 'express';
import { fileURLToPath } from 'node:url';
import { bookingRoutes } from './booking-routes.ts';
import type { BookingStore } from './booking-store.ts';

const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));

export interface AppOptions {
  /** An opened store; server.ts always passes one. Without it only health and static files are served. */
  bookings?: BookingStore;
}

export function createApp({ bookings }: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.use(express.static(frontend));
  // After static files, so GET /:code never shadows a frontend asset.
  if (bookings) app.use(bookingRoutes(bookings));
  return app;
}
