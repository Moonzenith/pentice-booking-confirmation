import { fileURLToPath } from 'node:url';
import { startServer } from './start.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('../../data/', import.meta.url));

await startServer({ dataDir, host, port });
console.log(`Booking demo listening on ${host}:${port}`);
