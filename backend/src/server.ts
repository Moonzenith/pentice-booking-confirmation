import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { BookingStore } from './booking-store.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('../../data/', import.meta.url));

const bookings = await BookingStore.open({ dataDir });
createApp({ bookings }).listen(port, host, () => console.log(`Booking demo listening on ${host}:${port}`));
