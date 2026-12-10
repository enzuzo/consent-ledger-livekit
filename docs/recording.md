# Recording controller

How `createRecordingController` from `consent-ledger-livekit/livekit` decides when to start and stop LiveKit recordings, what it saves, and how it recovers. For setup and the function list, see the [API reference](api.md#consent-ledger-livekitlivekit). For where files go and how to retrieve them, see [storage.md](storage.md#recordings).

The controller records each permitted participant separately with LiveKit participant egress, according to checked permission. Selecting a participant's tracks is not acoustic isolation: other voices picked up by that participant's microphone are in their recording. Starts and stops are requests to LiveKit, a remote service, and can fail or be delayed.

## Permission

- Only a current `accept` whose receipt is `confirmed` (written to Consent Ledger and read back matched) permits recording. A `pending`, `failed`, or `unknown` receipt never does.
- A confirmed acceptance permits a recording. It does not guarantee that one starts: LiveKit can refuse or fail the start, for example when the participant does not join within about 30 seconds.
- A consent read that fails counts as no permission.
- Permission is checked per participant. `consent.checkPermission` checks the participant IDs you pass, not everyone in the meeting.

## When recordings start

### Automatic starts

With `startOnConsent` at its default, `true`, the controller starts a recording automatically for a **live acceptance**: one this controller saw become current while it was subscribed. It starts once that acceptance's receipt is confirmed, however that happens: by its own read-back, by a receipt read again in `reconcile()` or by your code, or by another instance.

A receipt confirmed for any other acceptance, such as one a restart left behind, starts nothing by itself. An automatic start that was already made, including one whose outcome stayed unknown, is not made again.

### Explicit and webhook starts

These start a recording for anyone who is currently permitted and not already recorded, including someone who consented earlier:

- `syncParticipant(target)` called by your code.
- A `participant_joined` webhook, which runs `syncParticipant` for the participant who joined.

### Turning off automatic starts

`startOnConsent: false` turns off automatic starts from consent changes and from `reconcile()`. Stops still run. It does **not** prevent:

- an explicit `syncParticipant(target)` from starting a recording, for example after a host approves;
- a forwarded `participant_joined` webhook from starting a recording for a permitted participant.

If your application has its own recording rule, such as host approval or recording only some participants, apply it before the controller can start anything. For example, handle `participant_joined` yourself and call `syncParticipant(target, { start: false })`, which only checks and stops, until the rule allows a recording; then call `syncParticipant(target)`.

### File names

`output` receives a new random `recordingId` for each recording. Build the file name from it, so a second recording of the same participant never replaces the first and no identity appears in object keys.

## When recordings stop

### Decline or withdrawal

A decline or withdrawal becomes the participant's current decision before anything is sent to Consent Ledger, and it blocks recording immediately, whatever its receipt status. As soon as the controller hears the change, it asks LiveKit to stop the participant's egress, without waiting for Consent Ledger to confirm the decision. It also stops any room-composite egress in the room, because that captures everyone.

Keep in mind:

- The stop request and the Consent Ledger write run asynchronously. The integration does not guarantee which reaches its service first.
- A stop is a request. LiveKit takes time to end capture and finalize the file (`stopping`), and recording does not end instantly.
- Syncs for one participant run in order within a process. If a start for the same participant is in progress, the stop runs after it; the start checks consent again after LiveKit answers and stops the new egress if consent was withdrawn meanwhile.
- The controller hears consent changes only in its own process. A decision submitted on another instance is acted on by that instance's controller, by egress webhooks, and by `reconcile()`.
- A stop that fails or whose answer is lost can leave a recording active. The result is then `failed`. Run `syncParticipant(target)` or `reconcile()` to try again, and use an [emergency stop](#emergency-and-administrative-stops) if LiveKit keeps reporting capture.

### Participants who leave

LiveKit stops a participant egress by itself when its participant leaves the room ([LiveKit's participant egress](https://docs.livekit.io/transport/media/ingress-egress/egress/participant/)), so the controller does nothing on `participant_left` and asks LiveKit for nothing. The egress webhooks record the end and the file. When they are missed, for example because no webhook reaches a development machine, `reconcile()` records them: every unfinished job is checked against the room's egress list, which also shows egress that finished recently.

Leaving is not withdrawing: the decision stands for the rest of the meeting.

### Rejoining

When a participant comes back, a `participant_joined` webhook or an explicit `syncParticipant()` starts a new recording, in a new file, only if their current decision still permits it. If your application has its own recording rule, apply it as described in [Turning off automatic starts](#turning-off-automatic-starts).

### Egress started elsewhere

LiveKit's `egress_started` and `egress_updated` webhooks check a capturing egress against consent, whoever started it, and stop it if it is not permitted. They never start a recording. `egress_ended` records the final status and file.

## Emergency and administrative stops

Stop recordings through the controller in normal operation. When it cannot stop a recording, or you must end capture at once regardless of consent state, use LiveKit directly:

- **End the room.** Deleting the room with LiveKit's `RoomServiceClient.deleteRoom` ends every egress in it. LiveKit then sends `room_finished`, which ends the consent session.
- **Stop one egress.** `EgressClient.stopEgress(egressId)` stops a specific recording. The `egressIds` in a sync result and the job store's records name them.

The controller learns about these stops from the egress webhooks, or from `reconcile()`, which checks every unfinished job against LiveKit's egress list.

## Start records and uncertain starts

### Start records

Every start is first saved as a start record (recording ID, room, participant, purpose, requested file name, and time), and only then requested from LiveKit.

- If start records cannot be read or saved within two seconds, nothing is started and the result is `failed`.
- After saving its record and before asking LiveKit, the start lists the participant's egress again. If any of them may be capturing, for example one another instance started meanwhile, the new record is closed as `not-started` (LiveKit was not asked) and the result is `unchanged` with those egress IDs.
- The controller checks consent again just before asking LiveKit, and again after LiveKit answers. If a withdrawal arrived meanwhile, for example through another instance, it stops the new egress.
- Stops never wait for start records: a sync stops first and only then spends at most half a second matching start records.

Without a job store, start records are kept in the controller's memory. They are lost on restart, not shared with other instances, and dropped when their room finishes and an hour after a resolved start. Pass a job store on persistent storage in production; only tests and trials should leave it out.

### When LiveKit's answer is lost

If LiveKit's answer to a start is lost (the request throws, or the answer names no egress), LiveKit may still have started it. The result is `start-unknown` with the `recordingId`, never `failed`. Its start record stays `requested` until one of these happens:

- The room's egress list shows an egress for that participant with its requested file name. The start is then `started`, and the egress is saved as a job and checked against consent like any other.
- The grace period passes without one. The start is then `not-started`.

Until then no new start is made for that participant, by this instance or another one sharing the job store, and such syncs also answer `start-unknown`.

The file name used for matching is a file output's `filepath`, else a segment output's `playlistName` or `filenamePrefix`, else an image output's `filenamePrefix`. Stream URLs, which can carry stream keys, are never saved or compared.

A start whose output has no file name cannot be matched to an egress. It stays `requested` for the grace period and while any egress of the participant is unfinished, and is then closed as `unmatched`. That unblocks new starts without claiming that nothing was started (it may have created an egress that has since ended), and a live acceptance's automatic start is not made again after it.

### Grace period

The grace period, `startGraceMs`, defaults to 120 seconds. It must exceed the time from saving a start record to LiveKit's answer: the save (up to 2 seconds), a consent read, and two egress requests (the list taken just before the start, then the start itself), each with failover.

- With livekit-server-sdk 2.19.1 defaults on LiveKit Cloud, one request can take about 33 seconds (three attempts of 10 seconds, backoff, and up to 2 seconds to discover regions), so about 70 seconds in all.
- If you raise the client's `requestTimeout`, keep `startGraceMs` above twice its time for one request plus a few seconds.
- A start record's time comes from the clock of the instance that saved it, so keep instance clocks in agreement (for example through NTP). A skew larger than the slack between the grace period and that time can lead to a duplicate start.

## Recording jobs

With a job store (`jobs`), each participant egress is saved with its requested path, the file LiveKit reports, its status, and whether the integration asked it to stop.

- The stop request is saved before LiveKit is asked to stop.
- Saving a job never delays a start or stop by more than half a second.
- A job's status only moves forward, and `stopRequested` is never cleared.
- The SQLite job store keeps start records in the `recording_starts` table.

## Stop results

Stop results follow LiveKit's own statuses, from the stop response or the egress list, whichever is further along (the list can lag behind a stop). They cover every affected egress and list all their IDs: those the sync asked to stop, and any other egress of the participant, or room composite, that the new list shows as not finished.

- `stopping`: LiveKit accepted the stop, and at least one affected egress is `ending`: it is still finalizing the recording.
- `stopped`: every affected egress has a final status: `complete`, `failed`, `aborted`, or `limit_reached`. Only `complete` has a file to retrieve.
- `failed`: LiveKit still reports capture, reports a status this integration does not recognize, or cannot be reached. Recording may still be active.

## Recovery with `reconcile()`

`reconcile()` finishes work that a restart, a missed event, or a failed LiveKit call left behind. Run it at startup and on an interval ([docs/storage.md](storage.md#after-a-restart-and-on-an-interval)). In order, it:

1. Stops recordings that current decisions (`decisions`) do not permit, and checks unfinished jobs and every start whose outcome is unknown, listing their rooms.
2. Reads pending receipts that have a record ID again, without sending any decision again.
3. Starts a recording only for a live acceptance this process already wanted to start: its receipt is confirmed by now, it is still the current decision, and the participant is not recording. With `startOnConsent: false` there are none.
4. Reports `results`, and the `unresolved` receipts only an operator can resolve: `unknown`, `failed`, or `pending` without a record ID.

A participant whom nothing records while a start of theirs is unresolved is reported as `start-unknown` with that start's `recordingId`.

If it cannot read the current decisions, the unfinished jobs, or the start records, it still checks the participants the other lists name, then rejects with an error naming what it could not read (the original error is its `cause`), without re-reading receipts or starting anything.

## Concurrency and multiple instances

- Syncs for one participant run in order within a process.
- Across several instances sharing a job store, start records allow one unresolved start per participant, and each start lists LiveKit again after saving its record, so an instance does not start a participant that another has just started.
- A duplicate start remains possible if a start takes longer than the grace period or instance clocks disagree by more than its slack. Routing a room's events to one instance avoids even that.
- `close()` unsubscribes the controller from consent changes and forgets the automatic starts it was waiting to make. It does not stop active recordings, and `syncParticipant`, `handleWebhookEvent`, and `reconcile()` keep working.

## One recording purpose per room

`purposeId` labels consent; it does not select media tracks, and a participant egress records the participant's audio and video whatever the purpose.

- A controller refuses to start (`failed`) in a room where start records show a recording for another purpose that started or may have started: a start record that is `requested`, `started`, or `unmatched`. One that never reached LiveKit does not count.
- Running two purposes in one room is unsupported. A decline or withdrawal under either purpose stops the participant's egress whichever purpose started it, because both may capture the same media.
- The check needs a job store shared by both controllers, and two purposes' very first starts in a room at the same moment can both pass it.

## What the controller does not manage

Track and track-composite egress and web egress started elsewhere are not managed. Room-composite egress is never started; it is stopped whenever a sync finds a participant in the room who is not permitted, because it captures everyone.

## LiveKit behaviour to plan for

- The room must exist before egress starts.
- A participant egress waits about 30 seconds for that identity to join, then ends as failed ("participant … not found").
- A participant egress ends by itself when the participant leaves or the room is deleted.
- A room's egress list shows finished egress only for a limited time: open-source LiveKit forgets an ended egress after about 24 hours, and LiveKit Cloud does not document how long it keeps them. A job whose end no webhook reported and no `reconcile()` saw within that time stays unfinished in the job store, and `reconcile()` keeps checking it. Forward the egress webhooks and run `reconcile()` every minute to avoid that.
- On LiveKit Cloud the output needs an upload destination (S3, GCP, Azure, or Alibaba OSS). `S3Upload.endpoint` must start with `https://`, and `region` is required when no endpoint is set.

## Set up the controller

Every recording start goes through the controller, which checks consent first. Do not start participant egress for consented meetings any other way: the controller would not know about it. Stop recordings through the controller too, except for the [emergency and administrative stops](#emergency-and-administrative-stops) above.

```ts
import { EgressClient, EncodedFileOutput, S3Upload, WebhookReceiver } from 'livekit-server-sdk';
import { createRecordingController, createRoomToken } from 'consent-ledger-livekit/livekit';

const recording = createRecordingController({
  consent,
  egress: new EgressClient(livekitUrl, apiKey, apiSecret),
  purposeId: 'meeting-recording',
  // File names come from the recording ID, never from the room or participant.
  output: ({ recordingId }) => ({
    file: new EncodedFileOutput({
      filepath: `recordings/${recordingId}.mp4`,
      output: { case: 's3', value: new S3Upload({ bucket, region, accessKey, secret }) },
    }),
  }),
  jobs,               // the SQLite job store (storage.md)
  decisions: store,   // the SQLite consent store (storage.md)
});

// Join endpoint, after you sign the participant in: room = sessionId, identity = participantId.
const token = await createRoomToken({ apiKey, apiSecret, room }, participantId);

// LiveKit webhook endpoint. If this throws, answer with an error so LiveKit sends the event again.
const event = await new WebhookReceiver(apiKey, apiSecret).receive(rawBody, authorizationHeader);
await recording.handleWebhookEvent(event);

// On shutdown: stops listening to consent changes; active recordings keep running.
recording.close();
```

## LiveKit webhooks

LiveKit delivers webhooks only to an address it can reach on the public internet. Give your webhook endpoint an HTTPS URL, such as `https://app.example.com/livekit/webhook`.

1. In LiveKit Cloud, open **Settings**, then **Webhooks**, and select **Create new webhook**. Enter the URL and choose the **Signing API key**.
2. Create the `WebhookReceiver` with that signing key and its secret.
3. Read the request body as raw text (its content type is `application/webhook+json`), and pass it with the `Authorization` header to `receive()`. Reject a request whose signature check fails.
4. Pass each event to `recording.handleWebhookEvent`. If it throws, answer with an error status: LiveKit retries a failed delivery several times.

The controller acts on `participant_joined`, `egress_started`, `egress_updated`, `egress_ended`, and `room_finished`, and ignores every other event. If you filter the webhook's events, keep those five. LiveKit drops an event after its retries, so also run `reconcile()` every minute ([storage.md](storage.md#after-a-restart-and-on-an-interval)). For local development, give your server a temporary public HTTPS URL with a tunnel, such as `cloudflared` or `ngrok`.
