**Booking Confirmation Delivery**: a small local demo that stores a booking, then delivers its confirmation code to a simulated guest. If the guest is offline, or its acknowledgement (ACK) is lost, delivery is retried and the guest still sees exactly one confirmation. Each booking uses SMS or email, and its contact can change until the guest's receiver has saved the confirmation. Both channels are simulated: nothing is ever sent.

## HOW TO RUN

You need Node 26; tested with Node 26.15.0 and npm 11.21.3 on Linux. The commands are for bash or zsh.

```sh
npm ci
npm test
npm run typecheck
```

Start the app with an empty data directory:

```sh
export DATA_DIR="$(mktemp -d)"
npm start
```

Open <http://127.0.0.1:3000>. Switch the guest offline, create a booking, and confirm that the inbox stays empty. Turn on **Lose the next ACK**, bring the guest back online, and watch for one inbox entry. Click its code to look up the booking.

To change a contact, keep the guest offline after booking, choose another channel or contact, and click **Update contact**. Back online, the inbox shows the new contact under **Sent to**. Another update is then refused with `already_accepted`.

- To see a restart, press Ctrl+C and run `npm start` again in the same terminal. Reuse the same `DATA_DIR` to keep the data.
- To start over, repeat both commands.
- If port 3000 is busy, use `PORT=3001 npm start` and change `BASE` below.

**Offline recovery over HTTP.** If you already used the browser demo, stop the app, then rerun the startup commands with a fresh `DATA_DIR`. In a second terminal, take the guest offline and create a synthetic booking:

```sh
BASE=http://127.0.0.1:3000
JSON='content-type: application/json'
curl -sS -w '\n' -X PUT "$BASE/guest/controls" -H "$JSON" -d '{"offline":true}'
curl -sS -w '\nHTTP %{http_code}\n' -X POST "$BASE/bookings" -H "$JSON" -d '{"reservationId":"RES-1001","guestContact":"guest@example.test"}'
curl -sS -w '\n' "$BASE/guest/inbox"
```

The booking is accepted without waiting for the guest, the response has no code, and the inbox is empty:

```text
{"offline":true,"dropNextAck":false}
{"reservationId":"RES-1001"}
HTTP 201
{"confirmations":[]}
```

Bring the guest back online and wait for the next retry, which can take about 10 seconds:

```sh
curl -sS -w '\n' -X PUT "$BASE/guest/controls" -H "$JSON" -d '{"offline":false}'
for i in $(seq 15); do curl -sS "$BASE/guest/inbox" | grep -q RES-1001 && break; sleep 1; done
curl -sS -w '\n' "$BASE/guest/inbox"
```

The inbox now has one confirmation for `RES-1001`, with its code. Look the booking up by that code:

```sh
CODE=$(curl -sS "$BASE/guest/inbox" | node -p 'JSON.parse(fs.readFileSync(0, "utf8")).confirmations.find((c) => c.reservationId === "RES-1001").code')
curl -sS -w '\n' "$BASE/$CODE"
```

This returns `reservationId`, `code` and `createdAt`, but not the guest contact.

**Contact change over HTTP.** In the same terminal, book by email while the guest is offline, switch to SMS, then bring the guest back:

```sh
curl -sS -w '\n' -X PUT "$BASE/guest/controls" -H "$JSON" -d '{"offline":true}'
curl -sS -w '\n' -X POST "$BASE/bookings" -H "$JSON" -d '{"reservationId":"RES-1002","channel":"email","guestContact":"guest@example.test"}'
curl -sS -w '\n' -X PUT "$BASE/bookings/RES-1002/contact" -H "$JSON" -d '{"channel":"sms","guestContact":"+12025550123"}'
curl -sS -w '\n' -X PUT "$BASE/guest/controls" -H "$JSON" -d '{"offline":false}'
for i in $(seq 15); do curl -sS "$BASE/guest/inbox" | grep -q RES-1002 && break; sleep 1; done
curl -sS -w '\n' "$BASE/guest/inbox"
curl -sS -w '\nHTTP %{http_code}\n' -X PUT "$BASE/bookings/RES-1002/contact" -H "$JSON" -d '{"channel":"email","guestContact":"late@example.test"}'
```

The inbox has one `RES-1002` entry, sent to the SMS contact with `"contactVersion":2`. The last update is too late:

```text
{"error":"already_accepted"}
HTTP 409
```

**Tests for the hard cases.** All are part of `npm test` and can be run on their own:

```sh
node --test --test-name-pattern="lost ACK" backend/test/delivery.test.ts
node --test backend/test/restart.test.ts
node --test backend/test/contact-change.test.ts
```

- **Lost ACK** ([delivery.test.ts](backend/test/delivery.test.ts)): the guest is offline, then saves the confirmation but its ACK is lost, then acknowledges a retry with the same delivery ID. A fake clock drives the retries, so the test does not sleep.
- **Restart** ([restart.test.ts](backend/test/restart.test.ts)): the app is closed and a new one is started on the same files, inside one Node process. The tests prove that a pending delivery completes after that restart with its original ID and code. They also prove that a confirmation saved just before a lost ACK is not duplicated or changed. They do not kill a process or simulate a power loss.
- **Contact change** ([contact-change.test.ts](backend/test/contact-change.test.ts)): a contact changed offline survives a restart. An attempt with the old contact races an update in both orders, including a change to another contact and back. After a lost ACK and a restart, the contact, code and delivery ID stay as accepted. The tests hold requests and file saves open to force each order.

`Dockerfile` and `docker-compose.yml` are included, but the image has not been built or run. Use the steps above.

## ASSUMPTIONS

- **One process, plain files.** Bookings and pending deliveries are saved together in `bookings.json`; the guest inbox is a separate `guest-inbox.json`. Each save writes a temporary file, then renames it over the old one. Only one app process may use a data directory, and nothing enforces that.
- **Channels and contacts.** A booking without a `channel` uses email. An update must name both `channel` and `guestContact`. SMS contacts must be in international format, such as `+12025550123`; email contacts get a basic shape check. Neither is verified. Files saved by the earlier version load as email bookings.
- **One simulated guest.** Every confirmation goes to the same inbox. The `/guest/*` routes exist only for the demo: they need no login and show every code.
- **204 means saved.** The guest answers HTTP 204 only after the confirmation is durably saved on disk (see [the cutoff below](#when-a-contact-can-change)). A timeout, a network error or any other status means only that the sender has not confirmed delivery, so it retries. The receiver may still have accepted the confirmation, with only the reply lost.
- **Durable delivery ID.** Each booking gets one delivery ID, stored with it and sent as the `Idempotency-Key` on every attempt, including after a restart. The guest acknowledges a repeated ID without adding a second confirmation. A message can therefore be sent more than once but appears once.
- **Repeated bookings.** The contact is trimmed and lowercased; the reservation ID is trimmed and case-sensitive. A new booking returns 201. The same data again returns 200 without creating another booking or queuing another delivery. The same ID with a different channel or contact returns 409. After a contact change, repeating the original booking therefore returns 409; it does not restore the old contact.
- **Codes.** A code is five characters, A–Z and 0–9, and unique among stored bookings. Lookup is case-sensitive, so a lowercase code returns 404. The code finds a booking; it does not prove who is asking.
- **Eventual connectivity.** Delivery needs the app and the guest to be running at the same time at some point. Until then the booking stays pending. Retries start after 500 ms, double up to 10 seconds, and never give up. After a restart, pending deliveries are tried again at once. A contact change does not trigger a send; the next retry uses the new contact.

### When a contact can change

**Delivery means the receiver has saved the confirmation in `guest-inbox.json`.** That is the cutoff for contact changes. It is not the moment the sender gets the HTTP ACK, and it does not mean a person has read the message.

| State | Sender (`bookings.json`) | Receiver (`guest-inbox.json`) | Contact update |
| --- | --- | --- | --- |
| Pending | pending | nothing saved | Saved, with the same code and delivery ID |
| Accepted, ACK not received | pending | saved | 409 `already_accepted` |
| Acknowledged | cleared | saved | 409 `already_accepted` |

- **Contact version.** Each booking stores a version that starts at 1 and goes up with every contact change. Each attempt carries it. The receiver rejects an attempt with an old version (409 `superseded`) and saves nothing, even if the contact was changed back to the same value.
- **Matching data.** The delivery ID, channel, contact, reservation ID and code must also match the pending booking. Otherwise the receiver answers 409 `delivery_mismatch` and saves nothing, and the delivery stays pending.
- **One at a time.** Contact updates and acceptances share the inbox's queue. An update checks that the delivery was not accepted, then saves the new contact. An acceptance first checks whether the delivery ID was already accepted and, if so, only acknowledges it. Otherwise it checks the version and other data, then saves. Whichever starts first finishes first. The queue is held only for these checks and file writes, never while waiting on the network.

**Real SMS and email providers cannot give this guarantee.** It works here because the sender and receiver share one process.

- A provider cannot check our current contact as it accepts a message. The old contact, or both contacts, could receive the code.
- After a timeout, the sender may not know whether the provider accepted the message. Here, an update can check the inbox directly, even while the guest is "offline".
- Protection against duplicates varies by provider, and acceptance by a provider does not prove that the message reached a phone or mailbox.

## NOT BUILT

- **Guest accounts and per-guest inboxes.** The channel and contact are recorded with each confirmation but do not choose an inbox. One inbox is enough to show the delivery behavior.
- **Production authentication.** There is no login, authorization or rate limiting, so this should only run locally. Anyone who knows a reservation ID can redirect its pending confirmation; a real system must verify the guest before changing a contact.
- **Real delivery services.** No real email, SMS or push. The guest is a local HTTP endpoint.
- **Multi-instance coordination.** Several instances would need a shared database and a way to claim deliveries. Files with one writer keep the demo small.
- **Guaranteed recovery from power loss.** File contents are flushed before the rename, but the directory is not, and power loss was not tested.
- **Graceful draining on shutdown.** Stopping the app does not wait for active writes. A booking request that got no response can safely be sent again. An interrupted save can leave a `.tmp` file, which is ignored but not cleaned up. The `close()` function used by the tests does not wait for active writes either.
- **Automated browser tests.** Chrome was used for separate checks that are not in the repository. The 37 tests in `npm test` cover the backend, frontend serving, and reconnect polling with browser stubs.

## AI LOG

- **ChatGPT** helped analyze the brief, compare scope and reliability trade-offs, and design the atomic booking-and-delivery write and lost-ACK recovery tests. It also generated the initial scaffold and reviewed the implementation and verification results.
- **Claude** implemented the API, file stores, delivery worker, simulated guest, and browser demo. It added the main test suite, checked failure cases, and helped draft this README.
- **Follow-up:** ChatGPT helped work through the contact-change race, lost ACKs and the acceptance boundary, then reviewed the diff and ran the tests. Claude proposed and implemented the SMS/email changes, added tests and cleaned up the code and docs.
- **My decisions and review:** I reviewed the booking and retry flows, kept one simulated guest rather than building accounts or per-guest routing, and asked for the demo's HTML, CSS, and JavaScript to be split into separate files. I chose Node 26 and native Web Components and kept external services and databases out of scope. For the follow-up, I chose durable receiver acceptance as the cutoff for changing contacts, a versioned contact on the existing delivery ID, and a shared critical section rather than adding delays or infrastructure. I reviewed the race cases and asked for a final readability pass.

## TIME SPENT

Original challenge: a little over one hour of active work (estimate).

Follow-up (`change-1`): less than 30 minutes of active work (estimate). Both estimates include active design decisions, prompting and review, and exclude unattended AI execution and breaks.
