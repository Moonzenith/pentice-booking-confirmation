import express, { type ErrorRequestHandler } from 'express';
import { CODE_PATTERN, type BookingRequest, type BookingStore } from './booking-store.ts';

const RESERVATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_CONTACT_LENGTH = 254;
const FIELDS = new Set(['reservationId', 'guestContact']);

type ParseResult = { ok: true; request: BookingRequest } | { ok: false; issues: string[] };

/** Validates and normalizes a POST body: both fields trimmed, contact lowercased, no other fields. */
export function parseBookingRequest(body: unknown): ParseResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, issues: ['body must be a JSON object'] };
  }
  const fields = body as Record<string, unknown>;
  const issues: string[] = [];
  if (Object.keys(fields).some((key) => !FIELDS.has(key))) issues.push('only reservationId and guestContact are accepted');

  const reservationId = typeof fields.reservationId === 'string' ? fields.reservationId.trim() : '';
  if (!RESERVATION_ID.test(reservationId)) {
    issues.push('reservationId must be 1-64 letters, digits, "-" or "_", starting with a letter or digit');
  }
  const guestContact = typeof fields.guestContact === 'string' ? fields.guestContact.trim().toLowerCase() : '';
  if (guestContact.length > MAX_CONTACT_LENGTH || !EMAIL.test(guestContact)) {
    issues.push(`guestContact must be an email address of at most ${MAX_CONTACT_LENGTH} characters`);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, request: { reservationId, guestContact } };
}

export function bookingRoutes(store: BookingStore) {
  const router = express.Router();

  router.post('/bookings', express.json({ limit: '10kb' }), async (req, res) => {
    const parsed = parseBookingRequest(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: 'invalid_request', issues: parsed.issues });
      return;
    }
    const result = await store.create(parsed.request);
    if (result.outcome === 'conflict') {
      res.status(409).json({ error: 'reservation_conflict' });
      return;
    }
    // Never include the code: the guest receives it only through delivery.
    res.status(result.outcome === 'created' ? 201 : 200).json({ reservationId: result.booking.reservationId });
  });

  router.get('/:code', (req, res, next) => {
    if (!CODE_PATTERN.test(req.params.code)) {
      next();
      return;
    }
    const booking = store.findByCode(req.params.code);
    if (!booking) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    // The code is a lookup key, not authorization: return synthetic booking details only, never the contact.
    res.json({ reservationId: booking.reservationId, code: booking.code, createdAt: booking.createdAt });
  });

  router.use(handleErrors);
  return router;
}

export const handleErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  // express.json() rejects unreadable bodies with a 4xx status (malformed JSON 400, oversized 413).
  const status: unknown = error?.status ?? error?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'invalid_request', issues: [status === 413 ? 'request body is too large' : 'request body must be valid JSON'] });
    return;
  }
  // Includes failed snapshot writes: nothing was committed, so the client must not see success.
  console.error(error);
  res.status(500).json({ error: 'internal_error' });
};
