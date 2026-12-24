# Kaisha FCA — Branding and Identity Audit

Audit date: 2026-12-24
Repository: <https://github.com/whajqqbqkwjuw-oss/kaisha-fca>
Scope: every tracked file in the repository plus the new deployment and
documentation files added by this change.

---

## 1. Official identity

| Field | Value |
| --- | --- |
| Project name | **Kaisha FCA** |
| Author | **Aldwin Padronia** |
| Facebook profile | <https://www.facebook.com/share/1BPKkB55RK/> |
| GitHub repository | <https://github.com/whajqqbqkwjuw-oss/kaisha-fca> |
| Licence | MIT (Kaisha FCA code) + upstream MIT for `src/e2ee/` |

Where the identity appears:

| Location | What it shows |
| --- | --- |
| `package.json` | `name: kaisha-fca`, `author` (name + Facebook URL), `homepage`, `repository`, `bugs` |
| `package-lock.json` | root package name `kaisha-fca`, version `1.2.0`, engines |
| `README.md` | title, intro line, *Author* block, *Credits*, *Deployment on Render* |
| `server.js` | startup banner (project, version, author, Facebook, GitHub) and `/health` payload `project` field |
| `src/index.js`, `src/logger.js` | logger namespace `Kaisha FCA`, init/ready/disconnect messages |
| `render.yaml` | service `kaisha-fca`, build/start commands, health check, Node runtime |
| `NOTICE` | project identity + third-party attribution |
| `CONTRIBUTING.md`, `SECURITY.md`, `examples/README.md`, `.env.example` | identity header in each file |
| `CHANGELOG.md` | rebrand entry describing every change |

---

## 2. ST-FCA audit result

Searched case-insensitively for `ST-FCA`, `ST FCA`, `st-fca`, `st_fca`, `stfca`,
`st fca` across every tracked file (excluding `.git/` and `node_modules/`):

```bash
grep -rniE "st[-_ ]?fca|stfca" . --exclude-dir=.git --exclude-dir=node_modules
```

**Result: 0 matches in project files.** No ST-FCA branding, description, URL,
banner, log line, config value or comment exists in any source, documentation,
example, test or configuration file, so there was nothing to rename and nothing
remains that would need a justification to keep.

The same search was also applied to the historical `CHANGELOG.md` and to
`src/e2ee/` (third-party derived code): 0 matches in both.

The only occurrences of the pattern in the whole repository are the 8 lines of
*this* document (see section 3), which name the search patterns above. They are
part of the audit record, not project branding, and no code or configuration
reads them.

The project's previous short name was **Kaisha** (no "ST-FCA" form ever appears
in this repository). The work therefore consisted of promoting that short name
to the official **Kaisha FCA** identity, adding author metadata, and adding the
missing deployment and attribution files.

### Related legacy names

| Pattern | Matches before | Matches after | Action |
| --- | --- | --- | --- |
| `KaishaBotV3` | 1 (README) | 0 | Replaced with "Kaisha FCA baseline" |
| `# Kaisha` (README title) | 1 | 0 | Now `# Kaisha FCA` |
| `facebook.com/Katagaki.n` | 1 (README author block) | 0 | Replaced with the official Facebook link |
| `instagram.com/kaiz3n_nnn` | 1 (README author block) | 0 | Removed — not part of the declared official identity, and no extra contact details are published |
| `package.json name: kaisha` | 1 | 0 | Now `kaisha-fca` |
| `require('kaisha/...')` docs | 12 | 0 | Now `kaisha-fca/...` |

---

## 3. Remaining `Kaisha` / `kaisha` references and why they stay

Every remaining occurrence was inspected individually. None of them is an
ST-FCA reference.

| Remaining reference | Where | Why it stays |
| --- | --- | --- |
| `KaishaError`, `KaishaEventEmitter`, `KaishaClient`, `KaishaConfig`, `KaishaPlugin`, `KaishaCredentials`, `KaishaEvent`, `KaishaEventPayloadMap` | `src/`, `types/`, `test/`, examples, README API reference | Public JavaScript/TypeScript API identifiers. Renaming them is a breaking API change unrelated to branding; consumer code and tests import them by name. |
| `KAISHA_APPSTATE_JSON`, `KAISHA_E2EE_DEVICE_PATH`, `KAISHA_E2EE_LOG_LEVEL`, `KAISHA_APPSTATE_FILE` | `src/config.js`, `src/e2ee/log.js`, `test/integration.test.js`, examples, docs | Environment variable names are part of the deployed contract (Render dashboard values, CI secrets, user `.env` files). Kept stable and documented in `.env.example` and the README table. |
| `.kaisha/e2ee_device.json`, `.kaisha/` | `src/config.js`, examples, `.gitignore`, docs | On-disk path of the E2EE device store. Changing it would orphan existing identities. |
| `kaisha-fca`, `kaisha-fca/cache`, `kaisha-fca/retry`, `kaisha-fca/request`, `kaisha-fca/secure`, `kaisha-fca/health`, `kaisha-fca/logger`, `kaisha-fca/session` | `package.json`, `jsconfig.json`, README | The current package name and its sub-path exports. |
| `kaisha/cache`, `kaisha/retry`, `kaisha/request`, `kaisha/...` | `CHANGELOG.md` (historical 1.0–1.1 entries) | Historical records of what shipped in those releases. They stay accurate as history; the new `[Unreleased]` entry states the rename and the mapping to `kaisha-fca/...`. |
| `KaishaFormBoundary` | `src/upload.js` multipart boundary prefix | Wire-format identifier sent in multipart bodies. Purely technical, not user-facing branding; changing it has no benefit and adds upload risk. |
| `'Kaisha E2EE signature test'` | `test/e2ee.test.js` fixture text | Arbitrary test fixture bytes used to verify signature handling. Not branding. |
| "The previous short form was \"Kaisha\"" | `CHANGELOG.md` | Explicit record of the rename so history is unambiguous. |
| `Kaisha version` | `CHANGELOG.md` historical entry | Historical record of an older release note. |
| `fbapi-unofficial` / `src/e2ee/` notices | `NOTICE`, `src/e2ee/NOTICE.md`, `src/e2ee/LICENSE-MIT`, README | Legally required upstream attribution — must not be removed or rebranded. |

| `ST-FCA`, `ST FCA`, `st-fca`, `st_fca`, `stfca`, `st fca` | `docs/branding-audit.md` (section 2, methodology and result) | The audit document names the patterns it searched for, so its own text necessarily contains them. They are documentation only: no source file, configuration, banner, message, package metadata or deployment file contains them. This is the complete list — 8 occurrences, all in this report. |

---

## 4. Files changed

### Modified (72)

`.github/workflows/test.yml`, `CHANGELOG.md`, `LICENSE`, `README.md`, `jsconfig.json`,
`package.json`, `server.js`, `types/index.d.ts`, `src/cache.js`, `src/config.js`,
`src/errors.js`, `src/events.js`, `src/index.js`, `src/logger.js`, `src/mqtt.js`,
`src/plugins.js`, `src/request.js`, `src/retry.js`, `src/secure.js`, `src/utils.js`,
`src/e2ee/log.js`, `src/e2ee/NOTICE.md`,
`examples/cache-manager.js`, `examples/create-group.js`, `examples/e2ee-listener.js`,
`examples/listen.js`, `examples/plugin-system.js`, `examples/request-manager.js`,
`examples/send-message.js`, `examples/session-backup.js`, and 42 further
`examples/*.js` files where the local client variable `kaisha` was renamed to
`kaishaFca` for consistency.

### Added (10)

| File | Purpose |
| --- | --- |
| `render.yaml` | Render Blueprint: `kaisha-fca` web service, `npm ci` build, `npm start` start, `/health` health check, `NODE_VERSION=26.15.1`, `NODE_ENV=production`, documented optional persistent disk |
| `package-lock.json` | Lockfile v3 for reproducible `npm ci` (used by Render and CI) |
| `NOTICE` | Third-party attribution and project identity |
| `.env.example` | Documented environment variables, no secrets |
| `CONTRIBUTING.md` | Contribution guide (referenced by README, previously missing) |
| `SECURITY.md` | Security policy and disclosure route (referenced by README, previously missing) |
| `examples/README.md` | Index of all examples, branded Kaisha FCA |
| `docs/branding-audit.md` | This report |
| `scripts/check-deploy.js` | `npm run check:deploy` — validates `render.yaml` and boots `/health` |
| `test/server.test.js` | Tests for the health endpoint, `PORT` parsing and startup banner |

### Removed

No files were deleted. No third-party notices, licence files or attribution text
were removed.

---

## 5. Render deployment identity

| Blueprint field | Value |
| --- | --- |
| `name` | `kaisha-fca` |
| `type` / `runtime` | `web` / `node` |
| `buildCommand` | `npm ci --no-audit --no-fund` |
| `startCommand` | `npm start` → `node server.js` (file exists at repository root) |
| `healthCheckPath` | `/health` |
| `branch` | `main` |
| `NODE_VERSION` | `26.15.1` (inside `engines.node` `>=26.7.0 <27.0.0`) |
| `NODE_ENV` | `production` |
| Optional | `disk` + `KAISHA_E2EE_DEVICE_PATH` for a persistent E2EE identity (commented, paid plans only) |

The start command runs the actual project entry point; the build command uses the
committed lockfile that ships in the repository. No path points to a directory or
command that does not exist — `npm run check:deploy` asserts this.

---

## 6. Third-party attribution preserved

| Component | Source | Licence file |
| --- | --- | --- |
| `src/e2ee/` (Messenger E2EE implementation) | `fbapi-unofficial`, commit `a95fe05b201a4f33cc7a7a35efb34381fb76b947` | `src/e2ee/LICENSE-MIT` (MIT, "Copyright (c) 2015 Avery, Benjamin, David, Maude"), described in `src/e2ee/NOTICE.md` |
| `axios` | <https://github.com/axios/axios> | MIT, listed in `package-lock.json`, attributed in `NOTICE` |
| `ws` | <https://github.com/websockets/ws> | MIT, listed in `package-lock.json`, attributed in `NOTICE` |

`src/e2ee/LICENSE-MIT` is untouched; `src/e2ee/NOTICE.md` keeps the upstream
project, commit hash and MIT licence reference and only clarifies that the
adapted transports are part of Kaisha FCA.

---

## 7. Verification evidence

Run on Node.js `v22.22.3`, npm `10.9.8` in the development sandbox. CI pins Node
`26.7.0` / `26.x`; the local run is reported as-is.

| Command | Result |
| --- | --- |
| `npm ci --no-audit --no-fund` | Installed 27 packages from the committed lockfile |
| `npm run verify` | `Exports OK: …` (24 public exports) |
| `npm run lint` | `Checked 89 JavaScript source file(s).` — all OK |
| `npm test` | `# tests 144`, `# pass 143`, `# fail 0`, `# skipped 1` (the skipped test is the live integration test, which self-skips without `KAISHA_APPSTATE_JSON`) |
| `npm run check:deploy` | `Deployment check passed: 26 checks.` |
| `npm pack --dry-run` | Tarball `kaisha-fca-1.2.0.tgz`, 41 files, includes `NOTICE`, `LICENSE`, `README.md` |
| `PORT=3467 node server.js` + `curl /health` | `{"status":"ok","service":"kaisha-fca","project":"Kaisha FCA","version":"1.2.0",…}`; `HEAD` → 200; unknown path → 404; `SIGTERM` → graceful shutdown log |

`npm ci` prints an `EBADENGINE` warning locally because the sandbox runs Node 22
while `engines.node` is `>=26.7.0 <27.0.0`. That is a warning, not a failure, and
CI runs on the supported 26.x range.

---

## 8. Not verified (stated honestly)

- **No live Render deployment was performed.** The Blueprint, build and start
  commands are validated locally by `npm run check:deploy`; an actual Render
  deploy requires the repository owner's Render account.
- **No live Messenger connection or E2EE decryption was tested.** Those require a
  real Facebook account and are explicitly out of scope for the offline suite.
- Node `26.x` was not installed in this sandbox, so the suite was executed on
  Node 22 rather than the declared engine range.
