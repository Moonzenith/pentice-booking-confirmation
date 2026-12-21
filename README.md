# Booking Confirmation Delivery

> Local scaffold. The booking and delivery flows are not implemented yet.

## HOW TO RUN

Use Node 26 (see `.nvmrc`), then `npm ci` and `npm run dev`. Open <http://127.0.0.1:3000>. Run `npm test` and `npm run typecheck`.

Optional: `docker compose up --build`.

## ASSUMPTIONS

Synthetic data only; one app instance and a local simulated guest.

## NOT BUILT

Booking API, durable delivery, guest simulation and UI behavior are pending.

## AI LOG

ChatGPT helped reason about ACK loss and delivery deduplication, and generated the initial scaffold, plan and smoke tests.

## TIME SPENT

Record the actual time before submission; do not exceed four hours.
