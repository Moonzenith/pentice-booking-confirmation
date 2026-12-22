import express, { type ErrorRequestHandler } from 'express';
import { CODE_PATTERN, type BookingRequest, type BookingStore, type Channel, type Contact } from './booking-store.ts';
import type { GuestInbox } from './guest-receiver.ts';
import { isRecord } from './json-file.ts';

const RESERVATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+[1-9]\d{6,14}$/;
const MAX_CONTACT_LENGTH = 254;

type ParseResult<T> = { ok: true; request: T } | { ok: false; issues: string[] };

export function parseBookingRequest(body: unknown): ParseResult<BookingRequest> {
  if (!isRecord(body)) return { ok: false, issues: ['body must be a JSON object'] };
  const issues = unknownFieldIssues(body, ['reservationId', 'channel', 'guestContact']);

  const reservationId = typeof body.reservationId === 'string' ? body.reservationId.trim() : '';
  if (!RESERVATION_ID.test(reservationId)) {
    issues.push('reservationId must be 1-64 letters, digits, "-" or "_", starting with a letter or digit');
  }
  // Requests without a channel are email bookings.
  const contact = parseContact(body.channel === undefined ? 'email' : body.channel, body.guestContact, issues);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, request: { reservationId, ...contact } };
}

/** Unlike a booking, an update must name the channel. */
function parseContactUpdate(body: unknown): ParseResult<Contact> {
  if (!isRecord(body)) return { ok: false, issues: ['body must be a JSON object'] };
  const issues = unknownFieldIssues(body, ['channel', 'guestContact']);
  const contact = parseContact(body.channel, body.guestContact, issues);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, request: contact };
}

function unknownFieldIssues(body: Record<string, unknown>, accepted: string[]): string[] {
  return Object.keys(body).every((key) => accepted.includes(key)) ? [] : [`only ${accepted.join(', ')} are accepted`];
}

/** Normalizes the contact; the result is valid only if nothing was added to `issues`. */
function parseContact(channel: unknown, value: unknown, issues: string[]): Contact {
  const guestContact = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (channel === 'email') {
    if (guestContact.length > MAX_CONTACT_LENGTH || !EMAIL.test(guestContact)) {
      issues.push(`guestContact must be an email address of at most ${MAX_CONTACT_LENGTH} characters`);
    }
  } else if (channel === 'sms') {
    if (!PHONE.test(guestContact)) issues.push('guestContact must be a phone number in international format, such as +12025550123');
  } else {
    issues.push('channel must be "sms" or "email"');
  }
  return { channel: channel as Channel, guestContact };
}

/** The contact route needs the inbox, which decides whether a contact can still change. */
export function bookingRoutes(store: BookingStore, inbox?: GuestInbox) {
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
    // The code is delivered out of band.
    res.status(result.outcome === 'created' ? 201 : 200).json({ reservationId: result.booking.reservationId });
  });

  if (inbox) {
    router.put('/bookings/:reservationId/contact', express.json({ limit: '10kb' }), async (req, res) => {
      const parsed = parseContactUpdate(req.body);
      if (!parsed.ok) {
        res.status(400).json({ error: 'invalid_request', issues: parsed.issues });
        return;
      }
      const { reservationId } = req.params;
      if (!store.findByReservation(reservationId)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      // No pending delivery means it was accepted and acknowledged.
      const delivery = store.pendingDeliveries().find((item) => item.reservationId === reservationId);
      const updated = delivery !== undefined
        && await inbox.unlessAccepted(delivery.id, () => store.updateContact(delivery.id, parsed.request));
      if (!updated) {
        res.status(409).json({ error: 'already_accepted' });
        return;
      }
      res.json({ reservationId });
    });
  }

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
    // The code is not authorization; omit guest contact details.
    res.json({ reservationId: booking.reservationId, code: booking.code, createdAt: booking.createdAt });
  });

  router.use(handleErrors);
  return router;
}

export const handleErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  const status: unknown = error?.status ?? error?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'invalid_request', issues: [status === 413 ? 'request body is too large' : 'request body must be valid JSON'] });
    return;
  }
  console.error(error);
  res.status(500).json({ error: 'internal_error' });
};
