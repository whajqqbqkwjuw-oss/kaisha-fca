# Changelog

All notable changes to Kaisha FCA are documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).
Versioning: [Semantic Versioning](https://semver.org/).

---

## [Unreleased] — Bot compatibility, message editing and profile capabilities

### Added
- **Bot compatibility layer** (`src/compat.js`, applied to every `client.api` by
  `login()` and exported as `applyCompatibilityLayer`): GoatBot/ws3-fca calling
  conventions — `sendMessage(payload, threadID, cb, replyTo, isGroup)` and the
  native order, optional trailing callbacks on every native method, and the
  aliases bots look for (`getThreadInfo`, `getUserInfo`, `getUserID`,
  `getCurrentUserID`, `getThreadList`, `markRead`, `unsend`, `setNickname`,
  `setMessageReaction`, `addUserToGroup`, `removeUserFromGroup`,
  `sendTypingIndicator`/`sendTypingIndicatorV2`, `setBio`/`updateBio`/
  `setProfileBio`).
- `api.editMessage(text, messageID)` — edits a sent message through Facebook's
  LightSpeed `edit_message` queue (label `742`) and resolves only on the ack;
  E2EE threads and stale-client rejections raise typed `DeliveryError`s.
- `api.setBio(bio)` — `ProfileCometSetBioMutation` (`2725043627607610`),
  101-character cap, read-back reported as `verified: true/false`.
- `api.setPostReaction(postID, reaction)` — reacts to any post ID through
  `groups.react()` and the `CometUFIFeedbackReactMutation` operation.
- `api.createPost({ body, url, baseState, groupID })` — group posts reuse the
  verified composer payload; timeline posts use a derived `createProfilePost`
  payload and throw when Facebook returns no story URL instead of claiming
  success. Attachments are rejected (composer upload flow is unverified).
- `api.getUserID(query)` — typeahead user search returning the first numeric ID.
- `groups.createTimelinePost(message, { baseState })` and `groups.setBio(bio)`.
- `applyCompatibilityLayer` is a public export; `__compat` (non-enumerable) lets
  the client re-attach the message→thread cache listener after a disconnect.
- `docs/bot-compatibility.md`: calling-style matrix, alias table, the
  KaishaBotV3 command audit, deliberate non-aliases and the adapter change the
  bot itself needs.
- `test/compat.test.js`, `test/social-api.test.js`, plus timeline/bio cases in
  `test/groups.test.js` (28 new tests).

### Changed
- `reactToMessage` accepts the `(messageID, reaction)` shorthand; `thread_fbid`
  is only sent when the thread is known.
- `classifyResponse` treats a LightSpeed frame marked unsuccessful (or carrying
  an error code) as a failure, so an awaited edit fails with the real reason
  instead of timing out.
- `disconnect()` re-attaches the compatibility listener after clearing the
  emitter, keeping listener counts stable across reconnect cycles.
- Type declarations cover both `sendMessage` signatures, the new capabilities
  and every alias (`CompatMessagePayload`, `CompatThreadInfo`, `CompatUserInfo`).

---

## [Unreleased] — Automation system

### Added
- **Automation system** (`src/automation/`): 44 automations — 20 messenger,
  16 group, 8 account — plus a group-backup service, an interval scheduler and a
  transport-free `kaisha automation` / `kaisha backup gc` command handler. All
  automations are **off by default**.
- `client.automation` / `api.automation` — `list`, `get`, `enable`, `disable`,
  `configure`, `status`, `enableAll`, `disableAll`, `history`, `runNow`,
  `reattach`, `shutdown`.
- `client.backup` / `api.backup` — `createGroupBackup`, `getGroupBackup`,
  `getHistory`, `listGroups`, `exportBackup`, `previewRestore`, `restore`, `gc`,
  `setSchedule`, `getSchedule`, `getLogs`.
- `client.automationCommands({ text, senderID, isAdmin })` — parses and
  authorises `kaisha automation …` and `kaisha backup gc …`, returning
  `{ ok, reply, data }`. The bot application keeps owning its trigger.
- Storage adapters (`src/automation/store.js`): memory, atomic JSON file, and
  MongoDB through a caller-supplied `Db` handle (no driver bundled). Nothing
  credential-shaped is stored.
- `createScheduler()` — one timer per job, no self-overlap, bounded retries,
  `unref`-ed timers, `stopAll()`, and persistence/restore of job definitions.
- `config.automation` — `{ store, storeFile, mongoDb, mongoPrefix, adminIDs,
  prefix, onNotification, onEvent, maxHistory, maxMembers, backupRetention }`.
- New package export `kaisha-fca/automation`; new typed error `NotFoundError`.
- `client.reconnect()` — full teardown plus `listen()`; used by `autoreconnect`.
- `client.disconnect()` now returns a promise (still safe to ignore) and awaits
  automation shutdown so state is flushed before listeners are cleared.
- Docs: [docs/automation.md](docs/automation.md); tests in
  `test/automation-*.test.js` (offline, stubbed clients).

### Changed
- `KaishaClient.disconnect()` returns `Promise<void>` in the type declarations;
  the runtime cleanup is unchanged.
- Type declarations: `KaishaError.name` is now `string` so subclass literals type
  check; the declaration file compiles clean under `--strict`.

### Fixed
- Automation listeners are detached before `disconnect()` clears the emitter, so
  a later `listen()` re-attaches exactly once instead of leaking or duplicating.
- `manager.runNow()` returns the handler's result once instead of a nested
  `{ status, result }` envelope.

---

## [Unreleased] — Universal media, Groups administration, honest capability reporting

### Added
- **Universal media pipeline** (`src/media/`): 43 formats detected from file
  signatures (`mime.js`, `detect.js`), structural inspectors for images, video
  and audio (`image.js`, `video.js`, `audio.js`), a five-stage validation
  pipeline (`validate.js`), a temporary-file store (`cleanup.js`), source
  resolution for paths, Buffers, streams and remote URLs (`sources.js`),
  streaming multipart uploads with progress and bounded retries (`upload.js`),
  opt-in conversion via ffmpeg/ImageMagick (`conversion.js`) and the
  `createMediaPipeline()` facade (`index.js`).
- `client.api.sendMedia(threadID, sources, options)` — validated, streamed,
  confirmed-before-success multi-attachment sending.
- `client.api.uploadMedia(sources, options)` — upload without sending.
- `client.api.sendSticker(threadID, stickerID)` — stickers sent by ID.
- `client.media` — `detect`, `validate`, `prepare`, `prepareMany`, `upload`,
  `uploadMany`, `convert`, `capabilities()`.
- **Groups administration** (`src/groups.js`) via the Relay GraphQL client
  (`src/graphql.js`): group info, permissions, rules, member search, feed with
  paging, publish/edit/delete/pin/unpin posts, comments and replies, reactions
  and reaction lists, join-request approval/decline, invite, remove, block, and
  name/description updates.
- Permission gating for privileged group operations: `PermissionError` when the
  account is not an admin; `permissionVerified: false` when Facebook exposes no
  admin flag. `permissions().isModerator` is `null` because Facebook does not
  expose it.
- Honest capability objects for **Pages** (`src/pages.js`) and **Stories**
  (`src/stories.js`): `availability()` and `unsupported(operation)` explain why
  each operation cannot be served by the web surface and point at the Graph API.
- New typed errors: `GraphQLRequestError`, `PermissionError`,
  `NotSupportedError`.
- New package export `kaisha-fca/media`; new root exports `createMediaPipeline`,
  `mediaFormats`, `detectMedia`, `validateMedia`.
- Documentation: `docs/media.md`, `docs/groups.md`,
  `docs/facebook-capabilities.md`; examples `send-media.js`,
  `media-capabilities.js`, `group-admin.js`, `unsupported-features.js`.
- Tests: `media-detect`, `media-validate`, `media-sources`, `media-upload`,
  `media-conversion`, `media-api`, `graphql`, `groups`, `pages-stories`
  (105 new cases).

### Fixed
- Retry backoff no longer `unref()`s its timer, so an awaited retry cannot be
  abandoned when nothing else holds the event loop open.
- The temporary store registers itself only after construction (previously it
  referenced the store before initialisation).
- `parseCount()` no longer reads the "m" of "members" as a "millions" suffix
  (`"12,345 members"` → `12345`, not `12345000000`).
- `stsd` sample-entry fourcc is read at the correct payload offset, restoring
  video codec detection.

### Changed
- `src/api.js` builds its media pipeline lazily and tolerates a logger without
  `child()`, preserving backward compatibility for custom loggers and tests.

## [Unreleased] — Kaisha FCA identity, author metadata and Render deployment

### Added
- Render Blueprint (`render.yaml`) deploying the repository root as the
  `kaisha-fca` web service: `npm ci --no-audit --no-fund` → `npm start`,
  health check `/health`, `NODE_VERSION` pinned inside `engines.node`.
- `package-lock.json` (lockfileVersion 3) so `npm ci` is reproducible on Render
  and in CI.
- `NOTICE` listing third-party components and their original sources, plus the
  expanded third-party attribution table in `README.md`.
- `.env.example` documenting every environment variable the project reads.
- `CONTRIBUTING.md` and `SECURITY.md` (both referenced by the README).
- `npm run check:deploy` (`scripts/check-deploy.js`): validates `render.yaml`
  against `package.json`, then boots the health server and asserts `GET /health`.
- `test/server.test.js`: covers the health endpoint, `PORT` parsing and the
  startup banner.
- Startup banner in `server.js` announcing Kaisha FCA, its version, the author
  (Aldwin Padronia) and the official Facebook and GitHub links.
- `project` field in the `/health` payload.

### Changed
- Project identity is **Kaisha FCA** in documentation, log messages, logger
  namespaces, comments and the CLI banner. The previous short form was "Kaisha".
- `package.json` `name` is `kaisha-fca` (was `kaisha`), so published import
  specifiers are `kaisha-fca`, `kaisha-fca/cache`, `kaisha-fca/retry`,
  `kaisha-fca/request`, `kaisha-fca/secure`, `kaisha-fca/health`,
  `kaisha-fca/logger` and `kaisha-fca/session`. Sub-path exports themselves are
  unchanged; only the package name moved.
- `package.json` `author` now points at the official Facebook profile; `NOTICE`
  is included in the published files.
- `README.md` gained a deployment guide, an environment-variable table, an
  author identity block and a repository structure that matches the tree.

### Unchanged (deliberate compatibility)
- Public JavaScript identifiers keep their names: `KaishaError`,
  `KaishaClient`, `KaishaEventEmitter`, `KaishaConfig`, `KaishaPlugin` and
  related types. Renaming them would break consumers for a cosmetic change.
- Environment variables keep the `KAISHA_` prefix (`KAISHA_APPSTATE_JSON`,
  `KAISHA_E2EE_DEVICE_PATH`, `KAISHA_E2EE_LOG_LEVEL`).
- The on-disk E2EE device store stays at `.kaisha/e2ee_device.json`.
- Third-party code and notices are untouched: `src/e2ee/` remains adapted from
  `fbapi-unofficial` under its original MIT licence (`src/e2ee/LICENSE-MIT`).

---

## [Unreleased] — E2EE completeness repair

#### Breaking changes
- `E2EEConnectionInfo` gained optional fields (`connected`, `prekeySynchronized`,
  `prekeySync`, `signedPreKeyId`, `serverAcknowledgedSignedPreKeyId`). Existing
  fields (`userId`, `deviceId`) are unchanged.
- `E2EE uploadPreKeys(count, options?)` now reuses the current signed prekey by
  default and returns an extra `rotated` flag plus `serverCountVerified`.
  `serverPreKeyCount` is `null` when the server count could not be verified.
- `e2ee:error` may now be emitted with `nonFatal = true` and `code =
  'E2EE_PREKEY_SYNC_FAILED'` while the socket stays connected.
- `engines.node` is now `>=26.7.0 <27.0.0` instead of the exact pin `26.7.0`.
  The baseline is unchanged; `26.7.0` is still what CI pins, and the newest
  `26.x` release is tested beside it.
- Publishing and pool size are reported separately: `prekeySynchronized` means
  the signed prekey is acknowledged server-side, while `prekeyPool`,
  `prekeyPoolHealthy` and `prekeySync.pool` describe the one-time pool
  (`true` / `false` / `null` for "could not read"). `E2EE_PREKEY_COUNT_LOW` is no
  longer thrown; a verified low pool is reported, never hidden.

### Fixed

#### Lifecycle, security and event delivery
- `listen()` is idempotent: a second call returns the attempt already in flight
  instead of opening a second broker connection, replacing the manager callbacks
  and leaving the first promise unsettled. `disconnect()` clears the attempt so
  an explicit restart still reconnects.
- `mqttManager.connect()` closes a socket it replaces instead of leaking it, and
  frames from a replaced socket are ignored.
- Session files, encrypted secure storage, credential vaults and session backups
  are written owner-only (`0600`), and an existing world-readable file is
  tightened on the next save. Session files hold live cookies in plain text.
- A session cookie that has no domain-scoped record (an AppState entry exported
  without `domain`) is still sent: previously such cookies were silently dropped
  from the MQTT CONNECT and GraphQL `Cookie` headers, which makes the request
  unauthenticated. Cookies that do have a record keep their scoping.
- `KaishaEventEmitter` no longer recurses into a stack overflow when an `error`
  listener throws, no longer leaks an async listener's rejection as an
  unhandled rejection (which terminates the process by default), and reports
  which listener failed, including the original error when the failure is on the
  `error` channel.
- `RetryManager` re-throws a permanent failure unchanged instead of wrapping it
  in a `NetworkError` that claims retries were exhausted, and reports the number
  of attempts that actually ran. The request manager no longer retries permanent
  failures: a 4xx response (expired session, bad parameters, missing permission)
  is surfaced immediately, while transport errors and 5xx are still retried.
- `npm run test:unit` derives its file list from `test/` rather than a
  hand-maintained list, so a new test file can no longer be skipped in CI;
  `scripts/check-syntax.js` also validates `scripts/` and `examples/`.

#### Prekey synchronization
- Every upload now carries a **full one-time batch**, including an upload that
  only exists to publish the signed prekey. The previous behaviour uploaded a
  single one-time key in that case, which could leave the server pool at one key
  and then fail synchronization with "server count is still below 5 (reported
  1)" even though the upload had been acknowledged.
- The server count is re-read a bounded number of times after an acknowledgment
  before a low pool is reported, because the acknowledgment and the pool count
  are separate server-side reads.
- `PreKeyLow` notifications from the server now trigger a full-batch
  replenishment on the presence of `<count>`, matching how WhatsApp Web and the
  reference client behave, rate-limited so a burst of notifications cannot
  generate batches back to back.
- Prekey bundle parsing tolerates short `<registration>`/`<id>` values (leading
  zero bytes stripped) instead of throwing a range error, and IQ errors carry the
  server's error node in the rejection message.
- `getServerPreKeyCount()` rejects with `E2EE_PREKEY_COUNT_UNAVAILABLE` instead
  of returning `0`, so a network or IQ error can no longer be mistaken for an
  empty prekey pool.
- Prekey uploads record `uploadedSignedPreKeyId` only after the server
  acknowledges the IQ; a rejected or timed-out upload never becomes a
  successful synchronization.
- `syncPreKeys()` is single-flight, retries transient failures with bounded
  backoff, and resolves a state object (`synchronized`, `action`, `error`)
  instead of swallowing errors.
- One-time-prekey replenishment no longer rotates the signed prekey. Rotation
  happens only when the key was replaced or is older than seven days, and the
  private half is persisted before the public half is uploaded.
- E2EE readiness is reported separately from socket connectivity: a connected
  socket with a failed synchronization reports `prekeySynchronized: false`.
- Startup synchronization is awaited before `connectE2EE()` resolves.

#### Device store
- Writes are atomic (temporary file + rename) and keep `0600` permissions.
- A store that exists but cannot be parsed, is missing identity fields, or whose
  public key does not match its private key now raises
  `E2EE_DEVICE_STORE_INVALID` instead of being silently replaced with a new
  identity.
- Older signed prekeys are retained; `getSignedPreKeyById()` resolves legacy
  records and numeric/string IDs, and an acknowledgment marker whose key no
  longer exists is dropped on load.
- Sessions whose `pendingPreKey` was persisted as raw Buffers by older builds
  are normalized and still send a valid prekey message after a reload.

#### Signal Protocol
- A prekey message is authenticated before its one-time prekey is consumed, so a
  forged message can neither burn a one-time prekey nor install a broken session.
- Session mutations (ratchet advance, skipped keys) are committed only after the
  MAC verifies, so rejected messages can no longer corrupt a live session.
- Skipped-key derivation is bounded (`MAX_SKIP = 2000`); a crafted counter can no
  longer block the event loop.
- Malformed messages, missing signed-prekey IDs, unknown senders, duplicates and
  invalid bundle signatures raise classified errors with safe metadata.
- Prekey bundles must carry a verifiable signed-prekey signature.

#### Client lifecycle
- `disconnect()` rejects pending IQs (`E2EE_CLIENT_CLOSED`), clears timers and
  makes stale in-flight connection work abort instead of touching the client.
- The login frame handler is always restored, including on timeout.
- Retry receipts are throttled (at most three per message ID) and are not sent
  for duplicate or malformed messages.
- E2EE reconnection in the client uses exponential backoff with a bounded number
  of attempts instead of a fixed five-second loop.

### Added
- `client.e2eeStatus()` and `client.verifyE2EEServerSignedPreKey()`.
- Safe decryption diagnostics that log key IDs and synchronization state only.
- Offline test suites: `test/e2ee-store.test.js`, `test/e2ee-signal.test.js`,
  `test/e2ee-prekey-sync.test.js`, `test/e2ee-routing.test.js`.

### Known limitations
- Live Messenger acceptance (real account, real peer, real MQTT session) is not
  part of the automated suite; see the final report for the acceptance criteria.
- A signed prekey whose private half was lost before this release cannot be
  reconstructed; messages already encrypted to it remain undecryptable.

---

## [1.2.0] — 2026-08-07


#### Breaking changes
_None. All existing APIs remain fully compatible._

---

### New features

#### Cache Manager (`src/cache.js`)
- Standalone, dependency-free, TTL-aware in-memory cache.
- Per-entry TTL override and global `defaultTtlMs`.
- LRU-lite eviction: oldest entry is removed when `maxSize` is reached.
- Optional background sweep timer (`sweepIntervalMs`) to eagerly evict
  expired entries; timer is `unref()`-ed so it does not block process exit.
- `getOrFetch(key, loader, ttlMs?)` — async cache-aside helper; calls `loader`
  only on a cache miss and stores the result automatically.
- `stats()` — returns a `{ size, hits, misses, evictions }` snapshot.
- `keys()` — lists all non-expired keys currently held.
- `stop()` — stops the sweep timer for clean shutdown.
- Exported from `src/index.js` as `createCacheManager`.
- Accessible via the `kaisha/cache` sub-path export.

#### Retry Manager (`src/retry.js`)
- Configurable exponential-backoff retry wrapper; fully independent of any
  HTTP transport so it can wrap any async function.
- Options: `maxAttempts`, `baseDelayMs`, `maxDelayMs`, `jitterMs`,
  `timeoutMs` (per-attempt timeout races against a rejection timer).
- `shouldRetry(err, attempt)` predicate — retry only on specific error types.
- `onRetry(err, attempt, delayMs)` callback for logging and observability.
- `execute(fn)` — runs `fn`, retrying on failure per the configured policy.
- `wrap(fn)` — returns a permanently-wrapped async function.
- Throws `NetworkError` (with the original error as `cause`) when all
  attempts are exhausted.
- Exported from `src/index.js` as `createRetryManager`.
- Accessible via the `kaisha/retry` sub-path export.

#### Request Manager (`src/request.js`)
- High-level Facebook API façade that centralises:
  - Automatic `fb_dtsg`, `jazoest`, `lsd`, and session-token injection into
    every form body (previously duplicated in every `api.js` method).
  - Consistent stripping of Facebook's `for(;;);` JSON hijacking prefix.
  - Integration with `RetryManager` so all requests benefit from the same
    configurable retry policy.
  - Integration with `CacheManager` for idempotent GET-equivalent requests.
- `post(url, extra?, headers?)` — signed POST with automatic retry.
- `cachedPost(key, url, extra?, ttlMs?)` — like `post` but caches the result.
- `graphql(docID, variables)` — executes a Facebook GraphQL query.
- `buildBody(extra?)` — builds a signed `application/x-www-form-urlencoded`
  body string (exposed for advanced use).
- `parseFB(raw)` — strips `for(;;);` and parses JSON; throws `NetworkError`
  on malformed responses.
- `cacheStats()`, `invalidate(key)`, `clearCache()` — cache management.
- Exposed on `KaishaClient` as `client.request`.
- `disconnect()` now calls `requestManager.clearCache()` so no stale data
  lingers after a session ends.
- Exported from `src/index.js` as `createRequestManager`.
- Accessible via the `kaisha/request` sub-path export.

---

### Improvements

#### `src/logger.js`
- `withFields(fields)` — creates a sibling logger that prepends structured
  key-value pairs (`key=value`) to every output line, enabling per-request
  or per-thread tracing without a separate logging library.
- `child()` now passes the resolved `_minLevel` integer to child loggers
  directly, preventing level drift when the original level string is not
  present in the level map.
- `formatValue` handles `BigInt` (rendered as `123n`), `Symbol`, and
  `undefined` explicitly, eliminating `[object Object]` surprises.

#### `src/errors.js`
- `toJSON()` method added to every error class, returning
  `{ name, message, cause? }` suitable for structured logging or HTTP
  error responses.
- `RateLimitError` added — extends `NetworkError`; carries an optional
  `retryAfterMs` field indicating how long to wait before retrying.
- `ValidationError` added — carries an optional `field` property identifying
  the failing argument name.
- All classes use `new.target.name` for the `name` property so every
  subclass reports the correct name automatically without manual assignment.
- `Error.captureStackTrace` is called in the base constructor when available
  (V8 environments) to produce cleaner stack traces.

#### `src/config.js`
- `assertRange(field, value, min, max)` helper extracted to eliminate the
  duplicated integer-validation pattern across every field check.
- Validation ranges widened to reflect real-world usage (e.g. `timeout`
  now accepts up to 600 000 ms instead of 300 000 ms).
- `DEFAULTS` exported as a named constant so external tooling can reference
  default values without instantiating a configuration object.

#### `src/index.js`
- Version bumped to `1.2.0`.
- `createCacheManager`, `createRetryManager`, and `createRequestManager`
  added to the public exports.
- `client.request` (`RequestManager`) exposed on `KaishaClient`.
- `disconnect()` calls `requestManager.clearCache()` to release memory on
  session end.
- Version string in startup log message updated to `1.2.0`.

---

### Repository additions

#### `CONTRIBUTING.md`
- Code of conduct, project structure overview, coding style guide (indentation,
  quotes, line endings, variable declarations, error types).
- Pull request process: fork, branch, syntax check, JSDoc, examples,
  CHANGELOG, PR.
- Bug reporting guide: required information (Node.js version, Kaisha version,
  reproduction script, stack trace).

#### `SECURITY.md`
- Vulnerability disclosure policy: private reporting via GitHub Security
  Advisories; 72-hour acknowledgement SLA.
- Supported versions table.
- Cryptographic design summary table.
- In-scope / out-of-scope definitions.

#### `.editorconfig`
- Enforces 2-space indentation, LF line endings, UTF-8 charset, trailing
  whitespace removal, and a final newline across all editors and operating
  systems.
- Markdown files exempt from trailing-whitespace trimming.

#### `jsconfig.json`
- Enables VS Code `checkJs` and `strictNullChecks` for the CommonJS
  codebase.
- Declares path aliases for all sub-path exports so IDE go-to-definition
  resolves correctly: `kaisha`, `kaisha/cache`, `kaisha/retry`,
  `kaisha/request`, `kaisha/secure`, `kaisha/health`, `kaisha/logger`,
  `kaisha/session`.

#### `.npmignore`
- Prevents development files, editor config, test fixtures, and sensitive
  `.enc` session files from being included in an `npm publish` artifact.

---

### package.json changes
- Version `1.2.0`.
- Sub-path exports added: `kaisha/cache`, `kaisha/retry`, `kaisha/request`.
- `CONTRIBUTING.md` and `SECURITY.md` added to the `files` array so they
  are included in npm packages.
- Keywords expanded: `cache`, `retry` added.

---

### TypeScript declarations (`types/index.d.ts`)
- `CacheManager`, `CacheStats`, `CacheManagerOptions` — full interface set
  for the Cache Manager.
- `RetryManager`, `RetryOptions` — full interface set for the Retry Manager.
- `RequestManager`, `RequestManagerOptions` — full interface set for the
  Request Manager.
- `RateLimitError` class declaration with `retryAfterMs` property.
- `ValidationError` class declaration with `field` property.
- `Logger.withFields(fields)` method added to the `Logger` interface.
- `KaishaClient.request: RequestManager` added to `KaishaClient`.

---

### Examples added
- `examples/cache-manager.js` — demonstrates TTL, `getOrFetch`, stats,
  invalidation, and the background sweep.
- `examples/retry-manager.js` — demonstrates flaky function retry, custom
  `shouldRetry` predicate, per-attempt timeout, and `wrap()`.
- `examples/request-manager.js` — demonstrates `client.request.cachedPost`,
  cache statistics, and manual invalidation against a live session.
- `examples/logger-fields.js` — demonstrates `withFields()` and `child()`
  chaining for structured per-request tracing.

---

### Documentation
- `README.md` fully rewritten:
  - Updated project description and feature list to cover every implemented
  - Node.js ≥ 22.0.0 requirement prominently stated.
  - Dedicated sections for Cache Manager, Retry Manager, Request Manager,
    Logger (`withFields`), new error types, and sub-path imports.
  - Repository structure updated to include new source files and repository
    files.
  - Contributing and Security sections added.
  - Author and Credits sections updated.

---


#### Breaking changes
_None._

### Added
- `src/config.js` — centralised `loadConfig()` validator.
- `src/errors.js` — typed error hierarchy: `KaishaError`,
  `AuthenticationError`, `NetworkError`, `ConnectionError`, `SessionError`,
  `PluginError`, `ConfigurationError`, `AttachmentError`.
- `KaishaEventEmitter.listenerCount(event)`.
- `PluginSystem.installedPlugins()` returns a frozen, sorted list.
- `types/index.d.ts` — complete TypeScript declarations.

### Changed
- Node.js engine raised to `>=22.0.0`.
- `package.json` — `exports` map, `repository`, `homepage`, `bugs`,
  expanded `keywords`, `author` as object.
- `src/utils.js` — `randomString` O(n); `deepMerge` skips `undefined`
  source values.
- `src/logger.js` — child loggers inherit the parent's resolved level integer.
- `src/events.js` — listener errors routed through `'error'` event; one-time
  listeners snapshotted before iteration.
- `src/plugins.js` — `PluginError` used; `wrapAPI` null-prototype output.
- `src/http.js` — `NetworkError` on permanent failure; frozen `BASE_HEADERS`.
- `src/session.js` — `SessionError`; atomic `save()`.
- `src/health.js` — frozen `report()` snapshots; `ConnectionError`.
- `src/mqtt.js` — `exponentialBackoff` helper; ping interval `unref`.
- `src/secure.js` — `SessionError` / `ConfigurationError`; temp-file name
  includes `Date.now()`.
- `src/index.js` — delegates to `loadConfig()`; typed errors exported.

### Fixed
- Event listener set mutation during `once` dispatch.
- `wrapAPI` producing `undefined` slots for non-function API values.
- Concurrent writes to the same secure file leaving orphaned temp files.
- `health.report()` returning a mutable object that listeners could corrupt.

---


### Added
- First complete TypeScript declaration file (`types/index.d.ts`).
- `CHANGELOG.md`.
- `exponentialBackoff()` shared utility.
- `randomString` rewritten from O(n²) to O(n).

### Changed
- `src/http.js` and `src/mqtt.js` share the `exponentialBackoff` helper.
- MQTT ping interval `unref()`-ed.
- `package.json`: `types`, `engines ≥16`, `files` array.
- Removed unused `mqtt`, `axios-cookiejar-support`, `tough-cookie` packages.

---


### Added
- Named event aliases: `reply`, `unsend`, `seen`, `user:added`,
  `user:removed`, `emoji:change`, `thread:update`, `nickname:change`,
  `theme:change`, `approval:mode`, `approval:request`, `call`.

---


### Added
- `src/secure.js` — AES-256-GCM encrypted storage, credential vault,
  cache, token manager, session backup / restore.
- `src/health.js` — connection health monitor with configurable thresholds
  and automatic MQTT session recovery.
- `client.health` exposed on `KaishaClient`.

---


### Added
- MQTT events: `participant:join`, `participant:leave`, `admin:promote`,
  `admin:demote`, `group:name`, `group:photo`, `group:emoji`, `poll`,
  `presence`.

---


### Added
- `fetchGroupList`, `fetchRecentConversations`, `fetchUnreadConversations`.
- `archiveConversation`, `unarchiveConversation`.
- `muteConversation`, `unmuteConversation`.
- `searchThreads`.
- `isArchived`, `isMuted` fields on `ThreadListItem`.

---


### Added
- `changeNickname`, `promoteAdmin`, `demoteAdmin`, `leaveGroup`.
- `removeReaction`.
- `typing` event (started / stopped typing).
- `message:seen` event (read receipts).

---


### Added
- `fetchMessageHistory` (paginated), `searchMessages`.
- `forwardMessage`, `quoteReply`.
- `sendVoiceMessage`, `sendDocument`.
- `downloadAttachments`, `fetchSharedMedia`.
- `src/download.js` — authenticated file download pipeline.

---


### Added
- `createGroup`, `addMembers`, `removeMember`, `renameGroup`.
- `changeGroupEmoji`, `changeGroupPhoto`.
- `fetchThreadParticipants`.
- `sendImage`, `sendAttachments`.
- `src/upload.js` — multipart file upload pipeline.

---


### Added
- `markAsRead`, `markAsUnread`, `startTyping`, `stopTyping`.
- `fetchThreadList`, `fetchUserProfile`, `searchUsers`, `fetchFriendList`.
- `autoRead` / `autoSeen` configuration options.
- `src/plugins.js` — plugin system and middleware pipeline.
- `client.use()`, `client.addMiddleware()`.

---


### Added
- Email / password and appstate-based authentication.
- MQTT/WebSocket connection to Facebook Messenger.
- `sendMessage`, `replyMessage`, `reactToMessage`, `unsendMessage`.
- `fetchUserInfo`, `fetchThreadInfo`.
- `message`, `message:reply`, `message:react`, `message:unsend` events.
- Automatic exponential-backoff reconnection.
- `src/index.js`, `src/login.js`, `src/api.js`, `src/listener.js`,
  `src/mqtt.js`, `src/session.js`, `src/http.js`, `src/events.js`,
  `src/logger.js`, `src/utils.js`.
