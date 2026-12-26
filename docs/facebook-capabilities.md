# Facebook capabilities: what Kaisha can and cannot do

Kaisha FCA drives the **facebook.com web surface** — the same undocumented
endpoints the browser uses (Messenger form posts, the MQTT sync protocol, the
persisted "Relay" GraphQL endpoint). It does not use the official Facebook Graph
API, and it never invents endpoint identifiers.

This page is the authoritative list of what is implemented, what is
unverified, and what is deliberately unsupported. It is generated from the code:
`client.media.capabilities()`, `client.groups.UNSUPPORTED`,
`client.pages.availability()` and `client.stories.availability()`.

## Legend

| Term | Meaning |
|---|---|
| **Implemented** | Real request construction, response parsing, validation, error handling, and tests |
| **Unverified** | Implemented and tested against mocks, but not exercised against a live account (no credentials in this project's CI) |
| **Unsupported** | No reachable web endpoint; a typed `NotSupportedError` explains why |

## Messenger

| Feature | Status | Notes |
|---|---|---|
| Text messages, replies, quote replies | Implemented | `sendMessage`, `replyMessage`, `quoteReply` |
| Images, videos, audio, documents | Implemented | `sendImage`, `sendDocument`, `sendVoiceMessage`, `sendMedia` (universal pipeline) |
| GIFs | Implemented | A GIF is an image: `sendMedia(threadID, 'x.gif')` sends it inline |
| Stickers | Implemented | `sendSticker(threadID, stickerID)` — stickers are sent by ID, not uploaded |
| Files (arbitrary documents) | Implemented | `sendDocument`, `sendMedia` |
| Reactions / remove reaction | Implemented | `reactToMessage`, `removeReaction` |
| Editing a sent message | Implemented | `editMessage(text, messageID)` — LightSpeed queue `edit_message`, label `742`; needs `listen()`; E2EE threads are refused with a clear error |
| Profile bio | Unverified | `setBio(bio)` — `ProfileCometSetBioMutation` (`2725043627607610`), 101-char cap, read-back reported as `verified: true/false` |
| Read receipts, typing indicators | Implemented | `markAsRead`, `markAsUnread`, `startTyping`, `stopTyping` |
| Thread info, history, participants | Implemented | `fetchThreadInfo`, `fetchMessageHistory`, `fetchThreadParticipants` |
| Group conversation management | Implemented | Add/remove members, rename, emoji, photo, nickname, admins, leave |
| Incoming presence events | Implemented | `/orca_presence` parsing in `src/listener.js` |
| **Reporting your own "active" status** | **Unsupported** | Requires Facebook's gateway websocket (separate from the MQTT sync channel); not implemented, so `active now` is not published |
| E2EE text messages | Unverified | Implemented (`src/e2ee/`), needs a real device handshake to confirm |

## Media

43 formats are recognised from their bytes. See [docs/media.md](media.md) for the
table and the inline-vs-unverified split. Key points:

- Every format in the table can be **validated and uploaded**; only JPEG, PNG,
  GIF, WebP (images), MP4, MOV, M4V (video) and MP3, M4A, AAC, WAV, OGG, OPUS
  (audio) are known to render inline in Messenger.
- Documents (PDF, Office, archives, CSV/JSON/TXT) are delivered as file
  attachments.
- HEIC/HEIF/AVIF/TIFF/BMP/ICO and MKV/AVI/WMV/TS/MPEG are accepted and uploaded
  but their in-thread rendering is **unverified**.
- Formats outside the registry are rejected with `UnsupportedFormatError`.
- Conversion is opt-in and requires ffmpeg or ImageMagick.

## Groups

Implemented: info, permissions, rules, members, feed, publishing, editing,
deleting, pinning, comments (including replies), reactions, join-request
approval, member removal/blocking, invites, name/description updates.

Posting and reacting by post ID also work outside a group:

| Feature | Status | Notes |
|---|---|---|
| Group post | Implemented | `groups.createPost(groupID, message)` |
| **Timeline post** | **Unverified** | `api.createPost({ body })` → `groups.createTimelinePost()`, `ComposerStoryCreateMutation` (`25879074401770690`); the composer payload is derived from the group one and throws instead of claiming success when Facebook returns no story URL |
| Post reaction (any post ID) | Unverified | `api.setPostReaction(postID, 'LOVE')` → `groups.react()`; reaction IDs come from `groups.REACTIONS` |
| Photo/video attachment on a post | **Unsupported** | The composer photo-upload flow is not verified here, so `createPost` rejects attachments instead of dropping them |

Unsupported and why — see [docs/groups.md](groups.md#not-supported-and-why):
moderator and admin assignment, ban list, unban, comment locking, reported-post
moderation, pending-post approval, membership questions, and settings beyond
name/description/discoverability.

Notably, `permissions().isModerator` is always `null`: Facebook's web payload
exposes an admin flag but no moderator flag, and Kaisha does not fabricate one.

## Pages

**Unsupported.** Page management needs a page-scoped access token and persisted
queries whose `doc_id` values are not in this project's verified set. Publishing
"as a page" additionally requires an actor switch that cannot be performed with
the endpoints used here.

The supported route for pages is the official **Graph API** with a Page access
token:

| Kaisha request | Graph API equivalent |
|---|---|
| `publishPagePost` | `POST /{page-id}/feed` |
| `uploadPageMedia` | `POST /{page-id}/photos`, `POST /{page-id}/videos` |
| `getPagePosts` | `GET /{page-id}/posts` |
| `getPageInfo` / `updatePageInfo` | `GET` / `POST /{page-id}` |
| `getPageInsights` | `GET /{page-id}/insights` |
| `moderatePageComments` | `POST /{comment-id}` (hide/delete), `GET /{page-id}/comments` |
| `getPageNotifications` | Graph API notifications edges (per-permission) |
| `getManagedPages` | `GET /me/accounts` |

`client.pages.unsupported(operation)` throws with this reasoning attached.

## Stories

**Unsupported.** Story publishing and viewing use a composer/viewer query set
whose `doc_id` values are not verified here, and a fabricated ID is worse than a
clear error: it can fail opaquely or collide with a different query.

The media side of stories is fully supported — validate and upload the photo or
video with `client.media` / `client.api.uploadMedia()` — but publishing it **as a
story** requires the story composer, which is out of reach.

## Automation

The automation system (`src/automation/`) is built from the events and API calls
listed above, so its availability follows theirs. Three automations are declared
unavailable rather than approximated:

| Automation | Status | Why |
|---|---|---|
| `autopresence` (publish own "active now") | **Unsupported** | Needs Facebook's gateway websocket; the MQTT sync channel does not carry it. Incoming presence is implemented and used by `autopresencemonitoring`. |
| `autodeliverymonitoring` | **Unsupported** | The sync stream exposes read receipts (`message:seen`) but no per-message delivery receipts. `autoreadmonitoring` covers what exists. |
| `automoderatorchangenotification` | **Unsupported** | The web payload exposes no moderator flag and no moderator-change event; only admin promotions/demotions are visible (`autoadminchangenotification`). |

Group backup reflects the same limits: member lists are one page of Facebook's
member search (≤ 100 per request), admins and moderators are stored as `null`
because no role flag exists for other people, and `restore()` only attempts
invites plus name/description changes. Re-adding removed members is not
guaranteed and is never claimed.

Account automations only observe and report; none of them bypasses checkpoints,
two-factor challenges or any other authentication protection.

## Bot framework compatibility

`client.api` also answers to the calling conventions used by GoatBot v2 /
ws3-fca style bot code (`sendMessage(payload, threadID, cb, replyTo)`,
`getThreadInfo`, `getUserInfo`, `setMessageReaction`, `changeNickname`,
`addUserToGroup`, …). The wrappers only reshape arguments and results of the
native methods, add optional callback support, and forward every error to both
the promise and the callback. See
[docs/bot-compatibility.md](bot-compatibility.md) for the full mapping and the
KaishaBotV3 command audit.

## Why not the Graph API for everything?

The Graph API requires app review, permissions that need a business
verification, and a Page/user access token — a completely different auth model
from the cookie session this library restores. Kaisha is a Messenger library at
its core; this page documents where that model ends so you can plan around it.

## Reporting a gap

If Facebook changes a payload or you have a verified endpoint for something
listed as unsupported, please open an issue with the request you observed
(friendly name, `doc_id`, variable shape). Verified data is the only way an
operation moves from "unsupported" to "implemented".
