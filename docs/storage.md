# Storage

The integration handles three kinds of information, and each has its own home.

| Information | Where it goes |
| --- | --- |
| Consent history | Enzuzo Consent Ledger, through its API |
| Current decisions, receipt references, and recording state | A SQLite database on your server, in four tables the integration owns |
| Recorded audio and video | A private storage bucket you choose |

The integration reads and writes consent history only through Consent Ledger's API. [architecture.md](architecture.md) shows how the stores fit with the rest of the integration.

**Integration storage and meeting app storage.** This page covers the integration's own tables, which your backend creates with `consentLedgerMigrations()`. The bundled meeting app keeps these tables and its own (invitations, sessions, meetings, and decision requests) in one SQLite file that it creates on start; [demo/README.md](../demo/README.md) covers that file.

## Why the integration keeps its own state

Consent Ledger keeps the history of decisions. To control recording, your application also needs the latest decision it received, which recordings are active, and which work is unfinished. When a participant withdraws:

1. The withdrawal is saved as the participant's current decision before Consent Ledger is contacted. From then on, recording is not permitted.
2. The recording controller saves that the recording must stop and requests a LiveKit stop. This does not wait for Consent Ledger and runs alongside the Consent Ledger write.
3. The withdrawal is sent to Consent Ledger once, and the record ID is saved as soon as Consent Ledger accepts the write.
4. Both outcomes are saved as they become known: LiveKit's status for the recording, and Consent Ledger's receipt for the decision.

If Consent Ledger is unavailable, the withdrawal is still saved and the stop is still requested. The receipt stays unconfirmed, and the integration never sends it again. If LiveKit fails or does not answer the stop, the recording can stay active until `reconcile()` requests the stop again. After a restart, the next process finds the saved state in the database: the current decision, whether Consent Ledger has confirmed it, the recording job, and its last known status. Anything that was not yet saved when the process stopped, such as a LiveKit answer that never arrived, is resolved by `reconcile()`.

Starting a recording works the same way. Before asking LiveKit to start a participant's recording, the controller saves a start record. If LiveKit's answer is lost, the next sync or `reconcile()` finds the recording in LiveKit's egress list by its requested file name, and no second recording is started meanwhile.

This is working state for controlling the system, not a consent history. Permission comes only from the current decision: an `accept` whose receipt is confirmed. It never comes from receipt references, recording jobs, a Consent Ledger category, or an older Consent Ledger record, so an older confirmed acceptance never overrides a newer withdrawal.

## Set up SQLite

`consent-ledger-livekit/drizzle` keeps this state in a SQLite database through [Drizzle ORM](https://orm.drizzle.team). Install `drizzle-orm` 0.45 and `better-sqlite3`, then open the database, apply the integration's migrations, and create the two stores:

```ts
import { mkdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createConsentClient } from 'consent-ledger-livekit';
import { createRecordingController } from 'consent-ledger-livekit/livekit';
import {
  consentLedgerMigrations,
  createDrizzleConsentStore,
  createDrizzleRecordingJobStore,
} from 'consent-ledger-livekit/drizzle';

mkdirSync('data', { recursive: true, mode: 0o700 });   // the folder must exist before SQLite opens the file
const sqlite = new Database('data/consent-ledger.sqlite3');
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('busy_timeout = 5000');
const db = drizzle({ client: sqlite });
migrate(db, consentLedgerMigrations());   // creates or upgrades the integration's tables

// One store per customer and ledger; ledgerId is the one the HTTP Consent Ledger client uses.
const store = createDrizzleConsentStore({ db, customerId, ledgerId });
const consent = createConsentClient({ ledger, store });
const recording = createRecordingController({
  consent, egress, purposeId: 'meeting-recording', output,
  jobs: createDrizzleRecordingJobStore({ db, customerId, ledgerId }),
  decisions: store,
});
```

| Function | Use it to |
| --- | --- |
| `createDrizzleConsentStore({ db, customerId, ledgerId })` | Keep current decisions and receipt references, including `listReceipts` and `listCurrent` |
| `createDrizzleRecordingJobStore({ db, customerId, ledgerId })` | Keep recording jobs and start records |
| `consentLedgerMigrations()` | Settings for Drizzle's migrator that apply the integration's own migrations, recorded in `__consent_ledger_migrations` apart from your application's |
| `sqliteTables` | Typed table definitions, for reading the integration's rows with Drizzle queries |

- **Customer and ledger scoping.** Each store reads and changes only the rows of the customer and ledger it was created for.
- **Transactions.** Writes that touch two tables run in one transaction that takes SQLite's write lock first (`BEGIN IMMEDIATE`). A write that finds the lock busy is retried a few times and then fails with `SQLITE_BUSY`, changing nothing. `db` may also be a Drizzle transaction: the store's writes then become savepoints of your transaction.
- **Stored values.** The ledger ID is lowercase UUID text, timestamps are ISO 8601 UTC text with milliseconds, `stop_requested` is 0 or 1, and the revision is an integer that a CHECK keeps an integer.
- **Your own schema.** Do not add the integration's table definitions to your own drizzle-kit schema, which would generate a second `CREATE TABLE` for them.
- **Errors.** The stores throw `DrizzleStoreError`, which keeps only SQLite's error code and the table and constraint names, never row values.

**One server per database file.** SQLite has one writer per file. Run the integration on one server; several processes on that server can share the file. Keep the file on persistent storage and back it up like any other application database. The supported driver is better-sqlite3 (13 or newer, which needs Node.js 22.14 or newer); other SQLite drivers are not supported. Back up a live database with SQLite's online backup (for example the `sqlite3` command's `.backup`), or stop the process first: in WAL mode, recent writes can still be in the `-wal` file.

**Persistent storage is required in production.** Without the job store, a restarted process does not know which recordings are running or where their files are; without `decisions`, `reconcile()` cannot find the participants whose recordings it must stop. `createMemoryConsentStore()` and `createMemoryRecordingJobStore()` keep that state in process memory, which a restart loses: use them only in tests.

## After a restart, and on an interval

`recording.reconcile()` finishes work that a restart, a missed event, or a failed call left behind:

```ts
// Monitor the result: unresolved receipts need an operator, and a rejected run means some state could not be read.
const check = () => recording.reconcile().then(
  ({ unresolved }) => { if (unresolved.length > 0) logger.warn('consent receipts need follow-up', { count: unresolved.length }); },
  (error) => logger.error('reconcile failed', { name: error.name }),
);
await check();
setInterval(check, 60_000);
```

In order, it:

1. **Requests stops first**, before any Consent Ledger call. Every participant whose current decision blocks capture, every job LiveKit has not reported as finished, and every start whose outcome is unknown is synced. Recordings that consent no longer permits are stopped, including room composites in their rooms. A start whose outcome is unknown is matched to the room's egress list by its requested file name: when found, its egress is saved as a job; when the grace period (`startGraceMs`, 120 seconds by default) passes without it, the start is closed. Until then no new start is made for that participant.
2. **Reads unconfirmed receipts again.** Nothing is sent to Consent Ledger again.
3. **Starts recording for live acceptances** that this controller saw become current, whose receipt is now confirmed, that are still current, and whose participant is not recording. With `startOnConsent: false` there are none.
4. **Returns `unresolved`**: current decisions whose receipt only an operator can resolve (`unknown` or `failed` receipts, and `pending` ones without a record ID).

If the current decisions, the unfinished jobs, or the unresolved start records cannot be read, `reconcile()` still runs step 1 for the participants the other lists name, then rejects with an error that names each list it could not read. It skips steps 2 and 3, because both can start recording.

Apart from step 3, recovery never starts a recording: an acceptance found after a restart is started by the next consent change, `participant_joined` webhook, or `recording.syncParticipant` call. `store.listReceipts({ unresolved: true })` lists unconfirmed receipts across meetings so an operator can follow them up; the integration never re-sends them.

The grace period must exceed the time from saving a start record to LiveKit's answer. With livekit-server-sdk 2.19.1 defaults on LiveKit Cloud that is about 70 seconds, which the 120-second default covers. If you raise the client's `requestTimeout`, keep `startGraceMs` above twice its time for one request plus a few seconds.

## Sessions

Session IDs must never be reused. A LiveKit room name qualifies only if your application never reuses it: a reused name would merge two meetings' receipts, jobs, and recording starts. Use opaque IDs, not names or email addresses, for rooms and participant identities, because they are copied to Consent Ledger, LiveKit, these tables, and logs.

Current decisions are deleted when the session ends. Only `endSession` and LiveKit's `room_finished` webhook end a session. If your application may miss that webhook, also call `endSession` from your own meeting lifecycle.

## Recordings

- **You choose and manage the bucket.** LiveKit egress uploads to the destination returned by your `output` function. Keep the bucket private and decide its access policy, encryption, backups, lifecycle, and deletion.
- **The integration stores only the reference and status.** A recording job holds LiveKit's egress ID, the requested path, the file LiveKit reported, and the status. The integration never reads, lists, moves, or deletes objects, and never stores the output settings, which carry upload credentials.
- **Name files from the recording ID.** `output` receives a new random `recordingId` for each recording. Build the file name from it, for example `recordings/${recordingId}.mp4`, and keep participant identities out of object keys. The same participant can be recorded more than once in a meeting (accept, withdraw, accept).
- **Forward LiveKit's egress webhooks** to `recording.handleWebhookEvent` after verifying them with `WebhookReceiver` ([LiveKit webhooks](recording.md#livekit-webhooks)).
- **A withdrawal revokes permission and requests a stop.** Capture ends once LiveKit stops the egress, which takes time and can fail until `reconcile()` retries it. A withdrawal does not delete what was already recorded.
- **One recording purpose per room.** A purpose labels consent; it does not select media tracks. Room-composite egress is stopped when a participant in the room is not permitted to be recorded, but it is not saved as a job.

### Retrieve a recording

Your application gets recordings from your bucket. Consent Ledger holds the consent record, the recording jobs say which file belongs to whom and whether it finished, and the bucket holds the file. The code below uses the AWS SDK for JavaScript (`npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner`), which also works with S3-compatible providers such as Cloudflare R2 when you set their endpoint.

```ts
import { recordingFile } from 'consent-ledger-livekit/livekit';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// 1. Your own check: is the signed-in user allowed to see this participant's recordings in this meeting?
await authorizeRecordingAccess(user, sessionId, participantId);

// 2. Find the files. `jobs` is the store created for this customer and ledger.
const files = (await jobs.list({ room: sessionId, participantId }))
  .map((job) => ({ egressId: job.egressId, key: recordingFile(job) }))
  .filter((file): file is { egressId: string; key: string } => file.key !== undefined);

// 3. A short-lived link to each one, built with a key that can read the bucket.
const s3 = new S3Client({ region });
const links = await Promise.all(files.map(async ({ egressId, key }) => ({
  egressId,
  downloadUrl: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 300 }),
})));
```

- **Recording permission is not viewing permission.** Who may watch or download a recording is your application's decision.
- **Use `recordingFile(job)`.** It returns a key only for a `complete` job and prefers the file LiveKit reported.
- **Keep two keys.** The key LiveKit uploads with should only write to the recordings prefix where the provider allows it. Reading uses a separate key held only by your backend. Cloudflare R2 has no write-only token: its narrowest upload token, Object Read & Write scoped to one bucket, can also list and read every object in that bucket. On R2, give LiveKit a dedicated private bucket that holds only recordings, and read it with a separate Object Read only token.
- **A signed link works for anyone who has it until it expires.** Build it only after authorizing, keep it short-lived, and keep it out of logs.

## Retention and deletion

- Current decisions are deleted when the session ends.
- Receipt references, recording jobs, and recording starts are kept until your application deletes them. They link Consent Ledger record IDs to participants and participants to recording files.
- The integration never deletes recording files. Use your bucket's lifecycle rules or your own job for that; deleting a file does not delete its row, and deleting a row does not delete Consent Ledger records or files.

These deletions remove only data in your database and bucket. They do not delete or change Consent Ledger records, which the API cannot delete, and they do not remove copies held elsewhere, such as backups, logs, or LiveKit's own records.

To delete a meeting's or a participant's working state, for example after an erasure request, wait until the meeting has ended and its jobs have finished, delete the files in your bucket first, then delete the rows, always naming the customer and ledger:

```sql
-- One meeting
DELETE FROM recording_jobs   WHERE customer_id = ? AND ledger_id = ? AND session_id = ?;
DELETE FROM recording_starts WHERE customer_id = ? AND ledger_id = ? AND session_id = ?;
DELETE FROM consent_receipts WHERE customer_id = ? AND ledger_id = ? AND session_id = ?;
-- One participant, across meetings: the same three statements with participant_id = ?
```

## Logging

Never log database errors' details or parameters, anything returned by `output` (it holds upload credentials), Consent Ledger read tokens, LiveKit API secrets, join tokens, webhook `Authorization` headers, full webhook bodies, or full Consent Ledger records. Treat participant IDs, session IDs, and storage references as personal data. Prefer egress IDs and submission IDs for correlating logs.
