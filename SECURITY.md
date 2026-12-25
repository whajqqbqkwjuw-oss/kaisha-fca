# Security Policy — Kaisha FCA

**Kaisha FCA** — Created and maintained by **Aldwin Padronia**
Facebook: [https://www.facebook.com/share/1BPKkB55RK/](https://www.facebook.com/share/1BPKkB55RK/)
GitHub: [https://github.com/whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

---

## Supported versions

| Version | Supported |
| --- | --- |
| 1.2.x | Yes |
| < 1.2 | No — upgrade first |

Supported runtimes: Node.js `>=26.7.0 <27.0.0`.

---

## Reporting a vulnerability

Do **not** open a public issue for a security problem.

1. Open a private report through GitHub's **Report a vulnerability** form:
   <https://github.com/whajqqbqkwjuw-oss/kaisha-fca/security/advisories/new>
2. Include: affected version, runtime version, a minimal reproduction, the
   impact you observed, and whether the issue also affects upstream
   `fbapi-unofficial` (the source of `src/e2ee/`).
3. Expect an acknowledgement, then a fix and a coordinated disclosure.

Never send AppState, cookies, session files, passwords, private keys or
device-store contents. Reproduce with redacted fixtures.

---

## Scope and known limitations

- **Credentials are high-value.** `session.json` and any `session.save()` target
  hold live cookies in plain text. The project writes session, secure-store,
  backup and E2EE device files with owner-only (`0600`) permissions, but the
  filesystem you deploy on is still your responsibility.
- **Group E2EE is not implemented.** Encrypted group messages that need
  sender-key distribution are acknowledged but not decrypted. Do not treat
  Kaisha FCA as a complete E2EE client for group chats.
- **Signed-prekey rotation and replenishment** are verified by offline tests
  only; live acceptance requires a real Messenger account.
- **Unofficial API.** Kaisha FCA uses undocumented Facebook endpoints. Upstream
  changes can break it, and using it may conflict with Facebook's terms.
- **Deployment secrets.** Keep `KAISHA_APPSTATE_JSON` and any AppState material
  in the Render dashboard or a local `.env`; `.env` is git-ignored.

---

## Third-party security notices

`src/e2ee/` is adapted from
[`fbapi-unofficial`](https://github.com/bhhoang/fbapi-unofficial) (MIT). Report
upstream issues there as well when the root cause is in the shared
implementation. See [`NOTICE`](NOTICE) for the full attribution list.
