# Consent Ledger LiveKit

**Version 1.0.0**

Enzuzo Consent Ledger integration for LiveKit with per-participant recording consent, receipt confirmation, and withdrawal handling.

1. [What it does](#1-what-it-does)
2. [Requirements](#2-requirements)
3. [Install and try it locally](#3-install-and-try-it-locally)
4. [Run the meeting app with your services](#4-run-the-meeting-app-with-your-services)
5. [Add it to your own backend](#5-add-it-to-your-own-backend)
6. [Receipts, recording, and withdrawal](#6-receipts-recording-and-withdrawal)
7. [Known limitations](#7-known-limitations)
8. [Troubleshooting and documentation](#8-troubleshooting-and-documentation)

## 1. What it does

Each participant in a LiveKit meeting accepts or declines recording, and can withdraw at any time. The integration:

- saves each participant's current decision in a SQLite database on your server,
- writes every decision to Enzuzo Consent Ledger once, and reads the record back to confirm the receipt,
- permits a LiveKit recording of a participant only after their acceptance is confirmed,
- revokes that permission as soon as they decline or withdraw, and requests a LiveKit stop without waiting for Consent Ledger,
- recovers after a restart: it requests stops for recordings that consent no longer permits and reads unconfirmed receipts again, without ever sending a decision twice.

**Who does what.** Your application, or the meeting app included here, signs people in and presents the recording notice. The integration records each participant's decision and enforces recording permission. Start recordings for these meetings only through the integration's recording controller, which checks consent first, and do not start participant egress any other way. Stops also go through the controller; in an emergency you can end the LiveKit room, which ends every recording in it.

Consent Ledger stores records append-only, hash-chained, and encrypted, and returns them by record ID. Not included: phone voice agents, AI chat integrations, meeting platforms other than LiveKit, searching records by person or meeting, deleting records, and participant location.

## 2. Requirements

- Node.js 22.14 or newer, with npm, and Git.
- To try it locally: nothing else.
- To run with your services:
  - an Enzuzo Consent Ledger: its UUID and a read token with the `ledger:read` scope for the ledger's owner (writes need no token),
  - a LiveKit project (for example LiveKit Cloud): its URL, API key, and API secret, with Egress available for recording,
  - a private S3-compatible bucket for recordings (AWS S3, Cloudflare R2, and others), with an upload key for LiveKit,
  - for your own backend, a public HTTPS address for LiveKit's webhooks. The meeting app can run without webhooks: it checks the call every 5 seconds (which starts permitted recordings for people who join or rejoin) and reconciles recording state every 30 seconds (which records how recordings ended), so without webhooks those updates arrive later ([demo/README.md](demo/README.md#livekit-webhooks)).

Your ledger ID is a public, write-only identifier. Anyone who has it can add records. Reading records needs an API token, and records can't be edited. For server-side integrations, keep the ledger ID on your server.

## 3. Install and try it locally

```sh
git clone https://github.com/enzuzo/consent-ledger-livekit
cd consent-ledger-livekit
npm ci
npm --prefix demo ci
npm run meeting-demo:local
```

This builds the meeting app and serves it at `http://127.0.0.1:8787`, and prints a single-use host code in the terminal. Open the address, sign in with the host code, create a guest link for each person (open each in a different browser profile), start a meeting, and accept, decline, or withdraw on each participant's page.

In this mode the services are simulated:

- **Consent Ledger** is a local stand-in. Receipts are confirmed against it, not the real service, and the pages say so.
- **The database** is SQLite in memory, discarded when the server stops.
- **LiveKit** is not used and **nothing is recorded**: there is no live audio, video, or recording storage.

It ignores `.env` and contacts no external service. It shows the consent workflow, not that recording works with your LiveKit project or storage.

## 4. Run the meeting app with your services

The meeting app in `demo/` is a complete application built on the integration: host and guest sign-in, the recording notice, per-participant consent, live audio and video through LiveKit, recording, withdrawal, and a host view of every receipt and recording.

1. Copy `.env.example` to `.env` and fill it in. Never commit `.env`.

   | Settings | Environment variables |
   | --- | --- |
   | Consent Ledger | `LEDGER_BASE_URL` (`https://api.enzuzo.com`), `LEDGER_ID`, `LEDGER_READ_TOKEN` |
   | LiveKit | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
   | Recording bucket | `LIVEKIT_EGRESS_S3_BUCKET`, `LIVEKIT_EGRESS_S3_REGION` or `LIVEKIT_EGRESS_S3_ENDPOINT`, `LIVEKIT_EGRESS_S3_ACCESS_KEY`, `LIVEKIT_EGRESS_S3_SECRET` |
   | Storage | `CONSENT_LEDGER_CUSTOMER_ID`, `CONSENT_LEDGER_SQLITE_PATH` (default `data/consent-ledger.sqlite3`) |
   | Recording notice (required) | `CONSENT_LEDGER_DEMO_NOTICE_FILE`: a text file with your organization's approved recording notice, and `CONSENT_LEDGER_NOTICE_VERSION`: its version. The server refuses to start without them; no notice is bundled. |
   | The app | `CONSENT_LEDGER_DEMO_*`: its address and the live media and recording switches |

2. Build the app and start the server. It creates the SQLite database and its tables on first start:

   ```sh
   npm --prefix demo run build
   npm run meeting-demo:server
   ```

3. Invite the host from another terminal, and send them the printed code privately:

   ```sh
   npm run meeting-demo:admin -- --invite host --name "Host"
   ```

4. The host signs in, creates guest links from the **Guests** tab, and starts a meeting.

Use a dedicated test ledger, LiveKit project, and bucket while you try it, with participants who agreed to be recorded: Consent Ledger records cannot be deleted through the API. [demo/README.md](demo/README.md) covers every setting, LiveKit webhooks, hosting behind HTTPS, invitations, and recording retention.

## 5. Add it to your own backend

The integration is TypeScript in `src/`, with one runtime dependency ([Zod](https://zod.dev)) and three entry points:

| Import from | Contains | Needs |
| --- | --- | --- |
| `consent-ledger-livekit` | Consent decisions, permission checks, the Consent Ledger client and adapter | Nothing extra |
| `consent-ledger-livekit/livekit` | Join tokens and the recording controller | `livekit-server-sdk` 2.19.1 or newer |
| `consent-ledger-livekit/drizzle` | Persistent SQLite stores and their migrations | `drizzle-orm` 0.45 and `better-sqlite3` |

[docs/api.md](docs/api.md#add-the-integration-to-your-backend) shows how to add it to your project. The integration reads no environment variables: your backend passes every setting in.

```ts
import { mkdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createConsentClient, createHttpLedgerClient, createLedgerConsentAdapter, proposedLedgerMapping } from 'consent-ledger-livekit';
import { consentLedgerMigrations, createDrizzleConsentStore, createDrizzleRecordingJobStore } from 'consent-ledger-livekit/drizzle';

const ledgerClient = createHttpLedgerClient({ baseUrl: 'https://api.enzuzo.com', ledgerId, readToken, timeoutMs: 2_000 });

mkdirSync('data', { recursive: true, mode: 0o700 });     // from node:fs
const sqlite = new Database('data/consent-ledger.sqlite3');
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('busy_timeout = 5000');
const db = drizzle({ client: sqlite });
migrate(db, consentLedgerMigrations());

const store = createDrizzleConsentStore({ db, customerId, ledgerId });   // customerId: your ID for the ledger's owner
const consent = createConsentClient({
  ledger: createLedgerConsentAdapter({ client: ledgerClient, mapping: proposedLedgerMapping() }),
  store,
});
const jobs = createDrizzleRecordingJobStore({ db, customerId, ledgerId });
```

When a participant answers the notice your application showed, submit their decision, and check permission before any capture:

```ts
const scope = { sessionId: room, participantId, purposeId: 'meeting-recording' };
const current = await consent.getCurrentDecision(scope);
const submission = await consent.submitDecision({
  ...scope,
  noticeVersion,                                      // the configured version of the notice they were shown
  revision: (current?.decision.revision ?? 0) + 1,    // must increase with every decision
  choice: 'accept',                                   // 'accept', 'decline', or 'withdraw'
});

// Checks only the participant IDs you supply, not necessarily everyone in the meeting.
const permission = await consent.checkPermission({ sessionId: room, purposeId: 'meeting-recording', participantIds });
```

Then create the recording controller with `consent`, `jobs`, and `decisions: store`, forward LiveKit's webhooks to it ([docs/recording.md](docs/recording.md#set-up-the-controller)), and run recovery at startup and every minute, reporting what it cannot resolve:

```ts
const check = () => recording.reconcile().then(
  ({ unresolved }) => { if (unresolved.length > 0) logger.warn('receipts need follow-up', { count: unresolved.length }); },
  (error) => logger.error('reconcile failed', { name: error.name }),
);
await check();
setInterval(check, 60_000);
```

## 6. Receipts, recording, and withdrawal

A decision becomes current at once, as `pending`, before Consent Ledger is contacted, so a `pending` receipt may not have a record ID yet. Then the integration sends it to Consent Ledger once and, if Consent Ledger accepts it, reads the record back:

| Receipt status | Meaning | Permits recording? |
| --- | --- | --- |
| `confirmed` | Consent Ledger stored the record and it matched the decision | Yes, for an acceptance |
| `pending` | The write has not been acknowledged yet, or Consent Ledger accepted it but the record was not readable before the confirmation deadline | No |
| `failed` | Consent Ledger refused the write, or stored a different record | No |
| `unknown` | The write's outcome could not be determined, for example after a timeout | No |

- **A confirmed acceptance permits recording.** HTTP 202 means Consent Ledger durably queued the write, but the record may not be readable yet, so the integration reads it back and permits recording only once the receipt is `confirmed`. Permission does not guarantee that a recording starts: LiveKit can refuse or fail a start. A confirmed receipt is not checked again later. A late receipt for an older decision never replaces a newer one: an acceptance confirmed after a withdrawal leaves the withdrawal current.
- **Uncertain writes are never repeated**, because a repeated write could create a duplicate record. Pending receipts are read again later, and `unknown` or `failed` ones are listed for an operator.
- **A decline or withdrawal revokes permission at once.** As soon as it is saved, recording is no longer permitted and the controller requests a LiveKit stop. The stop request does not wait for Consent Ledger; it runs alongside the Consent Ledger write. LiveKit then needs time to stop and finish the file, so the recording does not end instantly. If LiveKit fails or does not answer, the recording can stay active: `reconcile()` requests the stop again, and you can also end the LiveKit room. Media already captured stays in your bucket until you delete it.
- **Starting takes a moment too.** LiveKit accepting a start does not mean media is flowing: the egress waits about 30 seconds for the participant to be in the room, and ends without a recording if they are not.
- **Leaving is not withdrawing.** A participant who leaves and comes back can be recorded again, in a new file, only if their current decision is still a confirmed acceptance and your application's recording policy allows it (in the meeting app, the host's recording switch must be on).

[docs/ledger.md](docs/ledger.md) shows the Consent Ledger record fields, [docs/recording.md](docs/recording.md) every start, stop, and recovery rule, and [docs/storage.md](docs/storage.md) the SQLite setup, recovery, and retention.

## 7. Known limitations

- Receipts are retrieved by record ID; save the IDs you need. Searching by person or meeting is unavailable.
- A new record may take a few seconds to become readable.
- Records cannot be deleted through the API.
- SQLite keeps state on one server; several servers cannot share one database file.
- A withdrawal does not erase media already recorded.
- Retention and deletion of receipt references, recording jobs, and recording files are left to your application. Recording files are deleted after a fixed time (for example seven days) only if you configure a lifecycle rule on your bucket.
- Consent Ledger's `country` and `region` describe the request origin, which is your backend, not the participant.
- The meeting app's local mode simulates Consent Ledger and does not record.

## 8. Troubleshooting and documentation

| Symptom | Likely cause and fix |
| --- | --- |
| `LedgerHttpError` with code `invalid-settings` | The base URL is not HTTPS (HTTP is allowed only for `localhost`, `127.0.0.1`, and `[::1]`), or the ledger ID is not a UUID. |
| Receipts stay `pending` | Reads fail or the record was not readable yet. HTTP 401 on reads means the read token is missing or invalid; HTTP 403 means it belongs to another owner, lacks the `ledger:read` scope, or the ledger does not exist. `reconcile()` reads pending receipts again. |
| A receipt is `unknown` or `failed` | The write timed out or was refused (for example an unknown ledger ID). It is never sent again automatically; fix the cause and have the participant choose again. |
| Nobody is recorded | Check that the acceptance is `confirmed`, the participant is in the room and publishing, and the LiveKit project has Egress. |
| A recording shows `stopping` for a long time | LiveKit is still finishing the file, or a webhook was missed. `reconcile()` checks LiveKit and updates it. |
| LiveKit webhooks never arrive | The URL must be reachable from the internet (use a tunnel such as `cloudflared` in local development), and the receiver needs the webhook's signing key and secret. |
| `SQLITE_BUSY` errors | Another process held the database's write lock too long. Keep one server per database file. |
| The meeting app does not start | Run `npm ci` and `npm --prefix demo ci` first, make sure port 8787 is free, and run only one server per database file. |

| Guide | Covers |
| --- | --- |
| [docs/api.md](docs/api.md) | Adding the integration to your backend, every exported function, decision fields, and errors |
| [docs/architecture.md](docs/architecture.md) | How the pieces fit together, and the consent and recording lifecycle |
| [docs/ledger.md](docs/ledger.md) | Consent Ledger endpoints, record fields, read-back, and transport limits |
| [docs/recording.md](docs/recording.md) | The recording controller, LiveKit webhooks, and every start, stop, and recovery rule |
| [docs/storage.md](docs/storage.md) | SQLite setup, recovery after a restart, retrieving recordings, and retention |
| [demo/README.md](demo/README.md) | The meeting app, locally and with your services |

`npm test` runs the automated tests against local stand-ins, with no account needed.

Licensed under the MIT License. See [LICENSE](LICENSE).
