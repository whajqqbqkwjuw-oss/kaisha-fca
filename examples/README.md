# Kaisha FCA — Examples

**Kaisha FCA** — Created and maintained by **Aldwin Padronia**
Facebook: [https://www.facebook.com/share/1BPKkB55RK/](https://www.facebook.com/share/1BPKkB55RK/)
GitHub: [https://github.com/whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

Runnable examples for every feature of the Kaisha FCA Messenger library. Each
file is standalone, uses the local `../src` sources, and documents its own usage
at the top.

## Before running

```bash
git clone https://github.com/whajqqbqkwjuw-oss/kaisha-fca.git
cd kaisha-fca
npm ci
```

Most examples read `./session.json` (a saved AppState). Save one once:

```bash
# see examples/login.js and examples/encrypted-session.js
cp appstate.json session.json
```

Never commit `session.json`, `appstate.json`, `.kaisha/` or any `.enc` file.

## Authentication and sessions

| Example | Purpose |
| --- | --- |
| `login.js` | Email and password login |
| `encrypted-session.js` | Encrypted session storage |
| `session-backup.js` | Session backup and restore |
| `secure-credentials.js` | Secure credential storage |

## Messaging

| Example | Purpose |
| --- | --- |
| `send-message.js` | Send a message |
| `send-image.js`, `send-document.js`, `send-voice.js` | Send media and files |
| `send-attachments.js` | Send multiple attachments |
| `quote-reply.js` | Quote reply |
| `forward-message.js` | Forward a message |
| `message-reactions.js` | Reactions and reaction removal |
| `typing.js`, `typing-events.js` | Typing indicator and events |
| `mark-read.js` | Mark a conversation as read or unread |
| `download-attachment.js` | Download attachments |

## Conversations and search

`thread-list.js`, `recent-conversations.js`, `unread-conversations.js`,
`archive-conversation.js`, `mute-conversation.js`, `message-history.js`,
`message-search.js`, `search-threads.js`, `search-users.js`,
`thread-participants.js`, `shared-media.js`, `user-profile.js`,
`friend-list.js`

## Groups

`create-group.js`, `rename-group.js`, `change-nickname.js`, `group-photo.js`,
`group-emoji.js`, `group-members.js`, `admin-controls.js`, `leave-group.js`,
`group-list.js`, `group-events.js`, `poll-events.js`

## Real-time events and E2EE

| Example | Purpose |
| --- | --- |
| `listen.js` | Listen for messages |
| `named-events.js` | Typed, named event handling |
| `presence-events.js` | Presence (online/offline) events |
| `read-events.js` | Read/seen events |
| `e2ee-listener.js` | Live one-to-one E2EE listener and decryption check |
| `mqtt-unit.test.js` | MQTT frame parsing fixture (runs without an account) |

## Infrastructure

| Example | Purpose |
| --- | --- |
| `cache-manager.js` | Cache Manager |
| `retry-manager.js` | Retry Manager |
| `request-manager.js` | Request Manager |
| `health-monitor.js` | Connection health monitoring |
| `plugin-system.js` | Plugin system |
| `middleware.js` | Middleware pipeline |
| `logger-fields.js` | Structured logger fields |

## Universal media

| Example | Purpose |
| --- | --- |
| `send-media.js` | Validate and send any supported file (path, URL, Buffer) with progress |
| `media-capabilities.js` | Print every supported format, limits and converter status |

## Groups administration

| Example | Purpose |
| --- | --- |
| `group-admin.js` | Group info, rules, posts, members, permission gate and unsupported list |

## Automation system

| Example | Purpose |
| --- | --- |
| `automation.js` | Enable automations, take a group backup, run a `kaisha …` command |

Full reference: [docs/automation.md](../docs/automation.md).

## Capability reporting

| Example | Purpose |
| --- | --- |
| `unsupported-features.js` | Why Pages and Stories are unavailable, and the supported route |

## Running without an account

`cache-manager.js`, `retry-manager.js`, `logger-fields.js`, `plugin-system.js`
(logic only), `middleware.js`, `health-monitor.js` and `mqtt-unit.test.js` run
offline. Everything else needs a valid AppState and contacts Facebook.

See the project [README](../README.md) for the full API and deployment guide.
