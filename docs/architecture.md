# Architecture

This reference integration records each meeting participant's recording consent in your backend, keeps a receipt of it in Enzuzo Consent Ledger, and starts or stops their LiveKit recording to match. This page shows how the pieces fit together. The linked pages hold the details.

The code is in `src/`, with three entry points under the package name `consent-ledger-livekit`. It runs inside your backend; the [README](../README.md) shows how to install and call it.

## How the pieces connect

```text
  Participants' browsers --- sign in, choose ---> Your backend
  Participants' browsers --- audio and video ---> LiveKit

  +------------------------------+    rooms, egress    +--------------+
  | Your backend                 | ------------------> | LiveKit      |
  |   authenticates people       | <------------------ |   Egress     |
  |                              |    webhooks         +--------------+
  |   this integration           |                            |
  |     consent service          |                            | uploads each recording
  |     Consent Ledger adapter --+---> Consent Ledger           v
  |     recording controller     |     (consent records)    Private bucket
  |     SQLite stores -----------+---> SQLite file          (S3, R2, ...)
  |                              |     (current state, jobs)
  +------------------------------+
```

- **Your backend** runs the integration. It decides who people are and which decisions they may change, then hands each choice to the integration.
- **Consent Ledger** keeps the lasting consent history. The integration writes each decision to it once and reads the record back to confirm it ([ledger.md](ledger.md)).
- **SQLite** keeps the current state the integration needs to act on: each participant's current decision, receipt references, and every recording's start record and status ([storage.md](storage.md)).
- **LiveKit** carries the call. Its Egress service records one participant at a time and uploads the file straight to your bucket. The integration never handles media or files.

## The integration

### Entry points

| Import | Contains | Depends on |
| --- | --- | --- |
| `consent-ledger-livekit` | `createConsentClient()` (the consent service), the in-memory store, the permission rules, the Consent Ledger HTTP client and consent adapter, `proposedLedgerMapping()` | `zod` only |
| `consent-ledger-livekit/livekit` | `createRoomToken()`, `createRecordingController()`, the recording-job model, the in-memory job store, `recordingFile()` | `livekit-server-sdk` (an optional peer dependency) |
| `consent-ledger-livekit/drizzle` | `createDrizzleConsentStore()`, `createDrizzleRecordingJobStore()`, the Drizzle table definitions, `consentLedgerMigrations()` | `drizzle-orm` (an optional peer dependency) and a Drizzle SQLite database you pass in. No driver or LiveKit code. |

The core entry point never loads LiveKit or a database driver, so an application can use consent and Consent Ledger alone. The package contains no browser code.

### Modules

```text
src/consent/   model.ts     Decisions, submissions, confirmations, and their validation
               service.ts   createConsentClient(): submit, read, refresh, permission, sessions, subscribe
               store.ts     ConsentStateStore interface and the in-memory store
               policy.ts    Fail-safe permission rules
src/ledger/    http.ts      Consent Ledger HTTP client: strict payloads, bounded responses, timeouts
               mapping.ts   Where each decision field goes in a Consent Ledger record, and how to read it back
               consent-adapter.ts   Writes a decision once and reads it back until it matches
src/livekit/   token.ts     Room join tokens
               recording.ts The recording controller
               jobs.ts      Recording jobs and start records, the in-memory job store, recordingFile()
src/drizzle/   sqlite-schema.ts     The tables the integration owns, as Drizzle definitions
               consent-store.ts     ConsentStateStore on SQLite, with receipt references
               recording-jobs.ts    Recording jobs and start records on SQLite
               migrations.ts        consentLedgerMigrations(): the shipped SQLite migrations
```

### Consent service

`createConsentClient({ ledger, store })` is the center of the integration. A decision is a participant's `accept`, `decline` or `withdraw` for one purpose in one session (meeting), with a revision number that must increase. The service:

1. Saves the decision as current, with a `pending` confirmation, before it contacts Consent Ledger.
2. Calls the Consent Ledger adapter once. As soon as Consent Ledger accepts the write, the record ID is saved with the decision, so a restart keeps it.
3. Settles the confirmation as `confirmed`, `failed`, `unknown`, or still `pending`. A late answer for an older decision never replaces a newer one.
4. Tells subscribers (such as the recording controller) when a decision becomes current and when its receipt settles.

`checkPermission()` checks the participant IDs you supply, not necessarily everyone in the meeting, and permits recording only when each of them has a current `accept` with a `confirmed` receipt. Anything else blocks: no decision, decline, withdrawal, unconfirmed, or unreadable. The full rules are in the [README](../README.md#6-receipts-recording-and-withdrawal).

### Consent Ledger adapter

The adapter turns a decision into a Consent Ledger record with `proposedLedgerMapping()`. An acceptance is stored with the `analytics` category. Declines and withdrawals are stored with no categories. The purpose, session, participant, original choice, revision, and notice version travel in the record, so each receipt can be understood on its own and a receipt from one meeting can never confirm a decision in another. The field names and locations follow Consent Ledger API v1 and live in `src/ledger/mapping.ts`. Uncertain writes are never repeated, because a repeated write can create a duplicate record.

### Recording controller

`createRecordingController()` keeps LiveKit recording in line with consent, one participant egress per participant:

- **Starts** are requested only for a permitted participant; permission does not guarantee that LiveKit starts the recording. Each start is first saved as a start record and only then requested from LiveKit, so a lost answer is reported as `start-unknown` and is never blindly repeated. `startOnConsent: false` turns off starts triggered by consent changes only: explicit `syncParticipant()` calls and `participant_joined` webhooks can still start a permitted participant.
- **Stops** are requested as soon as a decline or withdrawal becomes current, without waiting for Consent Ledger. LiveKit needs time to stop the egress and finish the file, and a failed stop can leave the recording active until `reconcile()` requests it again.
- **Webhooks** from LiveKit update each job's status and file. Egress events only check and stop; a `participant_joined` event syncs that participant, which can start a permitted recording.
- **`reconcile()`** runs at startup and on an interval. It requests stops for what consent no longer permits, resolves uncertain starts from LiveKit's egress list, and reads pending receipts again. It never sends a decision to Consent Ledger again.

`close()` unsubscribes the controller from consent changes; it does not stop active recordings. The job store saves each recording's status and file reference. `recordingFile(job)` gives the file of a finished recording, for the host application to link to ([storage.md](storage.md#retrieve-a-recording)).

### SQLite stores

The stores keep their state in four tables in a SQLite database: `consent_decisions`, `consent_receipts`, `recording_jobs`, and `recording_starts`. Every row holds a customer ID and a ledger ID, and every statement a store runs matches both, so each store reads and changes only its own customer's and ledger's rows. This scoping is applied by the stores; anyone with direct access to the database file can read every row. Writes that touch two tables (installing a decision with its receipt reference, settling a confirmation) run in one database transaction, and no Consent Ledger or LiveKit call happens inside it. SQLite has one writer per file, so the integration runs on one server ([storage.md](storage.md#set-up-sqlite)).

## Consent and recording lifecycle

1. Your backend authenticates the participant and calls `submitDecision()` with the meeting's session ID, the participant ID, the purpose, the notice version, a higher revision, and the choice.
2. The integration saves the decision as current (`pending`) in SQLite, sends it to Consent Ledger once, saves the record ID when Consent Ledger accepts the write, and reads the record back. When the stored record matches, the receipt becomes `confirmed`.
3. For a confirmed acceptance, the recording controller checks permission, saves a start record, and asks LiveKit to start the participant's egress. LiveKit records the participant's tracks and uploads the file to your bucket under a random recording ID, never the participant's name or ID.
4. A decline or withdrawal becomes current as soon as it is saved, which revokes recording permission. The controller requests a LiveKit stop without waiting for Consent Ledger, while the decision is sent to Consent Ledger as a new record. Earlier records stay in Consent Ledger as history.
5. LiveKit finishes the file and reports its final status by webhook, or `reconcile()` finds it in the egress list. The job shows its final status, with the file reference for a `complete` recording.
6. When the meeting ends, `endSession()` clears its current decisions. Receipt references and jobs remain. Each meeting uses a new session ID, so no decision carries over.

## What the host application owns

The integration does not do these. The application that uses it must:

- Authenticate people, and decide who may change which decision.
- Show the approved notice and ask clearly whether people agree to be recorded.
- Own the LiveKit project, the bucket, and the webhook endpoint (whose events LiveKit's `WebhookReceiver` checks).
- Run `reconcile()` at startup and on an interval.
- Decide who may view a recording, and create short-lived links to it.
- Apply retention and deletion, and monitor that recordings stop when they should.
