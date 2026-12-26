# Kaisha FCA

[![Node.js](https://img.shields.io/badge/node-26.7.0-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.2.0-orange)](CHANGELOG.md)
[![GitHub](https://img.shields.io/badge/GitHub-kaisha--fca-181717?logo=github)](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

**Kaisha FCA** is a production-ready Facebook Messenger library for Node.js 26.x (baseline 26.7.0).

Built for developers who need a reliable, fully typed, and extensible foundation
for Messenger bots and automation tools, Kaisha FCA provides real-time event
streaming over MQTT/WebSocket, a composable plugin and middleware system,
AES-256-GCM encrypted session storage, one-to-one Messenger end-to-end encrypted message support, connection health monitoring with
automatic recovery, and a suite of dedicated managers for caching, retrying,
and dispatching HTTP requests — all with zero unnecessary dependencies.

**Created and maintained by [Aldwin Padronia](https://www.facebook.com/share/1BPKkB55RK/).**
Facebook: [facebook.com/share/1BPKkB55RK](https://www.facebook.com/share/1BPKkB55RK/) ·
GitHub: [whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

---

## Table of Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Features](#features)
- [Authentication](#authentication)
- [Messaging](#messaging)
- [Real-Time Events](#real-time-events)
- [End-to-End Encrypted Messages](#end-to-end-encrypted-messages)
- [Conversation Management](#conversation-management)
- [Group Management](#group-management)
- [Message History & Search](#message-history--search)
- [Bot Compatibility](#bot-compatibility)
- [Groups Administration](#groups-administration-facebookcom-groups)
- [Automation System](#automation-system)
- [Media](#media)
- [Pages & Stories](#pages--stories)
- [Cache Manager](#cache-manager)
- [Retry Manager](#retry-manager)
- [Request Manager](#request-manager)
- [Security](#security)
- [Connection Health](#connection-health)
- [Error Handling](#error-handling)
- [Plugin System](#plugin-system)
- [Middleware](#middleware)
- [Logger](#logger)
- [Configuration](#configuration)
- [TypeScript](#typescript)
- [Deployment on Render](#deployment-on-render)
- [Environment Variables](#environment-variables)
- [API Reference](#api-reference)
- [Examples](#examples)
- [Repository Structure](#repository-structure)
- [Contributing](#contributing)
- [Author](#author)
- [Credits](#credits)
- [License](#license)

---

## Requirements

- **Node.js ≥ 26.7.0 and < 27.0.0** (`package.json` → `engines.node`)
- npm ≥ 10

`26.7.0` is the Kaisha FCA baseline and the version CI pins; the newest `26.x`
release is tested alongside it, so the declared range is exercised rather than
assumed. Installs on another major version are refused by npm's engine check
instead of failing later in a crypto or WebSocket code path.

---

## Installation

```bash
git clone https://github.com/whajqqbqkwjuw-oss/kaisha-fca.git
cd kaisha-fca
npm install
```

Verify the installation:

```bash
npm run verify
# Exports OK: AttachmentError, AuthenticationError, ConfigurationError, …
```

---

## Testing

Run the offline test suite:

```bash
npm test
```

Run only the unit tests (the live integration test is excluded even when
credentials are present):

```bash
npm run test:unit
```

Both commands run every `test/*.test.js` file by discovering them on disk
(`scripts/run-tests.js`), so a newly added test file cannot be skipped by
accident. `npm run lint` syntax-checks `src/`, `scripts/` and `examples/`.

These tests use local fixtures and mocks. They do not log in to Facebook,
open an MQTT connection, or send Messenger messages.

Run the optional live connection test only when you have a valid AppState
and intentionally want to verify authentication and MQTT connectivity:

```bash
KAISHA_APPSTATE_JSON='[{"name":"c_user","value":"..."}]' npm run test:integration
```

Set `KAISHA_APPSTATE_JSON` only in a private local environment or a secure
CI secret. Never commit AppState, cookies, passwords, or session files.
The live test only attempts login and connection; it does not send messages.
If the environment variable is not set, the integration test is skipped.

Check JavaScript syntax across all source files, confirm the package entry
point loads, and validate the Render deployment configuration:

```bash
npm run lint          # node --check over src/, scripts/ and examples/
npm run verify        # loads the package and prints the public exports
npm run check:deploy  # render.yaml + live GET /health assertion
```

`npm test` covers the health-check server too (`test/server.test.js`), so a
broken `/health` endpoint fails the suite before it reaches Render.

---

## Quick Start

```js
const { login } = require('./src');
const appstate  = require('./appstate.json');

const client = await login({ type: 'appstate', appstate });

client.events.on('message', async (event) => {
  if (event.body === '!ping') {
    await client.api.sendMessage(event.threadID, 'Pong! 🏓');
  }
});

await client.listen();

process.on('SIGINT', () => { client.disconnect(); process.exit(0); });
```

---

## Features

### Authentication
- Email and password login
- Appstate (cookie array) login — no re-login required
- Session management with disk serialisation
- Encrypted session backup and restore (AES-256-GCM)

### Messaging
- Send message
- Reply to a message
- Quote reply (blockquote-style preview)
- React to a message / remove reaction
- Unsend a message
- Forward a message to one or more threads
- Send image
- Send multiple attachments (up to 25 per message)
- Send voice message
- Send document

### Thread State
- Mark conversation as read
- Mark conversation as unread
- Auto-read / auto-seen incoming messages
- Typing indicator (start / stop)

### Real-Time Events (MQTT/WebSocket)
- `message` — new incoming message
- `message:reply` / `reply` — reply to a message
- `message:react` — reaction added or removed
- `message:unsend` / `unsend` — message deleted by sender
- `message:seen` / `seen` — thread read by a participant
- `typing` — user started or stopped typing
- `presence` — contact online / offline status
- `participant:join` / `user:added` — member(s) joined a group
- `participant:leave` / `user:removed` — member(s) left or were removed
- `admin:promote` — participant promoted to admin
- `admin:demote` — admin demoted to participant
- `group:name` — group renamed
- `group:photo` — group photo changed
- `group:emoji` / `emoji:change` — group emoji changed
- `nickname:change` — participant nickname changed
- `theme:change` — thread theme / colour changed
- `thread:update` — any thread-level metadata change
- `poll` — poll created, voted on, or updated
- `approval:mode` — group approval mode toggled
- `approval:request` — join request in an approval-mode group
- `call` — call started, ended, or missed

### Conversation Management
- Fetch inbox thread list
- Fetch group conversations only
- Fetch recent conversations (sorted by last activity)
- Fetch unread conversations
- Archive / unarchive conversation
- Mute / unmute conversation
- Search threads by name or participant

### Group Management
- Create group
- Add members
- Remove member
- Rename group
- Change group emoji
- Change group photo
- Change participant nickname
- Promote group admin
- Demote group admin
- Leave group

### Message History & Search
- Fetch message history (paginated, newest-first)
- Search messages within a thread

### Groups Administration (facebook.com groups)
- Group info, rules, permissions and member search
- Group feed with pagination and sorting
- Publish, edit, delete, pin and unpin posts
- Comments and replies, reactions, reaction lists
- Approve / decline join requests, invite, remove, block
- Update group name and description
- Permission checks before privileged actions; typed `NotSupportedError` for operations the web surface lacks

### Media
- Download attachments to disk or into memory (Buffer)
- Fetch shared media (images, videos, files, audio)
- **Universal media pipeline** — 43 formats detected from file signatures (not extensions)
- Images, video, audio, documents, archives: size, MIME, truncation and corruption checks
- Local paths, Buffers, streams and remote URLs, with streaming uploads and progress
- Bounded retries, confirmed attachment IDs, automatic temp-file cleanup
- Opt-in conversion (ffmpeg / ImageMagick) only when explicitly requested
- Honest capability report: `client.media.capabilities()` lists inline vs unverified formats

### Pages & Stories
- Not reachable through the facebook.com web surface this library drives
- `client.pages.availability()` / `client.stories.availability()` explain the gap and the supported route
- See [docs/facebook-capabilities.md](docs/facebook-capabilities.md)

### Managers
- **Cache Manager** — in-process, TTL-aware, LRU-bounded cache
- **Retry Manager** — exponential-backoff retry with predicate and timeout
- **Request Manager** — signed Facebook API façade with integrated cache and retry

### Security
- AES-256-GCM encrypted file storage
- Encrypted credential vault
- Encrypted local cache with TTL
- Encrypted token manager
- Session backup and restore

### Infrastructure
- MQTT/WebSocket connection with automatic exponential-backoff reconnection
- Connection health monitor with configurable thresholds and auto-recovery
- Composable plugin system
- Composable middleware pipeline
- Structured, namespaced, ANSI-coloured logger with `child()` and `withFields()`
- Centralised configuration loader with full validation
- Typed error hierarchy (`toJSON()` for structured logging)
- Complete TypeScript declarations
- Zero unnecessary runtime dependencies

### Data
- Fetch thread information
- Fetch thread participants (with admin status and nickname)
- Fetch user information
- Fetch extended user profile
- Search users
- Fetch friend list

---

## Authentication

### Email and password

```js
const client = await login({
  type:     'email',
  email:    'you@example.com',
  password: 'yourpassword',
});
```

### Appstate (cookie array)

```js
const appstate = require('./appstate.json');
const client   = await login({ type: 'appstate', appstate });
```

### Save and restore sessions

```js
const { backupSession, restoreSession } = require('./src');

// Encrypt and save the live session
backupSession(client.session, './backup.enc', 'my-passphrase');

// Restore for a later run (no re-login required)
const data     = restoreSession('./backup.enc', 'my-passphrase');
const appstate = Object.entries(data.cookies).map(([name, value]) => ({
  name, value, domain: '.facebook.com', path: '/', secure: true,
}));
const client2  = await login({ type: 'appstate', appstate });
```

---

## Messaging

```js
// Send
await client.api.sendMessage('<threadID>', 'Hello!');

// Reply
await client.api.replyMessage('<threadID>', 'Got it!', '<messageID>');

// Quote reply
await client.api.quoteReply('<threadID>', '<messageID>', 'Original text', 'My reply');

// Forward to multiple threads
const results = await client.api.forwardMessage('<msgID>', '<srcThread>', ['<destA>', '<destB>']);

// Reactions
await client.api.reactToMessage('<msgID>', '<threadID>', '😍');
await client.api.removeReaction('<msgID>', '<threadID>');

// Unsend
await client.api.unsendMessage('<msgID>');

// Image  (data: file path string | Buffer | Readable stream)
await client.api.sendImage(
  '<threadID>',
  { data: '/path/photo.jpg', filename: 'photo.jpg' },
  'Optional caption'
);

// Multiple attachments (max 25)
await client.api.sendAttachments('<threadID>', [
  { data: '/path/a.png', filename: 'a.png' },
  { data: '/path/b.pdf', filename: 'b.pdf' },
], 'Files attached');

// Voice message
await client.api.sendVoiceMessage('<threadID>', {
  data: '/path/voice.ogg', filename: 'voice.ogg'
});

// Document
await client.api.sendDocument(
  '<threadID>',
  { data: '/path/report.pdf', filename: 'report.pdf' },
  'Please review this.'
);

// Thread state
await client.api.markAsRead('<threadID>');
await client.api.markAsUnread('<threadID>');
await client.api.startTyping('<threadID>');          // DM
await client.api.startTyping('<threadID>', true);    // group
await client.api.stopTyping('<threadID>');
```

---

## Real-Time Events

Register event listeners before calling `await client.listen()`. The listener starts receiving events as soon as the Sync Queue is ready, so registering afterward can miss early messages.

### Core events

```js
client.events.on('message',        (e) => { /* MessageEvent  */ });
client.events.on('message:reply',  (e) => { /* MessageEvent  */ });
client.events.on('message:react',  (e) => { /* ReactionEvent */ });
client.events.on('message:unsend', (e) => { /* UnsendEvent   */ });
client.events.on('message:seen',   (e) => { /* SeenEvent     */ });
client.events.on('typing',         (e) => { /* TypingEvent   */ });
client.events.on('presence',       (e) => { /* PresenceEvent */ });

await client.listen();
```

### Group events

```js
client.events.on('participant:join',  (e) => { /* { threadID, actorID, addedIDs, timestamp }   */ });
client.events.on('participant:leave', (e) => { /* { threadID, actorID, removedIDs, timestamp } */ });
client.events.on('admin:promote',     (e) => { /* { threadID, actorID, targetID, timestamp }   */ });
client.events.on('admin:demote',      (e) => { /* { threadID, actorID, targetID, timestamp }   */ });
client.events.on('group:name',        (e) => { /* { threadID, actorID, name, timestamp }       */ });
client.events.on('group:photo',       (e) => { /* { threadID, actorID, photoURL, timestamp }   */ });
client.events.on('group:emoji',       (e) => { /* { threadID, actorID, emoji, timestamp }      */ });
client.events.on('poll',              (e) => { /* PollEvent                                     */ });
```

### Named aliases (fired alongside their canonical counterparts)

```js
client.events.on('reply',             (e) => { /* alias for message:reply    */ });
client.events.on('unsend',            (e) => { /* alias for message:unsend   */ });
client.events.on('seen',              (e) => { /* alias for message:seen     */ });
client.events.on('user:added',        (e) => { /* alias for participant:join */ });
client.events.on('user:removed',      (e) => { /* alias for participant:leave*/ });
client.events.on('emoji:change',      (e) => { /* alias for group:emoji      */ });
client.events.on('nickname:change',   (e) => { /* NicknameChangeEvent        */ });
client.events.on('theme:change',      (e) => { /* ThemeChangeEvent           */ });
client.events.on('thread:update',     (e) => { /* ThreadUpdateEvent          */ });
client.events.on('approval:mode',     (e) => { /* platform-dependent         */ });
client.events.on('approval:request',  (e) => { /* platform-dependent         */ });
client.events.on('call',              (e) => { /* platform-dependent         */ });
```

### Lifecycle events

```js
client.events.on('ready',        ()     => { /* MQTT ready to receive  */ });
client.events.on('connected',    ()     => { /* WebSocket established  */ });
client.events.on('disconnected', (code) => { /* connection closed      */ });
client.events.on('reconnecting', ()     => { /* reconnect in progress  */ });
client.events.on('error',        (err)  => { /* fatal Error            */ });
```

### Event payload shapes

```ts
MessageEvent         { type, messageID, threadID, senderID, body, timestamp, isGroup, attachments, replyToMessageID }
ReactionEvent        { type, messageID, threadID, senderID, reaction, action }
UnsendEvent          { type, messageID, threadID, senderID, timestamp }
TypingEvent          { type, threadID, senderID, isTyping, isGroup }
SeenEvent            { type, threadID, readerID, messageID, timestamp }
PresenceEvent        { type, userID, isActive, lastActive }
ParticipantJoinEvent { type, threadID, actorID, addedIDs[], timestamp }
ParticipantLeaveEvent{ type, threadID, actorID, removedIDs[], timestamp }
AdminPromoteEvent    { type, threadID, actorID, targetID, timestamp }
AdminDemoteEvent     { type, threadID, actorID, targetID, timestamp }
GroupNameEvent       { type, threadID, actorID, name, timestamp }
GroupPhotoEvent      { type, threadID, actorID, photoURL, timestamp }
GroupEmojiEvent      { type, threadID, actorID, emoji, timestamp }
PollEvent            { type, threadID, actorID, action, pollID, question, options[], timestamp }
NicknameChangeEvent  { type, threadID, actorID, targetID, nickname, timestamp }
ThemeChangeEvent     { type, threadID, actorID, theme, themeName, timestamp }
ApprovalModeEvent    { type, threadID, actorID, enabled, timestamp }
ApprovalRequestEvent { type, threadID, actorID, requesterID, timestamp }
CallEvent            { type, threadID, callID, callerID, callType, status, duration, timestamp }
ThreadUpdateEvent    { type, updateType, threadID, actorID, timestamp, data }
```

---

## End-to-End Encrypted Messages

Kaisha FCA initializes the Messenger E2EE client automatically after the MQTT
Sync Queue is ready. Incoming one-to-one encrypted text messages are decrypted
and emitted through the same `message` event used by ordinary conversations,
with `isE2EE: true`.

### Lifecycle stages

The four stages are reported separately, because a successful earlier stage is
not evidence for a later one:

| Stage | Signal |
| --- | --- |
| Facebook authentication | `login()` resolves |
| MQTT / Sync Queue | `connected`, `ready` events |
| E2EE device socket + prekeys | `e2ee:connected` (`info.prekeySynchronized`) |
| Decryption of an encrypted message | `message` event with `isE2EE: true` |

```js
const client = await login({ type: 'appstate', appstate });

client.events.on('e2ee:connected', (info) => {
  console.log('E2EE device socket up:', info.deviceId);
  console.log('prekeys published:', info.prekeySynchronized);
  console.log('signed prekey:', info.signedPreKeyId,
              'server-acknowledged:', info.serverAcknowledgedSignedPreKeyId);
});
client.events.on('e2ee:error', (error) => {
  // error.code is set; error.nonFatal === true means E2EE is connected but
  // prekey publication did not complete.
  console.error('E2EE error:', error.code, error.message);
});

await client.listen();

// Key-free readiness snapshot at any time:
console.log(client.e2eeStatus());
```

`client.e2eeStatus()` returns socket state, the signed-prekey state
(current ID, IDs still held locally, the ID the server acknowledged), whether
the last prekey synchronization succeeded, safe counters, and the last error.
It never contains private or public key material.

### Signed prekeys and prekey synchronization

* A signed prekey's private half is **persisted before** its public half is
  uploaded. Every previous signed prekey stays in the device store so messages
  that reference an older ID remain decryptable.
* The signed prekey is only **rotated when it was replaced or when it is older
  than seven days**. Replenishing one-time prekeys reuses the current signed
  prekey.
* Every upload ships a **full batch of one-time prekeys** plus the current signed
  prekey, including an upload that only exists to publish the signed prekey. A
  partial upload cannot be assumed to be additive server-side, and uploading a
  single key would leave the pool at exactly one key while the process claimed
  the keys were synchronized.
* The local `uploadedSignedPreKeyId` marker records a **server
  acknowledgment**: it is written only after the upload IQ returns a successful
  result. It is not proof of what the server currently serves, only proof of
  what it acknowledged.
* Prekey synchronization is single-flight: concurrent requests (startup,
  heartbeat, server `encrypt` notification) share one upload, retries use
  bounded exponential backoff, and a failed upload never resolves as a
  successful synchronization (`prekeySync.synchronized === false` with an
  `error.code`).
* A failed prekey-count query is reported as `E2EE_PREKEY_COUNT_UNAVAILABLE`, not
  as a count of zero. An unknown count triggers an upload but is never reported
  as a healthy pool.
* **Publishing and pool size are separate facts.** `prekeySynchronized` answers
  "did the server acknowledge the signed prekey this device publishes?", which is
  what a peer needs to open a session. The one-time pool is reported as
  `prekeyPool` / `prekeyPoolHealthy`: `true` (at or above the minimum), `false`
  (the server says it is low) or `null` (the count could not be read). A low pool
  is logged as a warning and refilled on the next server notification or timer;
  it is never reported as healthy, and it never turns a working encrypted device
  into a false "not ready".
* The server's acknowledgment and its pool count are separate server-side
  operations, so a count read immediately after an acknowledgment is re-read a
  bounded number of times before a low pool is reported.
* `client.connectE2EE()` resolves with `prekeySynchronized`,
  `prekeyPoolHealthy`, `prekeyPool`, `signedPreKeyId`,
  `serverAcknowledgedSignedPreKeyId` and `prekeySync`. A `false`
  `prekeySynchronized` means the socket is up but peers may not be able to open
  sessions yet; synchronization is retried on a timer and on the next server
  prekey notification.

Local state, server-acknowledged state and independently verified server state
are distinct. `e2eeStatus()` reports the first two. Independent verification of
what the server actually serves is opt-in, because fetching a prekey bundle
consumes one of the device's one-time prekeys server-side:

```js
const e2ee = client.e2eeStatus();       // local + acknowledged state only
const proof = await client.verifyE2EEServerSignedPreKey();
// -> { verified, serverSignedPreKeyId, localSignedPreKeyId }
```

`verifyE2EEServerSignedPreKey()` is not part of the normal lifecycle; treat the
result as a diagnostic, and validate it against a live account before relying on
it (see the limitations below).

### File permissions and session safety

Every file Kaisha FCA writes that carries credentials is owner-only (`0600`):

* `session.json` / any `session.save()` target holds live cookies in plain text.
* Secure storage, credential vaults and `backupSession()` files hold encrypted
  session data.
* `.kaisha/e2ee_device.json` holds the E2EE identity and prekey material.

An older world-readable file is tightened the next time it is written. Restrict
access yourself if you copied one of these files between machines.

### Device store safety

The E2EE device identity and Signal Protocol keys are stored locally at
`config.e2eeDevicePath`. The default path is `.kaisha/e2ee_device.json`; the
file is created with owner-only permissions (`0600`) and the `.kaisha/`
directory is excluded from Git.

* Saves are atomic (temporary file + rename), so a crash cannot leave a
  truncated store behind.
* A store that exists but cannot be parsed, or whose identity public key does
  not match its private key, raises `E2EE_DEVICE_STORE_INVALID`. Kaisha FCA never
  regenerates or deletes an existing identity automatically: restore the file
  from a backup instead.
* `KAISHA_E2EE_DEVICE_PATH` points the store elsewhere (for example a Render
  persistent disk). Keep it private and persistent across restarts.

### Recovering from a missing signed prekey

`No signed prekey <id> for <sender>` means a peer encrypted to a signed prekey
this device no longer holds. Kaisha FCA logs safe diagnostics (requested ID,
locally available IDs, current ID, server-acknowledged ID, whether a session
exists) and asks the sender to re-publish its keys through a retry receipt; the
sender then opens a fresh session. A private key that was never persisted cannot
be reconstructed, so messages already encrypted to it stay unreadable. The
log line is the evidence to check, never the key material.

### Reading the readiness states

Four different milestones are reported separately; one never implies another:

| State | Reported by | Means |
| --- | --- | --- |
| Authentication | `appstate` / login result | Facebook accepted the session cookies |
| MQTT transport | `client.events.on('connected')` | Realtime connection is up |
| E2EE device socket | `e2ee:connected` → `info.connected` | ICDC/Noise device stream is up |
| Prekeys published | `info.prekeySynchronized` | The server acknowledged this device's signed prekey |
| Pool healthy | `info.prekeyPoolHealthy` | The server reports at least the minimum one-time prekeys |
| Decryption | `message` events | A real encrypted message was decrypted |

`Connected (device=N)` only means the device socket is up. If
`prekeySynchronized` is `false`, peers may fail to open new sessions even though
messages that reference prekeys this device already holds still decrypt.

### Troubleshooting the prekey pool

**`server count is still below 5 (reported 1)` / `still reports N prekeys`.**
Earlier builds could publish the signed prekey with a *single* one-time prekey
in the same upload, then compare the server's resulting count against the
minimum of five and fail the whole synchronization. The upload itself was
correct; the batch was too small, so the "low pool" was a self-inflicted
condition. Current builds always upload a full batch and report the pool
separately from publication, so this message no longer aborts synchronization:

```
[E2EE] Prekey upload acknowledged: signed prekey 4 (reused), one-time prekeys 50.
[E2EE] Prekey upload acknowledged, but the server reports only 1 one-time prekeys
       after uploading 50 (target >= 5). Replenishment will be retried.
[E2EE] E2EE is ready (signed prekey 4 published), but the server reports only 1
       one-time prekeys (minimum 5). Encryption works; the pool is replenished on
       the next server notification or timer.
```

If the count stays low after a full batch, the pool belongs to another
account/device or the server is not counting this device's uploads; the log
line states exactly what was uploaded and what the server reported, and
`e2eeStatus().prekeyPool` carries the same numbers.

**`No signed prekey <id> for <sender>`** — see the section above.

**`E2EE_PREKEY_COUNT_UNAVAILABLE`** — the device could not read its pool size.
Synchronization still uploads (an unknown count is not an empty pool) and the
result reports `prekeyPoolHealthy: null` rather than a guess.

**`E2EE_PREKEY_UPLOAD_UNAVAILABLE` / `E2EE_IQ_TIMEOUT`** — the upload did not
reach the server or the acknowledgment did not arrive in time. Nothing is
marked acknowledged; the next timer tick, reconnect or server notification
retries with bounded backoff.

For explicit one-to-one encrypted sending, call
`client.api.sendE2EEMessage(threadID, text)`.

For a live listener check using a local `appstate.json` file, run:

```bash
node examples/e2ee-listener.js
```

Send `kaisha-fca e2ee test` from another account in a one-to-one encrypted
conversation. The example reports authentication, MQTT, E2EE readiness
(including prekey synchronization) and only prints a message after it decrypted,
so it distinguishes "MQTT connected" from "encrypted messages work". It never
prints cookies, AppState contents, private keys or device-store contents.
Keep `appstate.json` out of Git.

### Scope and limitations

* One-to-one E2EE decryption and selected message events (reactions, edits,
  unsends) are supported.
* Encrypted group conversations that require sender-key distribution are not
  supported; such frames are acknowledged but not decrypted.
* Decryption failures for duplicates and malformed payloads are not retried;
  other failures request at most three retries per message ID.
* Signed-prekey rotation and replenishment are verified by offline tests only.
  Live acceptance (see `CHANGELOG.md`) still requires a real Messenger account.
* Set `e2eeEnabled: false` to disable E2EE initialization entirely.

---

## Conversation Management

```js
const threads = await client.api.fetchThreadList({ limit: 20 });
const groups  = await client.api.fetchGroupList({ limit: 20 });
const recent  = await client.api.fetchRecentConversations({ limit: 10 });
const unread  = await client.api.fetchUnreadConversations({ limit: 20 });
const results = await client.api.searchThreads('family', { limit: 10 });

await client.api.archiveConversation('<threadID>');
await client.api.unarchiveConversation('<threadID>');
await client.api.muteConversation('<threadID>', 3600);   // 1 hour in seconds
await client.api.muteConversation('<threadID>', -1);     // indefinitely
await client.api.unmuteConversation('<threadID>');
```

`ThreadListItem` shape:

```ts
{
  threadID, name, isGroup, lastMessage, lastTimestamp,
  participantIDs, unreadCount, imageSrc, isArchived, isMuted
}
```

---

## Group Management

```js
const g = await client.api.createGroup(['uid1', 'uid2'], 'Group Name');
await client.api.addMembers('<threadID>', ['uid3', 'uid4']);
await client.api.removeMember('<threadID>', 'uid3');
await client.api.renameGroup('<threadID>', 'New Name');
await client.api.changeGroupEmoji('<threadID>', '🔥');
await client.api.changeGroupPhoto('<threadID>', { data: '/photo.jpg', filename: 'photo.jpg' });
await client.api.changeNickname('<threadID>', '<uid>', 'Nickname'); // '' to clear
await client.api.promoteAdmin('<threadID>', '<uid>');
await client.api.demoteAdmin('<threadID>', '<uid>');
await client.api.leaveGroup('<threadID>');
```

### Facebook Group administration

`client.api.*` above manages **Messenger group chats**. For real
facebook.com **Groups** (posts, comments, join requests), use `client.groups`:

```js
const info = await client.groups.info('<groupID>');
// { name, description, privacy, memberCount, isAdmin, isMember, … }

const { posts, pageInfo } = await client.groups.posts('<groupID>', { limit: 10 });

const created = await client.groups.createPost('<groupID>', 'Hello group');
// { postID, confirmed } — postID is null when Facebook echoes no ID

await client.groups.comment(created.postID, 'First!');
await client.groups.react(created.postID, 'LOVE');

// Privileged operations verify the admin role first (PermissionError otherwise)
await client.groups.approveJoinRequest('<groupID>', '<userID>');
await client.groups.removeMember('<groupID>', '<userID>', { deletePosts: true });

// Operations Facebook's web surface does not expose fail loudly, with a reason
client.groups.unsupported('lockComments'); // throws NotSupportedError
```

Full reference: [docs/groups.md](docs/groups.md).

---

## Message History & Search

```js
// Most recent page
const page  = await client.api.fetchMessageHistory('<threadID>', { limit: 20 });
// { messages: HistoryMessage[], hasMore: boolean, nextBefore: number|null }

// Next (older) page
const page2 = await client.api.fetchMessageHistory('<threadID>', {
  limit:  20,
  before: page.nextBefore,
});

// Search within a thread
const msgs = await client.api.searchMessages('<threadID>', 'hello', { limit: 20 });
```

---

## Bot Compatibility

`client.api` answers to the calling conventions Messenger bot frameworks use
(GoatBot v2, ws3-fca derivatives, NexusFCA-style bots) **in addition to** the
native promise API. Native signatures are unchanged, so existing code keeps
working.

```js
// native
await client.api.sendMessage(threadID, 'hello');

// bot style: payload + callback + reply + group flag
client.api.sendMessage(
  { body: 'hello', attachment: fs.createReadStream('photo.jpg') },
  threadID,
  (err, info) => { if (err) console.error(err); },
  replyToMessageID,
  false,
);

// aliases bots look for
const thread = await client.api.getThreadInfo(threadID);   // + threadName, adminIDs
const users  = await client.api.getUserInfo(senderID);     // map keyed by user ID
await client.api.setMessageReaction('❤', messageID);
await client.api.setNickname('Kalibo', threadID, userID);
await client.api.addUserToGroup(userID, threadID);
await client.api.sendTypingIndicator(true, threadID);
```

New capabilities that close the gaps older bots worked around:

| Method | What it really does | Verification |
|---|---|---|
| `editMessage(text, messageID)` | LightSpeed `edit_message` (label `742`), awaits Facebook's ack | Mock-tested; needs `listen()` |
| `setBio(bio)` (+ `updateBio`, `setProfileBio`) | `ProfileCometSetBioMutation`, 101-char cap, read-back reported as `verified` | Mock-tested |
| `setPostReaction(postID, reaction)` | `CometUFIFeedbackReactMutation` via `groups.react` | Mock-tested |
| `createPost({ body, groupID, baseState, url })` | Group: live-pattern composer. Timeline: unverified payload that throws instead of faking success | Mock-tested; timeline unverified |
| `getUserID(name)` | Typeahead user search → first numeric ID | Mock-tested |

Not aliased on purpose — `setActiveStatus` (needs the gateway websocket),
`sendFriendRequest` / `respondFriendRequest` (no reachable web endpoint): the
method stays absent so a bot reports "unsupported" instead of failing midway.

Full mapping, the audit of the KaishaBotV3 command set and the six-line adapter
change that bot needs: [docs/bot-compatibility.md](docs/bot-compatibility.md).

---

## Automation System

44 automations (20 messenger, 16 group, 8 account), a group-backup service and
the `kaisha automation` / `kaisha backup gc` command handler. They run on top of
the existing event emitter and public API — no second event system, no duplicated
Facebook code — and **every automation is OFF by default**.

```js
const client = await login({ type: 'appstate', appstate }, {
  automation: {
    storeFile: '.kaisha/automation.json',   // or { mongoDb: db }, or omit for memory
    adminIDs: ['100000000000001'],
    onNotification: (n) => console.log(n.automation, n.title, n.body),
  },
});

await client.listen();                       // starts what was enabled last time

client.automation.enable('autoread');
client.automation.configure('autoreply', { reply: 'Hi {name}!', cooldownMs: 5000 });
console.log(client.automation.status());

// Group backup: records, member snapshots, diffs, export, honest preview/restore
const record = await client.backup.createGroupBackup('<groupID>');
const plan = await client.backup.previewRestore(record.backupID);

// Bot-side command handler (the bot keeps owning its trigger and admin checks)
const { ok, reply } = await client.automationCommands({
  text: 'kaisha automation on autoread',
  senderID: '<senderID>',
});
```

Each automation keeps its own settings row (`enabled`, `config`, counters, scratch
state) in a memory, JSON-file or MongoDB store, so a restart restores exactly what
was on. Enabling attaches one listener per event and one scheduler job; disabling
detaches them; reconnects and repeated `listen()` calls never duplicate listeners
or timers. Handler failures are caught, recorded and reported without stopping
the other automations.

Three automations are marked unavailable instead of faked: `autopresence`
(publishing your own presence needs Facebook's gateway websocket, which this
library does not implement), `autodeliverymonitoring` (the MQTT stream carries
read receipts, not per-message delivery receipts) and
`automoderatorchangenotification` (no moderator flag or event exists on the web
surface).
Group backup stores admins/moderators as `null` for the same reason, and
`restore()` only attempts invites plus name/description — it never claims to
restore membership.

Full reference: [docs/automation.md](docs/automation.md).

---

## Media

```js
// Download to disk
const [r] = await client.api.downloadAttachments(
  [{ url: 'https://cdn.fbsbx.com/…', filename: 'photo.jpg' }],
  { destDir: './downloads' }
);
// r.savedTo, r.size, r.mimeType

// Download into memory (omit destDir)
const [m] = await client.api.downloadAttachments([{ url: '…' }]);
// m.buffer, m.mimeType, m.filename, m.size

// Shared media
const media = await client.api.fetchSharedMedia('<threadID>', {
  type:   'images',   // 'images' | 'videos' | 'files' | 'audio' | 'all'
  limit:  20,
  offset: 0,
});
// { items: NormalisedAttachment[], total: number, hasMore: boolean }
```

### Universal media pipeline

`client.api.sendMedia` validates every file from its **bytes** (not its
extension), uploads it as a stream, and only resolves once Facebook confirms the
message:

```js
const { messageID, attachments, warnings } = await client.api.sendMedia(
  '<threadID>',
  ['./photo.heic', 'https://example.com/clip.mp4', { buffer: pngBytes, filename: 'chart.png' }],
  { caption: 'Trip photos', onProgress: ({ percent }) => console.log(`${percent}%`) },
);

// Validate or inspect without sending
const report = await client.media.validate('./video.mkv');
// { format: 'mkv', category: 'video', complete: true, video: { width, height, durationMs } }

// What this build supports (43 formats, limits, converters, rendering support)
const caps = client.media.capabilities();

// Opt-in conversion only — nothing is converted automatically
await client.api.sendMedia('<threadID>', './scan.tiff', { convert: 'jpeg' });
```

Full reference: [docs/media.md](docs/media.md).

---

## Pages & Stories

Facebook Page management and Stories publishing are **not reachable** through
the facebook.com web endpoints this library drives: they need page-scoped
tokens, actor switching and persisted query IDs that are not verifiable here.
Kaisha reports that honestly instead of shipping methods that always fail:

```js
client.pages.availability();
// { supported: false, reason: '…', operations: [...], graphAPI: 'Use the Facebook Graph API…' }

client.pages.unsupported('publishPagePost');   // throws NotSupportedError with the reason
client.stories.availability();                 // same pattern for stories
```

Page management itself is supported by the official **Facebook Graph API** with
a Page access token. The mapping for every requested page operation is in
[docs/facebook-capabilities.md](docs/facebook-capabilities.md).

---

## Cache Manager

A standalone, TTL-aware, LRU-bounded in-memory cache.

```js
const { createCacheManager } = require('./src');
// or: require('kaisha-fca/cache')

const cache = createCacheManager({
  defaultTtlMs:    60_000,   // 1-minute default TTL
  maxSize:         500,      // evict oldest entry when full
  sweepIntervalMs: 120_000,  // background expiry sweep interval
});

// Store and retrieve
cache.set('user:123', { name: 'Alice' });
const user = cache.get('user:123');                    // { name: 'Alice' }
cache.has('user:123');                                 // true

// Per-entry TTL override
cache.set('token', 'abc', 5_000);                     // expires in 5 s

// Async cache-aside loader
const thread = await cache.getOrFetch(
  'thread:456',
  () => client.api.fetchThreadInfo('456'),
  30_000
);

// Statistics
console.log(cache.stats());
// { size: 2, hits: 1, misses: 1, evictions: 0 }

// Manual eviction
cache.delete('user:123');
cache.clear();

// Stop background sweep before process exit
cache.stop();
```

| Method                                     | Description                              |
|--------------------------------------------|------------------------------------------|
| `set(key, value, ttlMs?)`                  | Store a value with optional TTL override |
| `get(key)`                                 | Retrieve value (`undefined` if expired)  |
| `has(key)`                                 | Non-expired key check                    |
| `delete(key)`                              | Remove one entry                         |
| `clear()`                                  | Remove all entries                       |
| `getOrFetch(key, loader, ttlMs?)`          | Async cache-aside helper                 |
| `keys()`                                   | All non-expired keys                     |
| `stats()`                                  | `{ size, hits, misses, evictions }`      |
| `stop()`                                   | Stop background sweep timer              |

---

## Retry Manager

Configurable exponential-backoff retry wrapper, independent of any transport.

```js
const { createRetryManager } = require('./src');
// or: require('kaisha-fca/retry')

const retry = createRetryManager({
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs:  15_000,
  jitterMs:    200,
  timeoutMs:   8_000,            // per-attempt timeout
  shouldRetry: (err) => !(err instanceof ValidationError),
  onRetry:     (err, n, delay) =>
    console.warn(`Retry ${n} in ${delay}ms: ${err.message}`),
});

// Execute with retry
const result = await retry.execute(() => fetch('https://api.example.com'));

// Wrap a function permanently
const safeFetch = retry.wrap(fetch);
const res       = await safeFetch('https://api.example.com');
```

| Method          | Description                                              |
|-----------------|----------------------------------------------------------|
| `execute(fn)`   | Runs `fn`, retrying on errors per the configured policy  |
| `wrap(fn)`      | Returns a permanently-wrapped async function             |

---

## Request Manager

High-level Facebook API façade with integrated retry and caching.
Available as `client.request` on every connected `KaishaClient`.

```js
// Signed POST — retried automatically on network errors
const data = await client.request.post(
  'https://www.facebook.com/chat/user_info/',
  { ids: '[123]', fields: 'name,picture' }
);

// Cached POST — second call with the same key returns from cache
const threadInfo = await client.request.cachedPost(
  `thread:${threadID}`,
  'https://www.facebook.com/chat/thread_info/',
  { id: threadID },
  60_000       // 60-second TTL
);

// GraphQL query
const gqlData = await client.request.graphql('4221144941262266', { userID });

// Cache management
console.log(client.request.cacheStats());
// { size: 1, hits: 1, misses: 1, evictions: 0 }

client.request.invalidate(`thread:${threadID}`);
client.request.clearCache();
```

Standalone (without a `KaishaClient`):

```js
const { createRequestManager } = require('./src');

const rm = createRequestManager(session, httpClient, logger, {
  maxRetries:   3,
  retryDelay:   1_000,
  cacheTtlMs:   30_000,
  maxCacheSize: 200,
});
```

| Method                                    | Description                          |
|-------------------------------------------|--------------------------------------|
| `post(url, extra?, headers?)`             | Signed POST with retry               |
| `cachedPost(key, url, extra?, ttlMs?)`    | POST with result cached              |
| `graphql(docID, variables)`               | Facebook GraphQL query               |
| `buildBody(extra?)`                       | Build signed form body string        |
| `parseFB(raw)`                            | Strip `for(;;);` and parse JSON      |
| `cacheStats()`                            | Cache statistics snapshot            |
| `invalidate(key)`                         | Remove one cached entry              |
| `clearCache()`                            | Empty the entire request cache       |

---

## Security

All encryption uses Node.js built-in `crypto`. **Zero additional dependencies.**

| Property       | Value                                   |
|----------------|-----------------------------------------|
| Algorithm      | AES-256-GCM                             |
| Key derivation | PBKDF2-SHA-512, 210 000 iterations      |
| Salt           | 32 random bytes per file                |
| IV             | 16 random bytes per encryption          |
| Auth tag       | 16 bytes (GCM authentication)           |
| Write strategy | Atomic — temp file + `fs.renameSync`    |

```js
const {
  createSecureStorage,
  createCredentialVault,
  createEncryptedCache,
  createTokenManager,
  backupSession,
  restoreSession,
} = require('./src');
// or: require('kaisha-fca/secure')

// Encrypted file store — any JSON-serialisable value
const store = createSecureStorage('./data.enc', 'passphrase');
store.save({ cookies: { c_user: '123' } });
const obj = store.load();
store.exists();   // true
store.delete();

// Credential vault
const vault = createCredentialVault('./creds.enc', 'passphrase');
vault.set('email',    'user@example.com');
vault.set('password', 'secret');
vault.save();
vault.load();
const email = vault.get('email');
vault.remove('password');
vault.clear();

// Encrypted cache with TTL
const cache = createEncryptedCache('./cache.enc', 'passphrase');
cache.set('profile:123', { name: 'Alice' }, 3600); // 1-hour TTL (seconds)
const p = cache.get('profile:123');                // undefined when expired
cache.save();
cache.load();

// Token manager
const tm = createTokenManager('./tokens.enc', 'passphrase');
tm.setToken('dtsg', client.session.data.dtsg, 3600);
const dtsg = tm.getToken('dtsg');    // null when expired
tm.isExpired('dtsg');                // boolean
tm.removeToken('dtsg');
tm.save();
tm.load();

// Session backup / restore
backupSession(client.session, './backup.enc', 'passphrase');
const sessionData = restoreSession('./backup.enc', 'passphrase');
```

---

## Connection Health

```js
const client = await login(credentials, {
  health: {
    enabled:             true,
    intervalMs:          30_000,   // check every 30 s
    timeoutMs:           10_000,   // per-check timeout
    degradedThreshold:   2,        // consecutive fails → 'degraded'
    unhealthyThreshold:  5,        // consecutive fails → 'unhealthy'
    autoRecover:         true,     // reconnect automatically
    recoverAfterFails:   5,        // trigger recovery after N fails
  },
});

const r = client.health.report();
// {
//   status:           'healthy' | 'degraded' | 'unhealthy' | 'recovering'
//   isConnected:      boolean
//   consecutiveFails: number
//   totalChecks:      number
//   totalFailures:    number
//   uptimeMs:         number
//   lastCheckAt:      number   (ms timestamp)
//   lastSuccessAt:    number   (ms timestamp)
// }

await client.health.check();  // run one check immediately
client.health.start();        // start the periodic monitor
client.health.stop();         // stop the monitor
```

Health status thresholds:

| `consecutiveFails`    | `status`      |
|-----------------------|---------------|
| 0                     | `healthy`     |
| < `degradedThreshold` | `healthy`     |
| ≥ `degradedThreshold` | `degraded`    |
| ≥ `unhealthyThreshold`| `unhealthy`   |
| during auto-recovery  | `recovering`  |

---

## Error Handling

Kaisha FCA throws typed errors so consumers can catch specific failure categories.

```js
const {
  KaishaError,
  AuthenticationError,
  NetworkError,
  RateLimitError,
  ConnectionError,
  SessionError,
  PluginError,
  ConfigurationError,
  AttachmentError,
  ValidationError,
} = require('./src');

try {
  const client = await login(credentials);
} catch (err) {
  if (err instanceof AuthenticationError) {
    console.error('Bad credentials:', err.message);
  } else if (err instanceof RateLimitError) {
    const wait = err.retryAfterMs ?? 60_000;
    await new Promise(r => setTimeout(r, wait));
  } else if (err instanceof NetworkError) {
    console.error(`HTTP ${err.statusCode}:`, err.message);
  } else if (err instanceof SessionError) {
    console.error('Session invalid:', err.message);
  } else if (err instanceof ValidationError) {
    console.error(`Invalid argument "${err.field}":`, err.message);
  } else {
    throw err;
  }
}

// Every typed error has toJSON() for structured logging
console.log(JSON.stringify(err.toJSON()));
// { "name": "NetworkError", "message": "…", "statusCode": 500 }
```

---

## Plugin System

Plugins are plain objects with a `name` string and an `install(client, options)`
function. Install them before calling `listen()`.

```js
const WelcomePlugin = {
  name:    'WelcomePlugin',
  version: '1.0.0',

  install(client, options) {
    const greeting = options.greeting ?? 'Welcome!';

    client.events.on('user:added', async (event) => {
      for (const uid of event.addedIDs) {
        await client.api.sendMessage(event.threadID, `${greeting} ${uid} 👋`);
      }
    });
  },
};

await client.use(WelcomePlugin, { greeting: 'Hello!' });

console.log(client.plugins.installedPlugins()); // ['WelcomePlugin']
```

Plugin `install()` may be async. If it throws, the plugin is removed from the
registry and a `PluginError` is propagated.

---

## Middleware

Middleware wraps every outgoing `api.*` call in a composable pipeline.
Functions are registered in FIFO order and each receives a `MiddlewareContext`
and a `next` function.

```js
// Logging middleware
client.addMiddleware(async (ctx, next) => {
  const start = Date.now();
  await next();
  console.log(`${ctx.method} → ${Date.now() - start}ms`);
});

// Rate-limiting middleware
let lastSendAt = 0;
client.addMiddleware(async (ctx, next) => {
  if (ctx.method === 'sendMessage') {
    const wait = 1_000 - (Date.now() - lastSendAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastSendAt = Date.now();
  }
  await next();
});

// Short-circuit middleware (do not call next)
client.addMiddleware(async (ctx, next) => {
  if (ctx.method === 'sendMessage' && ctx.args[1].includes('blocked')) {
    ctx.result = { messageID: null };
    return;
  }
  await next();
});
```

`MiddlewareContext`: `{ method: string; args: unknown[]; result: unknown }`

---

## Logger

```js
const { createLogger } = require('./src');
// or: require('kaisha-fca/logger')

const logger = createLogger({ namespace: 'MyBot', level: 'debug' });

logger.info('Application started');
logger.debug('Connecting…');
logger.warn('Rate limit approaching');
logger.error('Connection lost');

// Child logger — inherits parent level, appends namespace
const apiLog = logger.child('API');
apiLog.info('Fetching thread info');
// → … [MyBot:API] INFO  Fetching thread info

// withFields — prepends structured key-value pairs to every line
const reqLog = apiLog.withFields({ threadID: '123', attempt: 1 });
reqLog.info('Sending message');
// → … [MyBot:API] INFO  threadID=123 attempt=1 Sending message

// Chain child() and withFields()
reqLog.child('Upload').debug('Uploading 2 files');
// → … [MyBot:API:Upload] DEBUG threadID=123 attempt=1 Uploading 2 files
```

Log levels: `debug` · `info` · `warn` · `error` · `silent`

---

## Configuration

All fields are optional; defaults are shown. Invalid values throw a
`ConfigurationError` at startup.

```js
const client = await login(credentials, {
  logLevel:              'info',      // 'debug'|'info'|'warn'|'error'|'silent'
  timeout:               30_000,      // HTTP request timeout (ms)
  maxRetries:            3,           // HTTP retry attempts
  retryDelay:            1_000,       // base retry delay (ms, exponential backoff)
  maxReconnectAttempts:  10,          // MQTT reconnection limit
  reconnectBaseDelay:    2_000,       // MQTT backoff base (ms)
  userAgent:             undefined,   // custom HTTP User-Agent string
  autoRead:              false,       // auto-mark incoming threads as read
  autoSeen:              false,       // alias for autoRead
  health: {
    enabled:              true,
    intervalMs:           30_000,
    timeoutMs:            10_000,
    degradedThreshold:    2,
    unhealthyThreshold:   5,
    autoRecover:          true,
    recoverAfterFails:    5,
  },
});
```

---

## TypeScript

Kaisha FCA ships `types/index.d.ts` with complete declarations for every public
API.  The generic `KaishaEventPayloadMap` enables compile-time payload
inference on `events.on()`.

```ts
import { login, MessageEvent, ParticipantJoinEvent } from './src';

const client = await login({ type: 'appstate', appstate });

// Payload inferred as MessageEvent
client.events.on('message', (event) => {
  console.log(event.body, event.replyToMessageID);
});

// Payload inferred as ParticipantJoinEvent
client.events.on('participant:join', (event) => {
  console.log(event.addedIDs);
});
```

Sub-path imports resolve to the same declaration file:

```ts
import { createCacheManager }   from 'kaisha-fca/cache';
import { createRetryManager }   from 'kaisha-fca/retry';
import { createRequestManager } from 'kaisha-fca/request';
import { createSecureStorage }  from 'kaisha-fca/secure';
import { createLogger }         from 'kaisha-fca/logger';
import { loadFromAppState }     from 'kaisha-fca/session';
import { createHealthMonitor }  from 'kaisha-fca/health';
```

---

## Deployment on Render

Kaisha FCA ships a Render Blueprint at [`render.yaml`](render.yaml) that deploys
the real project files in this repository. The service is a small HTTP
health-check server (`server.js`) — it proves the deployment is live; the
Messenger client itself is started by your own bot process via `login(...)` and
`client.listen()` (see [Quick Start](#quick-start)).

### What the Blueprint declares

| Setting | Value |
| --- | --- |
| Service name | `kaisha-fca` |
| Runtime | Node (`NODE_VERSION` = `26.15.1`, inside `engines.node` `>=26.7.0 <27.0.0`) |
| Build command | `npm ci --no-audit --no-fund` |
| Start command | `npm start` → `node server.js` |
| Health check path | `/health` (returns `{"status":"ok", …}`) |
| Branch | `main` |
| Plan / region | `free` / `oregon` (edit to match your account) |
| `NODE_ENV` | `production` |
| `KAISHA_E2EE_LOG_LEVEL` | `info` |

The server binds `0.0.0.0` and reads `PORT`, both required by Render. It answers
`GET`/`HEAD` on `/` and `/health`, rejects other methods with `405`, and shuts
down cleanly on `SIGTERM`.

### Step-by-step deployment

1. **Push the repository** (this project) to GitHub:
   <https://github.com/whajqqbqkwjuw-oss/kaisha-fca>
2. Open the [Render Dashboard](https://dashboard.render.com) → **New** → **Blueprint**.
3. Select the `whajqqbqkwjuw-oss/kaisha-fca` repository and branch `main`.
   Render reads `render.yaml` from the repository root — do not point it at a
   subdirectory.
4. Apply the Blueprint and wait for the first deploy to finish.
5. Confirm the deployment is healthy:
   ```bash
   curl -s https://kaisha-fca.onrender.com/health
   # {"status":"ok","service":"kaisha-fca","project":"Kaisha FCA","version":"1.2.0", ...}
   ```
6. Open the service **Logs** and check the startup banner:
   ```
     Kaisha FCA v1.2.0 — Facebook Messenger library for Node.js
     Created and maintained by Aldwin Padronia
     Facebook: https://www.facebook.com/share/1BPKkB55RK/
     GitHub:   https://github.com/whajqqbqkwjuw-oss/kaisha-fca
   [kaisha-fca] Health server listening on 0.0.0.0:10000 (GET /health)
   ```
7. Add any secrets you need (for example `KAISHA_APPSTATE_JSON` for a bot
   process) under **Environment** in the Render Dashboard. Never commit them.

### Verify the deployment configuration locally

```bash
npm run check:deploy
```

This validates `render.yaml`, checks that its build and start commands match
`package.json` and files that exist, then boots `server.js` on an ephemeral port
and asserts that `GET /health` returns `200` with `status: "ok"`.

### Runtime notes

- **Default Node version on Render** is currently `26.15.1`; the Blueprint pins
  it explicitly. Any `26.x` release satisfies `engines.node`, so bumping the pin
  is safe within that major version.
- **Persistent E2EE identity.** On the free plan the container filesystem is
  ephemeral, so `.kaisha/e2ee_device.json` is recreated on every deploy and the
  device identity changes. To keep one identity, use a paid plan with a
  persistent disk mounted at `/var/data` and set
  `KAISHA_E2EE_DEVICE_PATH=/var/data/kaisha/e2ee_device.json`. The commented
  block at the bottom of `render.yaml` shows the exact configuration.
- **Free-plan spin-down.** Render sleeps an idle free service and the next
  request takes about a minute. A `GET /health` wakes it; health checks pass
  again once the process is up.
- **Node version range.** If your Render account does not expose a `26.x`
  runtime, select the newest available Node `26.x`; the declared engine range
  `>=26.7.0 <27.0.0` is what the code is tested against (CI pins `26.7.0`).

---

## Environment Variables

Kaisha FCA reads only the variables below. None are required to import the
library; the bot process supplies credentials through `login()` or through the
`KAISHA_APPSTATE_JSON` test variable. Copy [`.env.example`](.env.example) to
`.env` if you keep them in a file, and keep `.env` out of Git.

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | `server.js` | `3000` | HTTP port for the health server. Render sets this automatically. |
| `NODE_ENV` | deploy | — | Set to `production` on Render. |
| `NODE_VERSION` | Render | Blueprint pins `26.15.1` | Node runtime selection on Render. |
| `KAISHA_E2EE_DEVICE_PATH` | `src/config.js` | `./.kaisha/e2ee_device.json` | Location of the E2EE device store. Point it at a persistent disk in production. |
| `KAISHA_E2EE_LOG_LEVEL` | `src/e2ee/log.js` | `warn` | Log level for the E2EE subsystem (`debug`/`info`/`warn`/`error`/`silent`). |
| `KAISHA_APPSTATE_JSON` | `test/integration.test.js` | — | AppState JSON array for the optional live integration test. Secret — never commit. |

`KAISHA_` is the environment-variable prefix used throughout the project. It is
unrelated to any third-party project and is kept stable so existing deployments
do not break.

---

## API Reference

### `login(credentials, config?) → Promise<KaishaClient>`

| Parameter               | Type                   | Required | Description             |
|-------------------------|------------------------|----------|-------------------------|
| `credentials.type`      | `'email'│'appstate'`   | ✓        | Authentication method   |
| `credentials.email`     | `string`               | email    | Facebook email address  |
| `credentials.password`  | `string`               | email    | Facebook password       |
| `credentials.appstate`  | `AppStateCookie[]`     | appstate | Browser cookie array    |

### `KaishaClient`

| Member              | Type                    | Description                          |
|---------------------|-------------------------|--------------------------------------|
| `events`            | `KaishaEventEmitter`    | Typed event bus                      |
| `api`               | `MessengerAPI`          | All Messenger action methods         |
| `session`           | `Session`               | Live session state                   |
| `plugins`           | `PluginSystem`          | Plugin registry + middleware         |
| `health`            | `HealthMonitorInstance` | Connection health monitor            |
| `request`           | `RequestManager`        | Signed HTTP façade with cache+retry  |
| `listen()`          | `→ Promise<void>`       | Connect MQTT, start receiving        |
| `disconnect()`      | `→ void`                | Graceful shutdown, cache cleared     |
| `isConnected()`     | `→ boolean`             | Current MQTT state                   |
| `use(plugin, opts)` | `→ Promise<void>`       | Install a plugin                     |
| `addMiddleware(fn)` | `→ void`                | Append a middleware function         |

### `MessengerAPI` — full method list

| Method                                               | Returns                         |
|------------------------------------------------------|---------------------------------|
| `sendMessage(threadID, message)`                     | `Promise<{messageID}>`          |
| `replyMessage(threadID, message, replyToMsgID)`      | `Promise<{messageID}>`          |
| `quoteReply(threadID, replyToMsgID, quote, body)`    | `Promise<{messageID}>`          |
| `reactToMessage(messageID, threadID, emoji)`         | `Promise<void>`                 |
| `removeReaction(messageID, threadID)`                | `Promise<void>`                 |
| `unsendMessage(messageID)`                           | `Promise<void>`                 |
| `forwardMessage(msgID, srcThread, destThreads[])`    | `Promise<ForwardResult[]>`      |
| `sendImage(threadID, source, caption?)`              | `Promise<{messageID}>`          |
| `sendAttachments(threadID, sources[], caption?)`     | `Promise<{messageID}>`          |
| `sendVoiceMessage(threadID, source)`                 | `Promise<{messageID}>`          |
| `sendDocument(threadID, source, caption?)`           | `Promise<{messageID}>`          |
| `markAsRead(threadID)`                               | `Promise<void>`                 |
| `markAsUnread(threadID)`                             | `Promise<void>`                 |
| `startTyping(threadID, isGroup?)`                    | `Promise<void>`                 |
| `stopTyping(threadID, isGroup?)`                     | `Promise<void>`                 |
| `fetchMessageHistory(threadID, opts?)`               | `Promise<MessageHistoryPage>`   |
| `searchMessages(threadID, query, opts?)`             | `Promise<MessageSearchResult[]>`|
| `downloadAttachments(items[], opts?)`                | `Promise<DownloadResult[]>`     |
| `fetchSharedMedia(threadID, opts?)`                  | `Promise<SharedMediaPage>`      |
| `createGroup(participantIDs[], name?)`               | `Promise<CreateGroupResult>`    |
| `addMembers(threadID, userIDs[])`                    | `Promise<void>`                 |
| `removeMember(threadID, userID)`                     | `Promise<void>`                 |
| `renameGroup(threadID, name)`                        | `Promise<void>`                 |
| `changeGroupEmoji(threadID, emoji)`                  | `Promise<void>`                 |
| `changeGroupPhoto(threadID, source)`                 | `Promise<void>`                 |
| `changeNickname(threadID, userID, nickname)`         | `Promise<void>`                 |
| `promoteAdmin(threadID, userID)`                     | `Promise<void>`                 |
| `demoteAdmin(threadID, userID)`                      | `Promise<void>`                 |
| `leaveGroup(threadID)`                               | `Promise<void>`                 |
| `fetchThreadList(opts?)`                             | `Promise<ThreadListItem[]>`     |
| `fetchGroupList(opts?)`                              | `Promise<ThreadListItem[]>`     |
| `fetchRecentConversations(opts?)`                    | `Promise<ThreadListItem[]>`     |
| `fetchUnreadConversations(opts?)`                    | `Promise<ThreadListItem[]>`     |
| `archiveConversation(threadID)`                      | `Promise<void>`                 |
| `unarchiveConversation(threadID)`                    | `Promise<void>`                 |
| `muteConversation(threadID, muteSeconds?)`           | `Promise<void>`                 |
| `unmuteConversation(threadID)`                       | `Promise<void>`                 |
| `searchThreads(query, opts?)`                        | `Promise<ThreadSearchResult[]>` |
| `fetchThreadInfo(threadID)`                          | `Promise<ThreadInfo>`           |
| `fetchThreadParticipants(threadID)`                  | `Promise<ThreadParticipant[]>`  |
| `fetchUserInfo(userID)`                              | `Promise<UserInfo>`             |
| `fetchUserProfile(userID)`                           | `Promise<UserProfile>`          |
| `searchUsers(query, opts?)`                          | `Promise<SearchResult[]>`       |
| `fetchFriendList(opts?)`                             | `Promise<FriendEntry[]>`        |

### Security API

| Export                                          | Description                          |
|-------------------------------------------------|--------------------------------------|
| `createSecureStorage(file, passphrase)`         | AES-256-GCM encrypted file store     |
| `createCredentialVault(file, passphrase)`       | Encrypted key-value credential map   |
| `createEncryptedCache(file, passphrase)`        | Encrypted cache with TTL             |
| `createTokenManager(file, passphrase)`          | Encrypted short-lived token store    |
| `backupSession(session, file, passphrase)`      | Encrypt and save session to disk     |
| `restoreSession(file, passphrase)`              | Decrypt and return session data      |

### Manager APIs

| Export                                                       | Description                    |
|--------------------------------------------------------------|--------------------------------|
| `createCacheManager(opts?)`                                  | In-memory TTL cache            |
| `createRetryManager(opts?)`                                  | Exponential-backoff retry      |
| `createRequestManager(session, http, logger, opts?)`         | Facebook API façade            |

### Health API (`client.health`)

| Method    | Returns                  | Description                   |
|-----------|--------------------------|-------------------------------|
| `start()` | `void`                   | Begin periodic health checks  |
| `stop()`  | `void`                   | Stop the monitor              |
| `report()`| `Readonly<HealthReport>` | Frozen status snapshot        |
| `check()` | `Promise<HealthReport>`  | Run one check immediately     |

---

## Events Reference

| Event               | Alias(es)               | Description                              |
|---------------------|-------------------------|------------------------------------------|
| `ready`             | —                       | MQTT ready to receive                    |
| `connected`         | —                       | WebSocket established                    |
| `disconnected`      | —                       | Connection closed                        |
| `reconnecting`      | —                       | Reconnect in progress                    |
| `error`             | —                       | Fatal error                              |
| `message`           | —                       | New incoming message                     |
| `message:reply`     | `reply`                 | Reply to a message                       |
| `message:react`     | —                       | Reaction added or removed                |
| `message:unsend`    | `unsend`                | Message deleted by sender                |
| `message:seen`      | `seen`                  | Thread read by a participant             |
| `typing`            | —                       | User started or stopped typing           |
| `presence`          | —                       | Contact online / offline status          |
| `participant:join`  | `user:added`            | Member(s) joined a group                 |
| `participant:leave` | `user:removed`          | Member(s) left or were removed           |
| `admin:promote`     | —                       | Participant promoted to admin            |
| `admin:demote`      | —                       | Admin demoted to participant             |
| `group:name`        | —                       | Group renamed                            |
| `group:photo`       | —                       | Group photo changed                      |
| `group:emoji`       | `emoji:change`          | Group emoji changed                      |
| `poll`              | —                       | Poll created, voted on, or updated       |
| `thread:update`     | —                       | Any thread-level metadata change         |
| `nickname:change`   | —                       | Participant nickname changed             |
| `theme:change`      | —                       | Thread theme / colour changed            |
| `approval:mode`     | —                       | Group approval mode toggled              |
| `approval:request`  | —                       | Join request in an approval-mode group   |
| `call`              | —                       | Call started, ended, or missed           |

---

## Examples

Every runnable example is indexed in [examples/README.md](examples/README.md).

```bash
# Authentication
EMAIL=you@example.com PASSWORD=secret node examples/login.js
node examples/listen.js

# Messaging
THREAD_ID=123 MESSAGE="Hi!" node examples/send-message.js
THREAD_ID=123 IMAGE_PATH=/photo.jpg CAPTION="Look!" node examples/send-image.js
THREAD_ID=123 FILES="/a.jpg,/b.pdf" node examples/send-attachments.js
THREAD_ID=123 AUDIO_PATH=/voice.ogg node examples/send-voice.js
THREAD_ID=123 DOC_PATH=/report.pdf node examples/send-document.js
THREAD_ID=123 node examples/mark-read.js
THREAD_ID=123 node examples/typing.js
THREAD_ID=123 MESSAGE_ID=mid.xxx EMOJI="😍" node examples/message-reactions.js
THREAD_ID=123 MESSAGE_ID=mid.xxx QUOTE_TEXT="Original" REPLY="My reply" node examples/quote-reply.js
MESSAGE_ID=mid.xxx SOURCE_THREAD=123 DEST_THREADS="456,789" node examples/forward-message.js

# Real-time events
node examples/typing-events.js
node examples/read-events.js
node examples/group-events.js
node examples/poll-events.js
node examples/presence-events.js
node examples/named-events.js

# Conversation management
LIMIT=20 node examples/thread-list.js
LIMIT=20 node examples/group-list.js
LIMIT=10 node examples/recent-conversations.js
LIMIT=20 node examples/unread-conversations.js
THREAD_ID=123 node examples/archive-conversation.js
THREAD_ID=123 MUTE_SECONDS=3600 node examples/mute-conversation.js
QUERY="family" LIMIT=10 node examples/search-threads.js

# Message history & search
THREAD_ID=123 LIMIT=20 node examples/message-history.js
THREAD_ID=123 QUERY="hello" node examples/message-search.js

# Media
THREAD_ID=123 DEST_DIR=./downloads node examples/download-attachment.js
THREAD_ID=123 TYPE=images DOWNLOAD=1 DEST_DIR=./media node examples/shared-media.js

# Group management
PARTICIPANT_IDS="111,222,333" GROUP_NAME="My Group" node examples/create-group.js
THREAD_ID=123 ADD_IDS="444,555" REMOVE_ID="444" node examples/group-members.js
THREAD_ID=123 NAME="New Name" node examples/rename-group.js
THREAD_ID=123 EMOJI="🔥" node examples/group-emoji.js
THREAD_ID=123 IMAGE_PATH=/photo.jpg node examples/group-photo.js
THREAD_ID=123 USER_ID=456 NICKNAME="Cool Name" node examples/change-nickname.js
THREAD_ID=123 USER_ID=456 node examples/admin-controls.js
THREAD_ID=123 node examples/leave-group.js
THREAD_ID=123 node examples/thread-participants.js

# Data fetching
USER_ID=123 node examples/user-profile.js
QUERY="John Doe" node examples/search-users.js
node examples/friend-list.js

# Managers
node examples/cache-manager.js
node examples/retry-manager.js
node examples/request-manager.js
node examples/logger-fields.js

# Security
PASSPHRASE="secret" node examples/encrypted-session.js
PASSPHRASE="secret" EMAIL="you@example.com" PASSWORD="pass" node examples/secure-credentials.js
PASSPHRASE="secret" node examples/session-backup.js

# Health & reliability
node examples/health-monitor.js

# Plugin & middleware
node examples/plugin-system.js
THREAD_ID=123 node examples/middleware.js
```

---

## Repository Structure

```
kaisha-fca/
├── src/
│   ├── index.js      # Entry point — login(), all exports
│   ├── config.js     # Configuration loader and validator
│   ├── errors.js     # Typed error hierarchy
│   ├── cache.js      # Cache Manager — TTL-aware in-memory cache
│   ├── retry.js      # Retry Manager — exponential-backoff retry
│   ├── request.js    # Request Manager — Facebook API façade
│   ├── login.js      # Authentication flows (email + appstate)
│   ├── api.js        # All MessengerAPI methods (Messenger + media + groups)
│   ├── graphql.js    # Relay GraphQL client and verified operation table
│   ├── groups.js     # Facebook Groups administration
│   ├── pages.js      # Pages capability report (unsupported, with reasons)
│   ├── stories.js    # Stories capability report (unsupported, with reasons)
│   ├── media/        # Universal media pipeline (detect, validate, upload, convert)
│   ├── secure.js     # AES-256-GCM security utilities
│   ├── health.js     # Connection health monitor
│   ├── upload.js     # Multipart file upload pipeline
│   ├── download.js   # Authenticated file download pipeline
│   ├── listener.js   # MQTT payload parser and event dispatcher
│   ├── mqtt.js       # MQTT/WebSocket connection manager
│   ├── session.js    # Session state and disk serialisation
│   ├── http.js       # HTTP client with cookie management
│   ├── events.js     # Typed event emitter
│   ├── plugins.js    # Plugin system and middleware pipeline
│   ├── logger.js     # Structured, namespaced ANSI logger
│   └── utils.js      # Pure shared utility functions
├── types/
│   └── index.d.ts    # Complete TypeScript declarations
├── examples/         # 50+ runnable examples — one per feature
│   └── README.md     # Index of every example
├── docs/
│   ├── branding-audit.md      # Identity/branding audit report
│   ├── media.md               # Universal media pipeline reference
│   ├── groups.md              # Groups administration reference
│   └── facebook-capabilities.md # Supported vs unsupported Facebook features
├── test/             # Offline test suite (node:test)
├── scripts/          # Test runner, syntax checker, deploy check
├── .editorconfig     # Editor formatting rules
├── .gitignore
├── .npmignore
├── .env.example      # Documented environment variables (no secrets)
├── jsconfig.json     # VS Code IntelliSense configuration
├── package.json      # name: kaisha-fca, author and repository metadata
├── package-lock.json # Locked dependency tree used by `npm ci` on Render
├── render.yaml       # Render Blueprint — kaisha-fca web service
├── server.js         # Health-check server and CLI startup banner
├── LICENSE           # MIT — Kaisha FCA (Aldwin Padronia)
├── NOTICE            # Third-party attribution
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
└── README.md
```

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md)
before opening a pull request.

To report a security vulnerability, follow the process described in
[SECURITY.md](SECURITY.md). Do not open a public GitHub issue for
security-related matters.

---

## Author

**Kaisha FCA**<br>
Created and maintained by **Aldwin Padronia**<br>
Facebook: [https://www.facebook.com/share/1BPKkB55RK/](https://www.facebook.com/share/1BPKkB55RK/)<br>
GitHub: [https://github.com/whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

| Field | Value |
| --- | --- |
| Project | Kaisha FCA |
| Author | Aldwin Padronia |
| Facebook | [facebook.com/share/1BPKkB55RK](https://www.facebook.com/share/1BPKkB55RK/) |
| Repository | [github.com/whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca) |
| Issues | [github.com/whajqqbqkwjuw-oss/kaisha-fca/issues](https://github.com/whajqqbqkwjuw-oss/kaisha-fca/issues) |

The same identity is printed in the CLI startup banner (`npm start`) and
recorded in `package.json` (`name`, `author`, `homepage`, `repository`, `bugs`).

---

## Credits

Kaisha FCA was created and is actively maintained by **Aldwin Padronia**.
All original design, architecture, implementation, and documentation of
Kaisha FCA are the work of the author.

### Third-party attribution

Kaisha FCA builds on work by other developers, and that work stays attributed.
The complete list is in [`NOTICE`](NOTICE):

| Component | Source | Licence | Notes |
| --- | --- | --- | --- |
| `src/e2ee/` — Messenger end-to-end encryption implementation | [`fbapi-unofficial`](https://github.com/bhhoang/fbapi-unofficial) (commit `a95fe05b201a4f33cc7a7a35efb34381fb76b947`) | MIT — see [`src/e2ee/LICENSE-MIT`](src/e2ee/LICENSE-MIT) | Adapted to Kaisha FCA's HTTP, cookie, logging and WebSocket transports; see [`src/e2ee/NOTICE.md`](src/e2ee/NOTICE.md). |
| `axios` | [axios/axios](https://github.com/axios/axios) | MIT | Runtime dependency (HTTP client). |
| `ws` | [websockets/ws](https://github.com/websockets/ws) | MIT | Runtime dependency (WebSocket transport). |

Third-party copyright notices and licence texts are preserved as-is; the
Kaisha FCA rebranding does not claim authorship of that code.

---

## License

MIT © 2026 Aldwin Padronia. See [LICENSE](LICENSE).
Third-party components remain under their own licences (see [`NOTICE`](NOTICE)).