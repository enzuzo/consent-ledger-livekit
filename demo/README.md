# Consent Ledger LiveKit Meeting Application

The Consent Ledger LiveKit Meeting Application is a small web meeting application for invited people. Participants join live audio and video through LiveKit, read your recording notice, and accept, decline, or withdraw recording consent. Each decision is saved in a SQLite database and sent to Enzuzo Consent Ledger as a receipt. A participant may be recorded only after Consent Ledger confirms their acceptance and while the host has recording on. The host sees each participant's decision, its Consent Ledger confirmation, whether recording is permitted, and whether they are actually being recorded. Everyone can download their history as JSON.

The application lives in `demo/`: a Node server (`server/`), a React page (`client/`), and code both share (`shared/`). It uses the integration's SQLite stores (`consent-ledger-livekit/drizzle`) and recording controller (`consent-ledger-livekit/livekit`). It is not part of the `consent-ledger-livekit` package, and the package does not depend on it. [../docs/architecture.md](../docs/architecture.md) shows how the pieces fit together.

## Install

Node 22.14 or newer. From the repository root:

```sh
npm ci                     # the integration, the server, and the test tools
npm --prefix demo ci       # the browser packages
```

## Local test mode

Try the workflow without any service accounts:

```sh
npm run meeting-demo:local
```

It builds the page, serves it at `http://127.0.0.1:8787`, and prints a single-use host code. It does not read `.env` and never contacts Consent Ledger, LiveKit, or a bucket.

What is simulated in this mode:

- **Consent Ledger.** A local stand-in on this computer answers instead. Receipts are confirmed against it, and the page and reports label them as simulated.
- **Database.** An in-memory SQLite database with the same tables as the server's file. Everything is discarded when the process stops, and a restart prints a new host code.
- **Recording notice.** No notice is configured. The page shows a placeholder, labeled "Local test placeholder", with the version `local-test-placeholder`. It is not a recording notice.
- **Audio and video.** None. `npm run meeting-demo:local-media` adds a real call through a LiveKit project, and reads only `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` from `.env`.
- **Recording.** Never, in either command.

To use it, sign in with the host code (all 39 characters, including hyphens). On the **Guests** tab, create a guest link for each person and open each one in a different browser or browser profile (tabs in one profile share a sign-in). On the **Meetings** tab, create a meeting. Each guest enters a display name and chooses Accept, Decline, or Withdraw, and the host's **Participants** tab updates within a few seconds. Stop with Ctrl+C.

## Settings

`npm run meeting-demo:server` and `npm run meeting-demo:admin` load `.env` from the repository root (start from `.env.example`). On a host, provide the same settings from its secret store. Never commit `.env` or share its values. The server refuses to start, naming the setting, when a required setting is missing or invalid. It never falls back to local test mode or to built-in values.

| Setting | Required | Meaning |
| --- | --- | --- |
| `CONSENT_LEDGER_CUSTOMER_ID` | Yes | Your Consent Ledger customer ID. Saved with every decision. |
| `LEDGER_ID` | Yes | The ledger's UUID. |
| `LEDGER_BASE_URL` | Yes | The Consent Ledger API base URL (`https://`). |
| `LEDGER_READ_TOKEN` | Yes | A Consent Ledger read token, used to read receipts back. |
| `CONSENT_LEDGER_DEMO_NOTICE_FILE` | Yes | A text file holding your organization's approved recording notice, shown to participants exactly as written (at most 20,000 characters). The server refuses to start if it is not set, cannot be read, or is empty. The application ships no notice text. |
| `CONSENT_LEDGER_NOTICE_VERSION` | Yes | The version of that notice, at most 100 characters. Saved with every decision. Change it whenever the notice text changes. |
| `CONSENT_LEDGER_DEMO_ORIGIN` | Yes | The exact address people open, such as `https://meet.example.com`. `http://` is allowed only for `localhost` or `127.0.0.1`. Only requests from this origin can change anything. |
| `CONSENT_LEDGER_SQLITE_PATH` | No | The SQLite database file. Default `data/consent-ledger.sqlite3`, relative to the folder the server starts in (the repository root with the npm scripts). |
| `CONSENT_LEDGER_DEMO_HOST` | No | The IP address to listen on. Default `127.0.0.1`. |
| `CONSENT_LEDGER_DEMO_PORT` | No | The port to listen on. Default `8787`. |
| `CONSENT_LEDGER_DEMO_TRUST_PROXY` | No | `true` only behind a reverse proxy that appends the client address to `X-Forwarded-For`, so rate limits see real addresses. Default `false`. |
| `CONSENT_LEDGER_DEMO_MEDIA_ENABLED` | No | `true` offers live audio and video through LiveKit. Default `false`. |
| `LIVEKIT_URL` | With media | Your LiveKit project address, `wss://` or `https://` with no path (`ws://` only for a server on this computer). |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | With media | A LiveKit API key and secret. They also sign webhooks. |
| `CONSENT_LEDGER_DEMO_RECORDING_ENABLED` | No | `true` lets the host turn recording on. Requires live media and the bucket settings below. Default `false`. Each meeting keeps the value it was created with. |
| `LIVEKIT_EGRESS_S3_BUCKET` | With recording | The private bucket LiveKit uploads recordings to. |
| `LIVEKIT_EGRESS_S3_ACCESS_KEY`, `LIVEKIT_EGRESS_S3_SECRET` | With recording | The upload key LiveKit uses. The server never uses it to read. |
| `LIVEKIT_EGRESS_S3_ENDPOINT` | With recording, except on AWS | The provider's `https://` endpoint with no path. Leave it empty for AWS. |
| `LIVEKIT_EGRESS_S3_REGION` | On AWS | The bucket's region. With an endpoint it is optional; for a Cloudflare R2 endpoint it defaults to `auto`. |
| `CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY`, `CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET` | No | A separate read-only key for the recordings bucket. Set both or neither, and only with recording on. Lets the host open recordings and the operator list the bucket. |
| `LEDGER_RECORD_ID` | No | Used only by `--preflight`: an existing Consent Ledger record to read as a check. |

The invitation commands (`--invite`, `--list-invitations`, `--revoke`, `--revoke-all`) need only `CONSENT_LEDGER_CUSTOMER_ID`, `LEDGER_ID`, and `CONSENT_LEDGER_SQLITE_PATH`. `--preflight` and `--list-bucket` read every server setting and fail on the same missing or invalid settings the server would. `--preflight` also reads the notice file.

## Operation

### Check the settings

```sh
npm run meeting-demo:admin -- --preflight
```

Preflight needs every server setting listed above and a readable, non-empty notice file. The database does not have to exist yet: preflight never creates it. Before the server's first start, the database check reports "Not checked" and does not count as a failure. Once the file exists, preflight opens it and fails if any of the integration's or the application's tables is missing.

It then makes read-only checks against your services:

- **Consent Ledger:** reads the record in `LEDGER_RECORD_ID`, only when that setting is set. Without it, Consent Ledger is not contacted. Write access is never checked; the first decision shows whether writes work.
- **LiveKit** (with live media on): asks for a room that does not exist, to check that `LIVEKIT_URL` answers and accepts the API key and secret.
- **LiveKit Egress** (with recording on): lists egress for a room that does not exist, to check that the key can use the recording API.
- **Recordings bucket** (when the read key is set): lists `consent-ledger-demo/` and asks for a file that does not exist, to check that the read key can list and read.

It creates no room, recording, or Consent Ledger record, and prints no setting values. It cannot check that LiveKit can upload to the bucket, that a bucket lifecycle rule exists, or that LiveKit can reach your webhook address: only a real recording and real webhook deliveries show those. Run preflight again after the first start to check the tables.

### Start the server

```sh
npm --prefix demo run build     # once, and after each update: builds the page into demo/dist/client
npm run meeting-demo:server
```

The server serves the page and the API on one origin. It creates the SQLite file, its folder, and its tables when they are missing. For page development, run `npm --prefix demo run dev` beside it and set `CONSENT_LEDGER_DEMO_ORIGIN=http://localhost:5173`. Never expose the Vite development server to the internet.

Stop the server with Ctrl+C or a stop signal. It refuses new requests, gives work in progress up to 25 seconds, and asks LiveKit to stop every recording it may have started, because nobody can withdraw while it is down. If a stop cannot be confirmed in that time, the server says so, and LiveKit may keep recording until the server starts again and reconciles it.

### Invite the host

```sh
npm run meeting-demo:admin -- --invite host --name "<display name>"
```

The code is printed once, works once in one browser, and lasts 24 hours by default (`--hours`, 1 to 168). Send it privately. Admin commands may run while the server runs.

### Guest links

The host invites everyone else from the **Guests** tab. Each **Create guest link** makes a link for one person. It works once and lasts 24 hours. The server stores only a hash of the code, so only the page that created the link can show it again (with **Copy link**) until the link is used, revoked, or expires, or that page is reloaded. The code travels after `#` in the link, so it is not sent to the server in the address and does not appear in server access logs.

The guest opens the link and enters the name others will see. Nothing checks that name. A guest who signs in while a meeting is open joins it at once; otherwise they join the next meeting. The Guests tab shows each link as Not joined yet, Joined, Session ended, Revoked, or Expired. A browser session lasts at most 12 hours. A link cannot sign anyone in twice, so a guest whose session ended needs a new link. Up to 50 people can be invited at a time, counting unused links.

An operator can also invite a participant with a fixed name and ID:

```sh
npm run meeting-demo:admin -- --invite participant --name "<display name>" --participant-id <opaque-id>
npm run meeting-demo:admin -- --list-invitations
```

Use opaque participant IDs, not names or email addresses: they are copied to Consent Ledger, the database, and logs, and everyone in a call can see them. Without `--participant-id`, one is generated. People invited from the terminal join meetings created after their invitation.

### Revoke access

The host revokes a guest link on the Guests tab. This ends that guest's browser session at once, asks LiveKit to stop any recording of them in the open meeting, and the server's next call check (within about five seconds) removes them from the call.

From the terminal:

```sh
npm run meeting-demo:admin -- --revoke <participant-id>
npm run meeting-demo:admin -- --revoke-all
```

A terminal revocation takes effect for the running server at once: the person's browser session no longer counts, so they are no longer permitted to be recorded. The server acts on it at its next call check, within about five seconds, by removing them from the call, which ends their participant recording on LiveKit. The recording reconciliation (about every 30 seconds) also stops any recording of them that is still running.

### Meetings and consent

On the **Meetings** tab the host clicks **New meeting**. One meeting is open at a time, and each gets a new session ID, so no earlier choice carries over. The notice text and version are fixed for the meeting when it is created.

Each participant reads the notice and chooses **Accept recording**, **Decline recording**, or, after accepting, **Withdraw permission**. The server saves the decision in SQLite first and answers at once. Consent Ledger's write and read-back then continue in the background. The participant's page shows the saved choice, its Consent Ledger confirmation (Pending, then Confirmed with the record ID), whether recording is permitted, and whether they are being recorded. A repeated click or retry with the same request returns the first result instead of writing again.

If a decline or withdrawal reaches the server but cannot be saved, recording permission is blocked until a newer choice is saved. The earlier acceptance still shows as the current decision, but it no longer permits recording.

**End meeting** refuses new choices, waits for choices being saved, asks LiveKit to stop every recording in the meeting, and then closes the LiveKit room, which disconnects everyone and ends any recording still in it. If the room cannot be closed, the host is told, and LiveKit closes it once everyone has left.

### Recording switch

With recording enabled, the host has **Start recording** and **Stop recording** buttons. The switch is stored in the meeting, so it survives a restart. Recording happens on LiveKit's servers, not in the browser: each recorded participant gets their own MP4 file of their microphone and camera.

A participant is permitted to be recorded only while all of these hold, and they are checked again before every start:

1. The meeting is open and the host's recording switch is on.
2. The participant has a valid browser session, so they can reach Withdraw.
3. Their current decision is an acceptance, and Consent Ledger has confirmed it by read-back.
4. No newer decline or withdrawal is waiting to be saved.
5. They are in the call and publishing at least one track.

A confirmed acceptance permits recording; it does not guarantee that a recording starts. Starts happen only from the server's check of the call, which runs every five seconds (and sooner after a LiveKit webhook reports a join or a new track). A start can fail or be delayed, for example when LiveKit refuses the request or the participant is not publishing. The **Participants** tab shows the actual recording state. A permission check that takes longer than three seconds counts as not permitted.

**Stopping a recording.** A decline or withdrawal immediately revokes permission. As soon as the server has saved it, it sends LiveKit a stop request without waiting for Consent Ledger. The stop request and the Consent Ledger write run independently of each other, so neither is guaranteed to reach its service first. A recording does not end instantly: LiveKit takes a moment to stop and finish the file, and the page shows Stopping until LiveKit reports a final status.

If LiveKit does not answer or refuses a stop request, the recording can stay active until a later check succeeds. The server retries it at its call check (every five seconds, while the recording switch is on and the participant is still publishing) and at its recording reconciliation (about every 30 seconds). Ending the meeting closes the LiveKit room, which ends every recording in it.

The host and operator can also stop recordings:

- **Stop recording** turns the switch off and asks LiveKit to stop every recording in the meeting. If a stop cannot be confirmed, the host is told and the server keeps checking.
- **Revoke** on the Guests tab, or `--revoke` in the terminal, removes the person's permission and access (see [Revoke access](#revoke-access)).
- **End meeting** closes the LiveKit room.
- **Stopping the server** asks LiveKit to stop every recording it may have started.

**Rejoining.** Leaving the call is not withdrawing. LiveKit ends a participant's recording when they leave. When they rejoin, a new recording, in a new file, is permitted only if their current decision is still a confirmed acceptance, their browser session is valid, and the host's recording switch is on. Someone who accepts again after withdrawing is likewise recorded only in a new file, under the same conditions.

### What the host sees

A meeting's page has these tabs:

- **Overview:** the call, the meeting's times, the notice version, the recording switch, the session ID, and **Export report (JSON)**.
- **Participants:** for each person, their decision, its Consent Ledger confirmation, recording permission (with the reason when blocked), and actual recording: Not started, Starting, Active, Stopping, Finished, Failed, or Unknown. Finished appears only after LiveKit reports a final status, never because a stop was requested.
- **Recordings** (with recording enabled): after **Show recordings**, each recording with its participant, status, and file. With a bucket read key, each finished file has an Open link that works for five minutes. Participants never get links.

While the page is visible, it asks the server for the saved state every three seconds, waiting longer between attempts when requests fail. If the server cannot be reached, it says so and keeps the last known values with their time.

### Receipts report

A participant clicks **Export JSON** on their **Consent record** tab and gets their own history. The host clicks **Export report (JSON)** and gets the whole meeting. The server builds the report from its stored records. It lists each saved decision (submission ID, participant, purpose, notice version, revision, choice, server times, Consent Ledger record ID, and confirmation status), requests that were not saved with their reason, and an `availability` section naming anything that makes it incomplete, such as pending receipts or a meeting still open. It identifies the notice by version and a SHA-256 hash of its text. It holds no credentials, codes, addresses, or media. It is an application report: it does not establish who anyone is or certify consent. Reports from local test mode carry `"localTest": true`.

To see a receipt as Consent Ledger stored it, read the record by its ID with your read token ([../docs/ledger.md](../docs/ledger.md)). The server keeps reading unconfirmed receipts in the background, with a growing pause up to 10 minutes. It never writes a decision to Consent Ledger twice.

## LiveKit webhooks

Webhooks are optional. The webhook endpoint exists only with live media on. In the LiveKit project, add `https://<your origin>/api/livekit/webhook` and sign it with the same API key as `LIVEKIT_API_KEY`. The server accepts an event only when LiveKit's signature matches. It ignores events for rooms that are not its meetings and ignores `room_finished`: only the host ends a meeting. It never starts a recording from an event. A join or a newly published track makes the server run its call check at once instead of at the next five-second tick, and an egress event saves that recording's latest status and file (and stops the recording if it is not permitted).

The server runs two periodic jobs whether or not webhooks are configured:

- **Call check, every five seconds,** while a meeting is open and live media is on. It lists who is in the call, removes anyone without a valid session or invitation, and, while the recording switch is on, checks each participant who is publishing: it starts a recording for one who is permitted and not recorded (including people who rejoin), and stops one who is no longer permitted. This is the only place recordings start.
- **Recording reconciliation, at the first check after startup and then about every 30 seconds,** with recording enabled. It reads LiveKit's egress list for recordings not yet finished and for current decisions that block recording. It saves each recording's status, end, and file (including recordings of people who have left), retries stops that did not succeed, and resolves starts whose outcome was unknown.

What changes without webhooks:

- A join or a new track is noticed at the next call check, so a permitted recording starts up to about five seconds later.
- A recording's final status and file are saved only by the reconciliation, so the host's **Actual recording** column and **Recordings** tab can lag by about 30 seconds.
- LiveKit keeps finished recordings in its egress list only for a limited time. If the server is stopped for longer than that without webhooks, a recording's end may never be saved, and it does not show as Finished.

Stop requests on decline, withdrawal, host revoke, switch off, and meeting end are sent by the server directly and do not depend on webhooks.

Cost of polling: one LiveKit API call every five seconds while a meeting is open, plus at least one per publishing participant on each check while the recording switch is on, plus the reconciliation's calls. With webhooks, LiveKit must be able to reach the server over the internet.

## Deployment

- **HTTPS.** Browsers allow the camera and microphone only on `https://` pages and on `localhost`. Put the server behind a reverse proxy that terminates TLS and forwards to it on `127.0.0.1`. Set `CONSENT_LEDGER_DEMO_ORIGIN` to the public `https://` origin. With an `https://` origin the session cookie is `Secure` and `__Host-` prefixed, and the server sends `Strict-Transport-Security`.
- **Proxy headers.** Set `CONSENT_LEDGER_DEMO_TRUST_PROXY=true` only when the proxy appends the client address to `X-Forwarded-For`. The proxy must pass the server's `Content-Security-Policy` and `Permissions-Policy` headers through unchanged. The page connects only to its own origin and to `LIVEKIT_URL` (plus LiveKit Cloud's regional servers under `livekit.cloud`).
- **One long-running process.** The server owns its SQLite file and runs background work (receipt follow-up, the call check, recording reconciliation). Do not run it on a static host or as short-lived functions.
- **Persistent storage.** Put `CONSENT_LEDGER_SQLITE_PATH` on a persistent local volume, not a network share or a container's temporary filesystem. The database holds participant IDs, display names, sign-in hashes, decision history, and recording references. The server creates the file readable by its own user only; keep it that way.
- **One server per database file.** While it runs, the server holds a lock on `<database path>.lock`. A second server on the same file refuses to start. The lock is released when the process ends, however it ends; the lock file itself may stay and is harmless. Admin commands may use the file while the server runs.
- **WAL files.** The database runs in SQLite's WAL mode, so recent changes can live in `<database path>-wal` and `<database path>-shm` beside the main file until SQLite folds them in. Keep these files with the database, never delete them while the server runs, and never copy the main file on its own.
- **Backups.** Use SQLite's online backup, which produces a consistent single-file copy while the server runs, for example `sqlite3 data/consent-ledger.sqlite3 ".backup backup.sqlite3"`. Alternatively, stop the server first and then copy the database file together with any `-wal` and `-shm` files. Never copy the files while the server runs. Protect backups like the database, and restore one only while the server is stopped.
- **Settings.** Provide settings from the host's secret store, not a copied `.env`. The npm scripts expect a `.env` file; with settings in the environment instead, start the server from the repository root with `node --import tsx demo/server/index.ts` (and admin commands with `node --import tsx demo/server/admin.ts`). Run `--preflight` on the host before the first start, and again after it.
- **LiveKit project.** Use a project for this application only, with automatic egress and agents turned off, so nothing records outside it. A self-hosted LiveKit server needs a valid TLS certificate, and recording needs LiveKit Egress beside it.

## Recordings and retention

LiveKit uploads each recording to `LIVEKIT_EGRESS_S3_BUCKET` as `consent-ledger-demo/<random recording ID>.mp4`. The file name never contains the participant ID; the database links each file to its participant. The server never writes to or deletes from the bucket.

**Bucket and keys.** Give LiveKit a dedicated private bucket that holds only recordings. Use one key for LiveKit's uploads and a separate read-only key (`CONSENT_LEDGER_DEMO_BUCKET_READ_*`) for the application's reading. On AWS, limit the upload key to `s3:PutObject` and the read key to `s3:ListBucket` and `s3:GetObject`, both on the `consent-ledger-demo/` prefix.

**Cloudflare R2.** The endpoint is `https://<account ID>.r2.cloudflarestorage.com` (with `.eu.` before `r2` for an EU bucket), and the region defaults to `auto`. R2 has no write-only token. The narrowest upload token, Object Read & Write scoped to one bucket, can also list and read every object in that bucket. R2 tokens cannot be limited to a prefix. So give LiveKit a dedicated private bucket holding only recordings, and create a separate Object Read only token for the application's bucket reading. Keep the bucket's public `r2.dev` address off.

**Viewing.** With the read key set, the host's **Recordings** tab gives five-minute links to finished files, and `npm run meeting-demo:admin -- --list-bucket` lists every file under `consent-ledger-demo/` with its size, time, and owner. A file marked "no recording record" is unknown to the database. Links are signed on the server; the secret never reaches the browser.

**Retention.** The application does not delete recording files. They are deleted after seven days only if you configure a lifecycle rule on the bucket that does so. On R2, in the dashboard: R2, your bucket, Settings, Object Lifecycle Rules, and add a rule for the prefix `consent-ledger-demo/` that deletes objects 7 days after upload. Or with Wrangler:

```sh
npx wrangler r2 bucket lifecycle add <bucket> expire-recordings-7d consent-ledger-demo/ --expire-days 7
npx wrangler r2 bucket lifecycle list <bucket>
```

Add `--jurisdiction eu` for an EU bucket. `--preflight` cannot check the rule. R2 usually removes an expired file within a day after it expires. Choose the retention period your recording notice states, and add the rule before the first real recording.

What the lifecycle rule does not touch:

- SQLite rows (decisions, receipt references, recording jobs, and this application's history) stay until you remove them. See [../docs/storage.md](../docs/storage.md) for retention and deletion of the integration's tables.
- Consent Ledger records are unchanged.
- After a file is deleted, its recording still shows on the host page, but its Open link fails.

To delete a recording sooner, delete `consent-ledger-demo/<recording ID>.mp4` from the bucket by hand. The recording ID is in the file name the host page shows. See [../docs/recording.md](../docs/recording.md) for how the recording controller works.

## Limitations

- **Testing status.** Live tests with Consent Ledger, LiveKit Cloud, and Cloudflare R2 were run on an earlier version of this application, before its storage moved to SQLite. The current SQLite version has been tested against local stand-ins for those services only, until it is tested against real services. Before relying on it, run `--preflight` and a first recording with your own services, and check the first file in the bucket by hand.
- **Access.** Invitation codes and guest links are restricted access for invited people. They are not an account system: no account recovery or single sign-on, and nothing establishes who a person is. Guests choose their own names. Anyone holding an unused link can join with it once, so send links privately.
- **Rate limits** are kept in memory: 30 sign-in attempts per network address and 100 in all every ten minutes, so a large group on one network may have to wait.
- **Participant recordings** contain one person's tracks. This is not acoustic isolation: anything their microphone picks up is in their file. Ask participants to use headphones.
- **File contents.** The application cannot tell whether a recording file plays or holds the right content.
- **Timing.** A confirmed acceptance can take a few seconds to start recording, and a start can fail. A stop request is sent at once, but LiveKit takes a moment to stop and finish a file, and a failed stop request leaves the recording running until a retry succeeds or the room is closed.
- **Crashes.** A clean stop asks LiveKit to stop every recording. After a crash, recordings continue on LiveKit until the server starts again and reconciles them, or until the participants leave or the room closes.
- **Disabling recording.** If `CONSENT_LEDGER_DEMO_RECORDING_ENABLED` is turned off while a meeting that may still be recorded has not ended, the server refuses to start. Start it once with recording enabled, end that meeting or turn its recording off, wait until its recordings show as finished, then disable recording.
- **Scale.** One server, one SQLite file, one open meeting at a time, and up to 50 invited people.
- **Rare outcomes.** A choice whose outcome the database could not record shows as "Outcome unknown" and is listed in the report. Consent Ledger's `recordedAt` time is not in the report; receipts are referenced by record ID.
- **Retention review.** This application keeps each decision's choice, revision, and notice version in its own `meeting_demo_requests` table for the report, after the integration's own tables drop them. Review that retention with the integration's tables.
