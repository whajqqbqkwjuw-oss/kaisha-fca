# Automation System

Kaisha FCA ships 44 automations — 20 messenger, 16 group, 8 account — plus a
group-backup service and a `kaisha automation` / `kaisha backup gc` command
handler. They are built **on top of the existing event emitter and public API**:
there is no second event system, no second transport and no duplicated Facebook
code.

Everything is **OFF by default**. Nothing is subscribed, scheduled or persisted
until an automation is enabled explicitly.

---

## 1. Guarantees

| Guarantee | How it is met |
|---|---|
| Independent on/off | Each automation has its own settings row; enabling or disabling one touches only its own listeners and jobs. |
| Persistent state | `enabled`, `config`, counters and scratch state are written to a store (memory, JSON file or MongoDB). A restart restores exactly what was on. |
| Own configuration | `configure(name, patch)` validates against the automation's own option schema. Unknown keys are rejected, wrong types throw `ValidationError`. |
| Start/stop lifecycle | `enable()` attaches listeners and schedules jobs; `disable()` detaches them and cancels the jobs. |
| No listener/timer leaks | One listener per (automation, event); `attach()` is idempotent, so reconnects and repeated `listen()` calls cannot duplicate subscriptions. Every timer is cleared on disable and on `shutdown()`. |
| Failure isolation | A throwing handler is recorded (`failureCount`, `lastError`, history) and reported as an `error` notification. Other automations keep running. |
| Execution history | Every run, skip and failure is appended to a bounded history (`manager.history()`), with the optional result payload. |
| Duplicate prevention | Message automations de-duplicate by message id; scheduled jobs never overlap with themselves (`inFlight` guard). |
| Honest availability | Three automations Facebook's web surface cannot support are marked `available: false` with a reason and cannot be enabled. |

---

## 2. Getting started

```js
const { login } = require('kaisha-fca');

const client = await login(
  { type: 'appstate', appstate },
  {
    automation: {
      storeFile: '.kaisha/automation.json', // or { mongoDb: db } or nothing (memory)
      adminIDs: ['100000000000001'],        // who may run `kaisha …` commands
      onNotification: (n) => console.log(n.automation, n.title, n.body),
    },
  },
);

await client.listen();                      // starts the automations that were on

client.automation.enable('autoread');
client.automation.configure('autoreply', {
  reply: 'Hello {name}!',
  cooldownMs: 5000,
});

console.log(client.automation.status());
```

`login()` builds the system; `listen()` reads persisted state and starts the
automations that were enabled; `disconnect()` detaches every listener, stops
every timer and flushes state before the emitter is cleared.

### Storage

| Option | Adapter | Notes |
|---|---|---|
| *(none)* | in-memory | Default. State disappears with the process. |
| `storeFile: '…json'` | JSON file | Atomic writes (temp file + rename), mode `0600`, corrupt files are reported and replaced. |
| `mongoDb: db` | MongoDB | Uses **your** existing `Db`/client handle. No driver is bundled and no connection is created. Collections are prefixed (`kaisha_automation_settings`, `kaisha_group_backups`, …). |
| `store` | custom | Anything implementing `get`/`set`/`delete`/`list`/`clear`/`push`. |

Only automation settings, state, schedules, history, backups and logs are
stored — never cookies, tokens or AppState.

---

## 3. Messenger automations (20)

| Name | What it does | Key options |
|---|---|---|
| `autoreply` | Replies to messages matching rules, as a reply to the triggering message. | `rules: [{ match, reply }]`, `reply`, `cooldownMs`, `ignoreGroups` |
| `autowelcome` | Greets new participants in group chats. | `message` (`{name}`, `{thread}`) |
| `autogoodbye` | Says goodbye when a participant leaves. | `message` |
| `autogreeting` | One-time greeting per user per thread. | `message` |
| `autoread` | Marks incoming threads as read. | `ignoreGroups` |
| `autounsenddetection` | Reports messages the sender unsent. | `includeBody` |
| `autoreactiondetection` | Reports reactions added/removed. | `ignoreSelf` |
| `autotyping` | Shows a short typing indicator. | `durationMs`, `ignoreGroups`, `ignoreSelf` |
| `autopresence` | **Unavailable** — publishing own presence needs the gateway websocket, which this library does not implement. Incoming presence is available (`presence`) and handled by `autopresencemonitoring`. | — |
| `autokeyworddetection` | Emits `automation:keyword` for configured keywords. | `keywords`, `caseSensitive`, `includeGroups` |
| `automessagenotification` | Notification per incoming message. | `ignoreGroups`, `ignoreSelf`, `previewLength` |
| `autoattachmentdetection` | Reports messages with attachments. | `ignoreSelf` |
| `automedianotification` | Reports image/video/audio separately. | `ignoreSelf` |
| `autogroupnotification` | Reports messages in group chats. | `ignoreSelf` |
| `autonicknamenotification` | Reports nickname changes. | — |
| `autogroupnamenotification` | Reports conversation name changes. | — |
| `autoparticipantnotification` | Reports joins and leaves. | — |
| `automessagemonitoring` | Counts messages and reports volume every interval. | `reportEveryRuns` |
| `autodeliverymonitoring` | **Unavailable** — Facebook's MQTT stream exposes read receipts (`message:seen`), not per-message delivery receipts. Use `autoreadmonitoring`. | — |
| `autoreadmonitoring` | Aggregates read receipts per thread, emits `automation:read-receipt`. | — |

## 4. Group automations (16)

| Name | What it does | Key options |
|---|---|---|
| `autowelcomemember` | Welcomes new group members. | `message`, `requireGroup` |
| `autogoodbyemember` | Says goodbye when a member leaves. | `message` |
| `autogroupactivitynotification` | Reports activity every *n* messages. | `threshold` |
| `autogroupchangenotification` | Reports name/photo/emoji/theme changes. | — |
| `autoadminchangenotification` | Reports admin promotions/demotions. | — |
| `automoderatorchangenotification` | **Unavailable** — no moderator flag or event exists on the web surface. | — |
| `autokeywordalert` | Alerts when a keyword appears in a group chat. | `keywords`, `alertLevel` |
| `autogrouprulesnotification` | Polls group rules and reports changes. | `groupIDs` |
| `autogroupmessagenotification` | Reports group messages. | `ignoreSelf` |
| `autogroupmembermonitoring` | Polls membership, reports additions/removals. | `groupIDs`, `limit` |
| `autogroupbackup` | Scheduled backups of group info + member snapshot. | `groupIDs`, `notifyAdmins` |
| `autogroupmemberchangebackup` | Backs up immediately after a membership change. | `numericGroupIDsOnly` |
| `autogroupsettingsbackup` | Daily snapshot of name/description/privacy/counts. | `groupIDs` |
| `autogroupbackupnotification` | Reports backup completion/failure. | — |
| `automoderation` | Applies explicit moderation rules (delete / remove member / notify). | `rules`, `authorizedActions`, `adminIDs`, `dryRun` |
| `autogroupactivitylogging` | Appends group events to a persistent log. | `maxEntries` |

Group automations that call the groups capability use the existing
`client.groups` methods and therefore inherit their permission gating:
`PermissionError` for non-admins, `permissionVerified: false` when Facebook is
silent.

### Moderation is conservative

* only **explicit rules** match — `keyword`, `regex`, `link`, `mentionSpam`;
* only actions listed in `authorizedActions` run (`notify` by default);
* `dryRun: true` by default, so enabling the automation never deletes anything
  until an operator turns dry-run off;
* rule matches, skipped actions and performed actions are all recorded in the
  history, with the reason for every skip.

## 5. Account automations (8)

| Name | What it does | Key options |
|---|---|---|
| `autoreconnect` | Re-establishes the listener after a disconnect with exponential backoff. | `maxAttempts`, `baseDelayMs` |
| `autosessionmonitoring` | Checks that `c_user`/`xs` are still present; reports a missing cookie. | — |
| `autoconnectionmonitoring` | Polls MQTT state and reports changes. | — |
| `autopresencemonitoring` | Tracks `presence` events, emits `automation:presence`. | — |
| `autoerrornotification` | Notification for every `error` event. | `includeStack` |
| `autoratelimitmonitoring` | Classifies rate-limit errors (`code`, `name`, 429, message). | — |
| `autoaccountactivitynotification` | Hourly summary of messages/errors observed. | — |
| `automqttmonitoring` | Reports `connected` / `disconnected` / `reconnecting`. | — |

`autoreconnect` calls `client.reconnect()` (a full teardown followed by
`listen()`), falling back to `listen()` for minimal custom clients, and gives up
with an `error` notification after `maxAttempts`.

No account automation bypasses checkpoints, two-factor challenges or any other
authentication protection. Session monitoring only *reports*; it never
re-authenticates.

---

## 6. Scheduler

Scheduled automations register one job per automation through
`src/automation/scheduler.js`:

* one timer per key — re-scheduling replaces the old timer;
* no overlap (`inFlight` guard) so a slow backup cannot pile up;
* bounded retries with backoff (`maxRetries`, default 2), then the job waits for
  its next interval;
* timers are `unref()`-ed so they never keep a process alive on their own;
* `stopAll()` clears every timer while keeping the persisted definitions;
* `restore(factories)` re-creates jobs for factories that still exist.

Intervals below one second are rejected (`ValidationError`).

---

## 7. Public API

```js
client.automation.list()                        // every automation + state
client.automation.get('autoread')
client.automation.enable('autoread')
client.automation.enable('all')                 // skips unavailable entries
client.automation.disable('autoread')
client.automation.configure('autoreply', { reply: 'hi' })
client.automation.status()                      // counts, jobs, listeners
client.automation.history({ name: 'autoread', limit: 20 })
client.automation.runNow('autogroupbackup')     // run a scheduled automation once
client.automation.enableAll({ group: 'messenger' })
client.automation.disableAll()
await client.automation.shutdown()

await client.backup.createGroupBackup('123456789')
await client.backup.getGroupBackup('123456789')
await client.backup.getHistory('123456789')
await client.backup.exportBackup('123456789', { format: 'csv' })
await client.backup.previewRestore(backupID)
await client.backup.restore(backupID, { inviteMissing: true, updateInfo: true })
```

`client.api.automation` and `client.api.backup` mirror the same objects for code
that works with the wrapped API.

Notifications are delivered to `config.automation.onNotification` and emitted as
`automation:notification` on the client emitter. They are data — the application
decides where they go.

---

## 8. Group backup

A backup record contains:

| Field | Source |
|---|---|
| group id, name, url, description, privacy, discoverability | `groups.info()` |
| member count (+ `memberCountSource`) | `groups.info()` (GraphQL, About page fallback) |
| member ids, names, profile urls | `groups.members()` — **one page**, capped at `maxMembers` (≤ 100) |
| admins / moderators | **`null`** — Facebook's web payload exposes no role flag for other people |
| timestamp, reason, status, checksum, previous backup id | local |
| changes (`added`, `removed`, `infoChanged`) | diff against the previous record |
| limitations | fixed, listed in every record |

Identical consecutive snapshots are **not** stored twice — the previous record is
returned with `deduplicated: true`.

### Restore is limited — by Facebook, not by Kaisha

`previewRestore()` compares a stored backup with the live group and lists missing
members, new members and information differences. Nothing is changed.

`restore(backupID, { inviteMissing, updateInfo })` can only:

* attempt invites to members that are still listed in the snapshot (Facebook may
  refuse users who left or blocked the group) — chunked at 100 per call;
* write back the name and description.

It **cannot** re-add members, restore moderators/admins, or restore settings the
web surface does not expose. The result therefore reports
`membershipRestored: false` and a note; per-action failures are returned instead
of being thrown away.

### Commands

```
kaisha automation list
kaisha automation status
kaisha automation on <name> | all
kaisha automation off <name> | all
kaisha automation history [name]

kaisha backup gc on [groupID…]
kaisha backup gc off
kaisha backup gc now [groupID…]
kaisha backup gc status
kaisha backup gc list
kaisha backup gc history <groupID>
kaisha backup gc export <groupID> [json|csv]
kaisha backup gc preview <backupID|groupID>
kaisha backup gc restore <backupID> [invite] [info]
```

The handler is transport-free: it takes `{ text, senderID, isAdmin }` and returns
`{ ok, reply, data }`. KaishaBotV3 (or any bot) keeps owning its `kaisha` trigger
and forwards the text to `client.automationCommands(...)`. No bot code lives in
this library. Commands require the sender to be in `adminIDs` or the host to pass
`isAdmin: true`; unauthorised callers get an explicit refusal and nothing changes.

---

## 9. Security and reliability notes

* No credentials, cookies, tokens or AppState are written by the automation
  system; tests assert this for the file store and for backup records.
* Handler failures never escape as unhandled rejections: they are caught, logged,
  persisted and reported.
* `shutdown()` (also called by `disconnect()`) detaches listeners, stops timers
  and flushes state, so a restart resumes cleanly.
* Duplicate messages and overlapping scheduled runs are suppressed rather than
  executed twice.
* Nothing in this subsystem fabricates a Facebook result: unsupported operations
  throw `NotSupportedError`, and unavailable automations carry the reason.

## 10. Tests

`test/automation-*.test.js` run fully offline:

* `automation-manager.test.js` — registry coverage, defaults, lifecycle,
  isolation, dedupe, restart persistence, shutdown;
* `automation-backup.test.js` — records, dedupe, diffs, export, preview/restore
  limits, GC;
* `automation-commands.test.js` — parsing, authorisation, output;
* `automation-store-scheduler.test.js` — store adapters (including a fake
  MongoDB), scheduler guarantees;
* `automation-client.test.js` — `login()`/`listen()`/`disconnect()` wiring with
  stubbed modules.

The clients, groups and stores are stubs: no Facebook request is made and no
result is presented as a live confirmation.
