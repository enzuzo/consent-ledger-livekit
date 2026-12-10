# API reference

The functions, constants, and types this integration exports from its three entry points, with their options and results. The [README](../README.md) shows how they fit together; this page is for looking things up. Enzuzo Consent Ledger is the service that keeps the consent records.

Types are exported from the same entry point as the function that uses them. [Exported types](#exported-types) lists every exported type.

## Add the integration to your backend

Either copy `src/` and `drizzle/` into your backend, or build a package from this repository and install it:

```sh
# In this repository: builds dist/ from a clean folder, then writes consent-ledger-livekit-1.0.0.tgz
npm ci
npm pack

# In your backend: the package, then the libraries for the entry points you import
npm install /path/to/consent-ledger-livekit-1.0.0.tgz
npm install livekit-server-sdk@^2.19.1                    # for consent-ledger-livekit/livekit
npm install drizzle-orm@^0.45.0 better-sqlite3@^13.0.0    # for consent-ledger-livekit/drizzle
```

The package holds the built JavaScript with its type declarations, the SQLite migrations, and the guides in `docs/`. It is not published to npm. It is an ES module package for Node.js 22.14 or newer: in TypeScript, set `"module": "nodenext"` (or `"moduleResolution": "bundler"`), and keep `"skipLibCheck": true` if you import `consent-ledger-livekit/drizzle`, because Drizzle ORM's own type declarations do not check cleanly without it.

## Input validation

Inputs are validated rather than guessed at, but how a failure is reported depends on the function:

- **Thrown errors.** The consent client and its factory throw `ConsentValidationError`. `createHttpLedgerClient` throws `LedgerHttpError` with code `invalid-settings`, and `readRecord` throws it with code `invalid-request` for a record ID that is not a UUID. The other factories (`createLedgerConsentAdapter`, `proposedLedgerMapping`, `createRecordingController`, the Drizzle stores, `consentLedgerMigrations`) throw `TypeError`.
- **Rejected promises.** `createRoomToken` and `syncParticipant` reject with `TypeError`. The SQLite consent store's methods reject with `ConsentValidationError`, and the job stores' methods (in memory and SQLite) reject with `TypeError`.
- **Results instead of errors.** `writeRecord` never throws: an invalid payload returns `{ status: 'rejected', reason }`. `readReceiptFields` and `recordingFile` return `undefined` for input they cannot use. `handleWebhookEvent` ignores an event it cannot use and returns `undefined`.
- **No validation.** `isPermitted` and `blockReason` read the submission you pass without checking it. `createMemoryConsentStore` does not validate what is stored in it; the consent client validates before calling a store.

[Errors](#errors) lists every error class.

## Decision fields

`submitDecision` takes these fields:

| Field | Rule |
| --- | --- |
| `sessionId` | One per meeting, never reused. Use the LiveKit room name. |
| `participantId` | An opaque ID, not a name or email address. Use the LiveKit participant identity. |
| `purposeId` | What the recording is for, such as `meeting-recording`. Each purpose has its own decisions. |
| `noticeVersion` | The version of the notice the participant was shown. |
| `revision` | A positive safe integer, greater than the participant's current revision for this meeting and purpose. If two requests race, the slower one is refused; show the participant their current decision and let them choose again. |
| `choice` | `accept`, `decline`, or `withdraw`. |

Every string field must be nonblank, and may not contain a NUL character or an unpaired surrogate.

## Reading receipts

Consent Ledger returns records by record ID only, so save the IDs your application needs. `submission.confirmation.recordId` and `consent.getCurrentDecision(scope)` give the current decision's receipt, and the SQLite store keeps a reference to every receipt, including replaced decisions and ended meetings:

```ts
import { readReceiptFields } from 'consent-ledger-livekit';

const meetingReceipts = await store.listReceipts({ sessionId: room });   // every receipt for one meeting
const followUp = await store.listReceipts({ unresolved: true });         // receipts not confirmed yet

const read = await ledgerClient.readRecord(recordId);   // { status: 'found', record } or { status: 'not-found' }
const fields = read.status === 'found' ? readReceiptFields(read.record) : undefined;
```

Records hold participant identifiers. Do not log full records, receipts, or participant IDs.

A new record can take a few seconds to become readable. The adapter reads back with increasing delays until the confirmation deadline, then leaves the receipt `pending`; `consent.refreshConfirmation(scope)` and `reconcile()` read it again later without writing again. Each decision becomes one Consent Ledger API v1 record; [docs/ledger.md](ledger.md) shows the record fields and how read-back matching works. Read fields through `readReceiptFields()` so your application does not depend on where they are stored.

## `consent-ledger-livekit`

| Export | Returns or value | Use it to |
| --- | --- | --- |
| [`createConsentClient(options)`](#createconsentclientoptions) | `ConsentClient` | Create the consent client your backend calls |
| [`createHttpLedgerClient(options)`](#createhttpledgerclientoptions) | `HttpLedgerClient` | Talk to Consent Ledger's HTTP API |
| [`createLedgerConsentAdapter(options)`](#createledgerconsentadapteroptions) | `ConsentLedgerAdapter` | Connect the consent client to Consent Ledger, with read-back |
| [`proposedLedgerMapping(options?)`](#proposedledgermappingoptions) | `LedgerConsentMapping` | Turn a decision into a Consent Ledger record |
| [`readReceiptFields(record)`](#readreceiptfieldsrecord) | `ReceiptFields \| undefined` | Read the decision a receipt describes, wherever the mapping stores it |
| `createMemoryConsentStore()` | `ConsentStateStore & CurrentDecisionSource` | Keep current decisions in process memory (the default store; for tests and trials only, because a restart loses them) |
| `isPermitted(submission)` | `boolean` | Check one current decision without a store read |
| `blockReason(submission)` | `BlockReason \| undefined` | Get why one current decision blocks recording |
| `INTEGRATION_ID` | `'consent-ledger-livekit'` | The identifier written into every new record (`surface.metadata.custom.sdk`) |
| `LEDGER_SURFACE_KINDS` | `['web', 'mobile', 'chat', 'voice', 'meeting', 'device']` | The surface kinds the HTTP client writes, all accepted by Consent Ledger; it refuses any other kind before sending |
| `ConsentValidationError`, `ConsentStoreError`, `LedgerHttpError` | Error classes | See [Errors](#errors) |

`isPermitted(submission)` is true only for an `accept` whose receipt is `confirmed`. `blockReason(submission)` returns `missing` for `undefined`, `declined` or `withdrawn` for those choices, `unconfirmed` for an acceptance whose receipt is not `confirmed`, and `undefined` when the decision permits recording. Unlike `checkPermission`, neither one checks which Ledger adapter confirmed the receipt.

### `createConsentClient(options)`

```ts
const consent = createConsentClient({
  ledger,                        // required: a ConsentLedgerAdapter
  store,                         // a ConsentStateStore; in memory if omitted, for tests and trials only
  confirmationTimeoutMs: 5_000,  // optional, default 5,000: how long a Ledger call may take (1 to 60,000 ms)
});
```

The client it returns:

| Method | Returns | What it does |
| --- | --- | --- |
| `submitDecision(decision)` | `Promise<ConsentSubmission>` | Saves the decision as current with a `pending` receipt and no record ID, notifies listeners, then sends it to Consent Ledger once and waits up to `confirmationTimeoutMs` for the receipt. Never retries automatically. Resolves with the receipt status, whatever it is; rejects only for invalid input, a revision that is not newer (`ConsentValidationError`), or a store that cannot save it (`ConsentStoreError`). |
| `getCurrentDecision(scope)` | `Promise<ConsentSubmission \| undefined>` | The participant's current decision for this meeting and purpose, with its receipt status. |
| `refreshConfirmation(scope)` | `Promise<ConsentSubmission \| undefined>` | Reads a `pending` receipt that has a record ID from Consent Ledger again, without writing again, and returns the current decision. Changes it only to `confirmed` or `failed`. Receipts in any other status, including `confirmed` ones, are not read again. |
| `checkPermission(request)` | `Promise<ConsentPermission>` | Whether each participant ID in the request may be recorded, and why not for each one who may not. It checks only the IDs you pass, not everyone in the meeting. A decision whose receipt was confirmed through a different adapter source, or one that cannot be read, blocks recording. |
| `endSession(sessionId)` | `Promise<void>` | Ends a meeting: deletes its current decisions for every purpose. The SQLite consent store keeps the receipt references. |
| `subscribe(listener)` | `() => void` (unsubscribe) | Calls `listener(submission)` when a decision becomes current and when its receipt settles. In this process only. Errors a listener throws are ignored. |

`scope` is `{ sessionId, participantId, purposeId }`. `request` is `{ sessionId, purposeId, participantIds }` with 1 to 10,000 IDs; repeated IDs are checked once.

### `createHttpLedgerClient(options)`

```ts
const ledgerClient = createHttpLedgerClient({
  baseUrl: 'https://api.enzuzo.com',  // required: the API base URL from the Help Center; a path prefix is kept
  ledgerId,                           // required: the ledger's UUID
  readToken,                          // required: a token with ledger:read; used only for reads
  timeoutMs: 2_000,                   // required: per request, 1 to 60,000 ms
  fetchImpl,                          // optional: a fetch function, for tests or proxies
});

await ledgerClient.readRecord(recordId, { signal });  // { status: 'found', record } or { status: 'not-found' }
await ledgerClient.writeRecord(payload, { signal });  // see LedgerWriteResult below
```

`writeRecord` resolves with a `LedgerWriteResult`:

```ts
type LedgerWriteResult =
  | { status: 'accepted'; recordId: string }
  | { status: 'rejected'; reason: string }   // refused before sending, or a status Consent Ledger answers before storing
  | { status: 'unknown'; reason: string };   // the write may or may not have been stored
```

`baseUrl` is the Consent Ledger API base URL from the Help Center: a server address, or an address with a path prefix, such as a proxy at `https://gateway.example.com/ledger`, which is kept in every request URL (`<baseUrl>/consent/v1/<ledgerId>/state`). It must use HTTPS. Plain HTTP is accepted only for the loopback hosts `localhost`, `127.0.0.1`, and `[::1]` (any port), for local development. The URL may not contain credentials, a query, a fragment, an empty path segment, or a path segment named `consent`.

You rarely call the client directly: pass it to `createLedgerConsentAdapter`. `readRecord` throws `LedgerHttpError` with a `code` (`unauthorized`, `forbidden`, `timeout`, `network`, `rate-limited`, and others) for reads that fail; a 404 is the result `not-found`, not an error. [docs/ledger.md](ledger.md) lists the endpoints and limits.

### `createLedgerConsentAdapter(options)`

```ts
const ledger = createLedgerConsentAdapter({
  client: ledgerClient,              // required
  mapping: proposedLedgerMapping(),  // required: decision to Consent Ledger record
  readBackIntervalMs: 100,           // optional, default 100: first read-back delay (1 to 10,000 ms), doubling up to 1 s
});
```

Writes each decision once and reads it back until the stored record matches. The outcome becomes the receipt status: `confirmed` (the stored record matched), `pending` (accepted, with its record ID, but not read back and matched before the deadline), `failed` (rejected, or a different record stored under that ID), or `unknown` (the write's outcome is uncertain). A write Consent Ledger accepted (HTTP 202) is not a confirmed receipt and never permits recording by itself. [docs/ledger.md](ledger.md#adapter-behaviour) describes each outcome and the fields matching compares.

### `proposedLedgerMapping(options?)`

```ts
proposedLedgerMapping();                          // surface kind 'meeting'
proposedLedgerMapping({ surfaceKind: 'mobile' }); // another surface kind
```

`surfaceKind` may be `meeting` (the default), `mobile`, `chat`, `voice`, or `device`. `web`, Consent Ledger's kind for website consent banners, is refused with a `TypeError`.

Acceptances are stored with the `analytics` category; declines and withdrawals with no categories. Every record names LiveKit as the platform and this integration as its writer. The original choice, purpose, session, revision, notice version, and participant are kept in the record. The field names and locations follow Consent Ledger API v1 ([ledger.md](ledger.md#mapping) has the full table), so read them with `readReceiptFields` rather than from fixed paths.

### `readReceiptFields(record)`

```ts
const read = await ledgerClient.readRecord(recordId);
if (read.status === 'found') {
  const fields = readReceiptFields(read.record);
  // { integrationId, submissionId, sessionId, participantId, purposeId, choice, revision, noticeVersion },
  // or undefined if the record was not written by this mapping or a field is missing
}
```

It describes the record only. Recording permission comes from the participant's current decision in your database, never from a receipt.

## `consent-ledger-livekit/livekit`

| Export | Returns | Use it to |
| --- | --- | --- |
| [`createRoomToken(config, identity, options?)`](#createroomtokenconfig-identity-options) | `Promise<string>` | Give an authenticated participant a join token |
| [`createRecordingController(options)`](#createrecordingcontrolleroptions) | `RecordingController` | Start and stop recordings according to consent |
| [`recordingFile(job)`](#recordingfilejob) | `string \| undefined` | Get the bucket key of a finished recording |
| `createMemoryRecordingJobStore()` | `RecordingJobStore` | Keep recording jobs in process memory (tests and trials only) |

### `createRoomToken(config, identity, options?)`

```ts
const token = await createRoomToken(
  { apiKey, apiSecret, room },       // room = the consent sessionId
  participantId,                     // identity = the consent participantId
  { name: displayName },             // optional display name, up to 100 characters
);
```

The token lasts 5 minutes, joins only that room, and may publish only microphone and camera. It grants no data messages, room admin, or recording rights. Authenticate the person and check they belong in the room before you call it.

### `createRecordingController(options)`

| Option | Required | Meaning |
| --- | --- | --- |
| `consent` | Yes | The `ConsentClient` from `createConsentClient` |
| `egress` | Yes | LiveKit's `EgressClient` (or anything with `startParticipantEgress`, `stopEgress`, `listEgress`: a `ParticipantEgressClient`) |
| `purposeId` | Yes | The consent purpose this controller records for. Use one purpose per room. |
| `output` | Yes | `({ room, participantId, recordingId }) => EncodedOutputs`: where LiveKit uploads each file. Name files from `recordingId`. |
| `jobs` | Yes, in production | A `RecordingJobStore` on persistent storage: the SQLite one from `consent-ledger-livekit/drizzle`. A restarted process recovers from it. Without it, start records stay in process memory, and a restart loses which recordings are running and where their files are. Only tests and trials may leave it out. |
| `decisions` | Yes, in production | A `CurrentDecisionSource`: the persistent consent store, so `reconcile()` can find every participant whose recording it must stop. Only tests and trials may leave it out. |
| `onSync` | No | Called with the result of each sync a consent change starts, for logging or metrics. Log the `action`, not participant IDs. |
| `startOnConsent` | No | Default `true`. `false` turns off automatic starts from consent changes and from `reconcile()`. It does not block explicit `syncParticipant()` calls or the start a `participant_joined` webhook makes for a permitted participant. Stops still happen. |
| `egressOptions` | No | Passed to LiveKit's `startParticipantEgress` |
| `startGraceMs` | No | How long an uncertain start may take to show up in LiveKit (default 120,000 ms, at most 86,400,000). Shorten only in tests. |

The controller it returns:

| Method | Returns | What it does |
| --- | --- | --- |
| `syncParticipant({ room, participantId }, { start? })` | `Promise<RecordingSyncResult>` | Checks one participant: stops their recording if not permitted, starts one if permitted and nothing records them. `{ start: false }` only checks and stops. |
| `handleWebhookEvent(event)` | `Promise<RecordingSyncResult \| undefined>` | Handles a LiveKit webhook whose signature `WebhookReceiver` has checked. `participant_joined` runs `syncParticipant` for the participant, so it starts a recording when current consent permits one, whatever `startOnConsent` is. `egress_started`, `egress_updated`, and `egress_ended` save the job and stop a capturing egress that is not permitted; they never start one. `room_finished` ends the consent session. Other events, `participant_left` among them, change nothing: LiveKit stops a participant's egress itself when they leave. LiveKit sends webhooks only to a public address ([LiveKit webhooks](recording.md#livekit-webhooks)). |
| `reconcile()` | `Promise<RecordingReconcileReport>` | Finishes work a restart, missed event, or failed LiveKit call left behind. Run at startup and every minute. Returns `results` and the `unresolved` receipts an operator must look at. Rejects, after checking what it could, when it cannot read current decisions, unfinished jobs, or start records. |
| `close()` | `void` | Unsubscribes the controller from consent changes and forgets automatic starts it was waiting to make. It does not stop active recordings, and the other methods keep working. Call it on shutdown. |

A `RecordingSyncResult` has `room`, `participantId`, `permitted`, and an `action`:

| `action` | Meaning |
| --- | --- |
| `started` | LiveKit accepted the start (`egressId`). Media may not be flowing yet. |
| `start-unknown` | LiveKit's answer to a start was lost, or an earlier start for this participant is still unresolved: it may be recording (`recordingId`, `reason`). `reconcile()` resolves it. |
| `stopping` | LiveKit accepted the stop and at least one affected egress is still `ending`, finalizing its file (`egressIds`). |
| `stopped` | LiveKit reports a final status for every affected egress: `complete`, `failed`, `aborted`, or `limit_reached` (`egressIds`). A final status does not mean a file was written; only `complete` has one. |
| `unchanged` | Nothing to do (`egressIds` of any existing recordings). |
| `failed` | Could not start or stop, or could not confirm the stop (`reason`). Recording may still be active: run `syncParticipant` or `reconcile()` again. |

[docs/recording.md](recording.md) explains every start, stop, and recovery rule.

### Recording job statuses

A `RecordingJob` stores LiveKit's egress status as a `RecordingJobStatus`:

| Status | Finished? | Meaning |
| --- | --- | --- |
| `starting` | No | LiveKit is starting the egress. It may already be capturing. |
| `active` | No | The egress is capturing. |
| `ending` | No | Capture has stopped and LiveKit is finalizing and uploading the file. |
| `complete` | Yes | LiveKit finished the upload. The only status with a file to retrieve. |
| `failed` | Yes | The egress failed. It may have written nothing or part of a file. |
| `aborted` | Yes | LiveKit aborted the egress. It may have written nothing or part of a file. |
| `limit_reached` | Yes | LiveKit ended the egress at a limit. It may have written nothing or part of a file. |
| `unrecognized` | No | A status this integration does not recognize. It is treated as possibly capturing, never as stopped. |

A job's status only moves forward, and once the integration asks a recording to stop, `stopRequested` stays `true`.

### `recordingFile(job)`

Returns the bucket key of a `complete` recording (the file LiveKit reported, else the requested path), or `undefined` for any other status. It does not check who may see the file; see [storage.md](storage.md#retrieve-a-recording).

## `consent-ledger-livekit/drizzle`

Persistent storage on SQLite, through a Drizzle database you create with better-sqlite3. It needs `drizzle-orm` 0.45 (an optional peer dependency) and never loads a driver itself.

| Export | Returns or value | Use it to |
| --- | --- | --- |
| `createDrizzleConsentStore(options)` | `DrizzleConsentStore` | Keep current decisions and receipt references |
| `createDrizzleRecordingJobStore(options)` | `RecordingJobStore` | Keep recording jobs and start records |
| `consentLedgerMigrations(dialect?)` | `ConsentLedgerMigrationConfig` (`{ migrationsFolder, migrationsTable }`) | Settings for Drizzle's `migrate()` that apply the integration's migrations, kept apart from yours. `dialect` may only be `'sqlite'`, the default. |
| `CONSENT_LEDGER_MIGRATIONS_TABLE` | `'__consent_ledger_migrations'` | The table Drizzle records the integration's migrations in |
| `sqliteTables` | Drizzle tables | Read the integration's rows with typed Drizzle queries. Write only through the stores. |
| `DrizzleStoreError` | Error class | See [Errors](#errors) |

```ts
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { consentLedgerMigrations } from 'consent-ledger-livekit/drizzle';

migrate(db, consentLedgerMigrations());
```

Both stores take `{ db, customerId, ledgerId }`. `db` is a Drizzle SQLite database on the synchronous better-sqlite3 driver, or a Drizzle transaction on one, so the store's writes commit or roll back with yours. Each store reads and changes only the rows of its customer and ledger. The consent store also has:

| Method | Returns | What it does |
| --- | --- | --- |
| `listReceipts({ sessionId?, participantId?, unresolved? })` | `Promise<ConsentReceipt[]>` | Receipt references, including replaced decisions and ended meetings, oldest first. Supply a `sessionId`, a `participantId`, or `unresolved: true`. `unresolved: true` returns only receipts that are not `confirmed`. |
| `listCurrent({ purposeId? })` | `Promise<ConsentSubmission[]>` | Every current decision in meetings that have not ended. Pass the store as the controller's `decisions`. |

A `ConsentReceipt` keeps the choice and notice version only until the receipt is confirmed; Consent Ledger then holds the decision.

[docs/storage.md](storage.md) covers setup, recovery, and retention.

## Main types

**`ConsentDecision`** (what you pass to `submitDecision`):

| Field | Type | Rule |
| --- | --- | --- |
| `sessionId` | `string` | One per meeting, never reused. Use the LiveKit room name. |
| `participantId` | `string` | The participant's opaque ID. Use the LiveKit identity. |
| `purposeId` | `string` | What the recording is for, such as `meeting-recording` |
| `noticeVersion` | `string` | The version of the notice the participant was shown |
| `revision` | `number` | A positive safe integer, greater than the participant's current revision |
| `choice` | `'accept' \| 'decline' \| 'withdraw'` | What they chose |

**`ConsentSubmission`** (what the client returns): `{ submissionId, decision, source, confirmation }`. `source` is `'ledger'` for the Consent Ledger adapter (`'fake-ledger'` is for an adapter that simulates Consent Ledger, such as in tests). `confirmation.status` is:

| Status | Meaning | Permits recording? |
| --- | --- | --- |
| `confirmed` | Consent Ledger stored it and the record read back matched (`recordId`) | Yes, for an acceptance |
| `pending` | Not confirmed yet. Every decision starts as `pending` with no record ID when it becomes current, before it is sent. Once Consent Ledger accepts the write, the record ID is added. A `pending` receipt without a record ID may never have reached Consent Ledger. | No |
| `failed` | Consent Ledger rejected it, or a different record is stored under its ID | No |
| `unknown` | The write's outcome could not be determined; needs an operator. It is never sent again automatically. | No |

A `confirmed` receipt is not read from Consent Ledger again. Declines and withdrawals block recording in every status.

**`ConsentPermission`**: `{ permitted: true }` or `{ permitted: false, blocked: [{ participantId, reason }] }`, where `reason` is a `BlockReason`: `missing`, `declined`, `withdrawn`, `unconfirmed`, or `unavailable` (the store could not be read).

## Exported types

`consent-ledger-livekit`:

| Type | What it is |
| --- | --- |
| `ConsentDecision`, `ConsentChoice`, `ConsentScope` | A decision, its choice, and the `{ sessionId, participantId, purposeId }` it applies to |
| `ConsentSubmission`, `Confirmation` | A current decision with its receipt status |
| `PermissionRequest`, `ConsentPermission`, `BlockReason` | `checkPermission` input and result |
| `ConsentClient`, `CreateConsentClientOptions`, `ConsentListener` | The consent client, its options, and a `subscribe` listener |
| `ConsentLedgerAdapter`, `ConsentAdapterContext` | The interface an adapter implements, and the context each call receives (`submissionId`, `signal`, `deadline`, and `accepted(recordId)`, to call as soon as Consent Ledger accepts the write) |
| `ConsentStateStore`, `CurrentDecisionSource` | The interfaces a consent store implements: `get`, `install`, `settle`, `deleteSession`, and `listCurrent` |
| `LedgerConsentAdapterOptions` | `createLedgerConsentAdapter` options |
| `LedgerConsentMapping`, `LedgerMappingInput`, `ProposedLedgerMappingOptions`, `ReceiptFields` | The mapping function type, its input, `proposedLedgerMapping` options, and what `readReceiptFields` returns |
| `HttpLedgerClient`, `HttpLedgerOptions`, `LedgerRequestOptions` | The HTTP client, its options, and the per-request `{ signal }` |
| `LedgerReadResult`, `LedgerWriteResult`, `LedgerRecord`, `LedgerWritePayload` | Read and write results, a stored record, and a write body |
| `LedgerAction`, `LedgerCategory`, `LedgerSurfaceKind`, `LedgerHttpErrorCode` | The action, category, and surface kind values the client writes, and `LedgerHttpError` codes |

`consent-ledger-livekit/livekit`:

| Type | What it is |
| --- | --- |
| `RoomTokenConfig`, `RoomTokenOptions` | `createRoomToken` input |
| `RecordingController`, `RecordingControllerOptions`, `ParticipantEgressClient` | The controller, its options, and the part of LiveKit's `EgressClient` it uses |
| `RecordingTarget`, `RecordingOutputTarget` | `{ room, participantId }`, and what `output` receives (with `recordingId`) |
| `RecordingSyncResult`, `RecordingReconcileReport`, `RecordingWebhookEvent` | Sync and reconcile results, and the webhook fields the controller reads |
| `RecordingJob`, `RecordingJobStatus`, `RecordingJobStore` | A participant egress as stored, its status, and the job store interface |
| `RecordingStart`, `RecordingStartIntent`, `RecordingStartResolution` | A start record, saved before LiveKit is asked to start, and its outcome: `requested`, `started`, `not-started`, or `unmatched` |

`consent-ledger-livekit/drizzle`:

| Type | What it is |
| --- | --- |
| `DrizzleStoreOptions`, `DrizzleConsentStoreOptions`, `DrizzleRecordingJobStoreOptions` | `{ db, customerId, ledgerId }` |
| `DrizzleDatabase`, `DrizzleSqliteDatabase` | A Drizzle SQLite database or transaction on a synchronous driver |
| `DrizzleConsentStore` | The consent store, with `listReceipts` and `listCurrent` |
| `ConsentReceipt`, `ConsentReceiptFilter` | A receipt reference and the `listReceipts` filter |
| `ConsentLedgerMigrationConfig` | What `consentLedgerMigrations()` returns |
| `SqliteTables` | The type of `sqliteTables` |

## Errors

| Error | Thrown by | Means | Suggested response |
| --- | --- | --- | --- |
| `ConsentValidationError` | `createConsentClient`, the consent client's methods, and the SQLite consent store's methods | Bad input or options, or a revision not greater than the current one | HTTP 400 or 409; ask the caller to reload |
| `ConsentStoreError` | Consent client | The store failed; the original error is its `cause` | HTTP 503; nothing was confirmed |
| `DrizzleStoreError` | SQLite stores | A query failed or a row was invalid. Has `code` (a SQLite result code such as `SQLITE_BUSY`), `table`, `constraint`, and `dialect`, never row values. | Log the code; check that the database file is writable and not locked by another server |
| `LedgerHttpError` | `createHttpLedgerClient` (`invalid-settings`) and `readRecord` | Bad Consent Ledger settings, an invalid record ID, or Consent Ledger could not be read. Has a `code`, and `status` for HTTP errors. Writes never throw: they return `rejected` or `unknown`. | Inside the adapter this becomes a receipt status, not an exception |
| `TypeError` | The other factories, `createRoomToken`, `syncParticipant`, and the job stores' methods | A missing or invalid option or input | Fix the configuration or the input |
