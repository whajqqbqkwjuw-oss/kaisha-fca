# Bot framework compatibility

Kaisha FCA speaks its own promise-based API, but most Messenger bot frameworks
in the wild (GoatBot v2, ws3-fca derivatives, NexusFCA-style bots, and the
KaishaBotV3 translation layer) were written against a callback API with a
different argument order. This library now answers to **both**.

The layer lives in [`src/compat.js`](../src/compat.js) and is applied to every
`client.api` automatically by `login()`. It is also exported as
`applyCompatibilityLayer(api, { events, logger, getUserID })` if you want it on a
client you built yourself.

## What "compatibility" means here

The layer only **reshapes calls and results of methods the native API already
implements**. It never invents a result, never swallows an error, and never
claims a delivery it did not receive:

* every wrapper returns a promise **and** invokes an optional trailing callback;
* a rejection reaches the callback *and* the promise (so an un-awaited call
  still fails loudly);
* `sendMessage` accepts either argument order and either style;
* aliases point at the same implementation (no duplicated logic, no drift).

## Calling styles

| Style | Example |
|---|---|
| Native (promise) | `await api.sendMessage(threadID, 'hi')` |
| Native + callback | `api.sendMessage(threadID, 'hi', (err, info) => {})` |
| Bot payload | `api.sendMessage({ body: 'hi' }, threadID, cb, replyTo, isGroup)` |
| Bot text-first | `api.sendMessage('hi', threadID, cb)` |
| Native order is kept when ambiguous | both arguments look like thread IDs → `(threadID, message)` wins, because that is the documented signature |

`sendMessage` payload fields:

| Field | Behaviour |
|---|---|
| `body` / `text` | Message text |
| `replyTo`, `replyMessageID`, `messageID` (payload) or the extra string argument | Sent as a reply |
| `attachment` / `attachments` | Routed to `sendAttachments(threadID, sources, caption)` |
| `sticker` | Routed to `sendSticker(threadID, stickerID)`; a `body` is sent as a second message |
| `url` | **Appended to the text.** There is no share-card (link preview) payload on the supported surface, so a preview is never promised |
| `mentions` | Passed through in the text; no synthetic mention list is generated |
| `threadID` (payload) | Accepted when the positional thread ID is absent |

## Method aliases

| Bot name | Kaisha implementation | Notes |
|---|---|---|
| `sendMessage(payload, threadID, cb, replyTo, isGroup)` | `sendMessage` | Dual signature, see above |
| `getThreadInfo(threadID, cb)` | `fetchThreadInfo` + `fetchThreadParticipants` | Adds `threadID`, `threadName`, `adminIDs`, `adminIDsComplete`. `adminIDs` comes from real participant flags; when the participant call fails the list is `[]` and `adminIDsComplete` is `false` — it is never guessed |
| `getUserInfo(idOrIds, cb)` | `fetchUserInfo` (one call per ID) | Returns a map keyed by user ID with `name`, `firstName`, `profilePictureURL`, `thumbSrc`, `gender`, `vanity` |
| `getUserID(name, cb)` | `searchUsers` | Native implementation; first numeric ID |
| `getCurrentUserID()` | session | Synchronous, also invokes a callback |
| `getThreadList(limit, ts, tags, cb)` | `fetchThreadList({ limit })` | Extra arguments are ignored |
| `markRead` | `markAsRead` | Alias |
| `unsend` | `unsendMessage` | Alias |
| `setNickname(name, threadID, userID)` | `changeNickname` | Both orders accepted |
| `setMessageReaction(emoji, messageID[, threadID])` | `reactToMessage` / `removeReaction` | Without a thread it uses the message → thread cache fed by incoming `message` events (bounded to 2000 entries) |
| `addUserToGroup(userID, threadID)` | `addMembers` | Argument order swapped |
| `removeUserFromGroup(userID, threadID)` | `removeMember` | Argument order swapped |
| `sendTypingIndicator(isTyping, threadID)` / `sendTypingIndicatorV2` | `startTyping` / `stopTyping` | Group flag inferred from a `t_…` thread ID |
| `setBio` / `updateBio` / `setProfileBio` | `setBio` | All three names point at the same method |
| `editMessage(text, messageID)` | LightSpeed `edit_message` | Native capability, added for bot compatibility |
| `setPostReaction(postID, reaction)` | `groups.react` | Post IDs, not message IDs |
| `createPost({ body, baseState, groupID })` | group composer / timeline composer | Resolves with the post URL or throws |
| `getUserID(query)` | `searchUsers` | Native capability |

### Deliberately **not** aliased

| Bot name | Why |
|---|---|
| `setActiveStatus`, `setOptions({ online })` | Publishing your own "active now" needs Facebook's gateway websocket, which the MQTT sync channel does not carry. Presence *events* are still delivered. Defining a stub would make a bot believe presence works, so the method stays absent and bots report it as unsupported. |
| `sendFriendRequest`, `respondFriendRequest` | No reachable web endpoint in this client. Same reasoning: absence is the honest signal. |
| `listenMqtt(...)`, `getCtx`, `httpGet`, `httpPost`, `safetyManager` | Removed surfaces of other libraries. Use `client.listen()`, `client.events` and the documented API instead. |

## KaishaBotV3 command audit

The consumer bot at `whajqqbqkwjuw-oss/KaishaBotV3` pins an older Kaisha commit
(`6e038ad`) and wraps `client.api` in its own adapter
(`services/messengerService.js` → `createBotApi`). It calls 44 distinct `api.*`
names. Two independent things decide whether a command works:

1. **Does Kaisha implement the capability?**
2. **Does the bot's adapter forward it?**

(1) is this repository's job. (2) is the bot's own code, and that repository is
not modified here.

### Result of the audit

| Bot command / service | Capability it needs | Kaisha status | Works today? |
|---|---|---|---|
| `ping` | `editMessage` | Implemented (LightSpeed `742`, mock-tested) | Only if the bot forwards `raw.editMessage` |
| group actions (`utils/groupActions.js`) | `editMessage`, `fetchThreadInfo` | Implemented / Implemented | `fetchThreadInfo` yes; `editMessage` only with the forwarder |
| `fbpost`, `sharelink`, `post` (`FacebookSocialService`) | `createPost` | Implemented for groups (live-pattern payload), timeline unverified | Only if the bot forwards `raw.createPost` |
| `reactpost` (`FacebookSocialService`) | `setPostReaction` | Implemented (`groups.react`) | Only if the bot forwards `raw.setPostReaction` |
| `bio` (`commands/bio.js`) | `setBio` / `updateBio` / `setProfileBio` | Implemented + verified read-back | Only if the bot forwards `raw.setBio` (all three probe names are aliased) |
| `online` / presence (`PresenceService`) | `setActiveStatus` | **Unsupported by the platform** | No — the bot already reports this honestly |
| `addfriend` / friend requests | `sendFriendRequest` | **Unsupported by the platform** | No — the bot already reports this honestly |
| everything else (184 send sites, unsend, markAsRead, getUserInfo, getThreadInfo, nickname, reactions, typing, attachments, thread list, profile, search) | native methods | Implemented | **Yes** — the adapter calls them directly, and they now also accept callbacks so the bot's timeout wrapper is not needed |

So no bot command crashes and no command silently "succeeds": the four
capability gaps the bot still shows come from its own adapter, not from Kaisha.
Until the bot is updated, those commands report "unsupported" through the bot's
own guard rather than failing halfway.

### The adapter change the bot needs (bot-side, not applied here)

```js
// services/messengerService.js → createBotApi(), inside the `api` object
createPost:      (...args) => raw.createPost(...args),
setPostReaction: (...args) => raw.setPostReaction(...args),
editMessage:     (...args) => raw.editMessage(...args),
setBio:          (...args) => raw.setBio(...args),
updateBio:       (...args) => raw.setBio(...args),
setProfileBio:   (...args) => raw.setBio(...args),
```

Six lines, no other change: the bot's `callDual`/`dualCall` wrapper already
handles promises and callbacks, and the commands already probe for these names.
Applying them is a decision for the bot's maintainer — this repository keeps its
own API stable and does not modify the consumer.

## Verifying the layer

```bash
npm run lint                       # syntax check of every source file
node --test test/compat.test.js    # argument orders, callbacks, aliases, admin truthfulness
node --test test/social-api.test.js# editMessage, setBio, setPostReaction, createPost, getUserID
node --test test/groups.test.js    # timeline post + bio mutation payloads
```

Everything above is mock-tested. `editMessage` needs a live MQTT session to be
confirmed end-to-end, `setBio` needs a live profile read-back, and the timeline
composer is unverified — see [docs/facebook-capabilities.md](facebook-capabilities.md).
