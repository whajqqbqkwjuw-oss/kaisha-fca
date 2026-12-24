# Contributing to Kaisha FCA

**Kaisha FCA** — Created and maintained by **Aldwin Padronia**
Facebook: [https://www.facebook.com/share/1BPKkB55RK/](https://www.facebook.com/share/1BPKkB55RK/)
GitHub: [https://github.com/whajqqbqkwjuw-oss/kaisha-fca](https://github.com/whajqqbqkwjuw-oss/kaisha-fca)

Thanks for helping improve Kaisha FCA. This guide covers the checks a change has
to pass before it can be merged.

---

## Before you start

- Read the [README](README.md), especially *Requirements* and *Deployment on Render*.
- Node.js **≥ 26.7.0 and < 27.0.0** is required (`package.json` → `engines.node`).
- Install dependencies with `npm ci` (uses the committed `package-lock.json`).

```bash
git clone https://github.com/whajqqbqkwjuw-oss/kaisha-fca.git
cd kaisha-fca
npm ci
```

---

## Checks to run

```bash
npm run verify        # package entry point loads and exports the public API
npm run lint          # node --check over src/, scripts/ and examples/
npm test              # complete offline suite (unit + integration self-skip)
npm run check:deploy  # render.yaml + health-check validation
```

All four must pass. `npm test` runs every `test/*.test.js` file discovered on
disk, so a new test file is picked up automatically.

Never report a suite as passing unless you ran it: paste the actual summary
(`# pass` / `# fail`) in the pull request.

---

## Pull requests

1. Fork the repository and create a topic branch.
2. Keep changes focused; one concern per pull request.
3. Add or update tests for behaviour you change.
4. Keep the existing code style: CommonJS, `'use strict'`, 2-space indent,
   JSDoc on public functions, no new runtime dependencies without discussion.
5. Update `CHANGELOG.md` under `[Unreleased]`.
6. Describe what you changed, why, and the commands you ran.

---

## Branding and attribution

- The project is **Kaisha FCA**, created and maintained by **Aldwin Padronia**.
  Do not rename the project, the author, or the official links.
- Do not remove or rewrite third-party copyright notices. Files under
  `src/e2ee/` are adapted from `fbapi-unofficial` (MIT); see [`NOTICE`](NOTICE).
- Public API identifiers (`KaishaError`, `KaishaClient`, `KaishaEventEmitter`,
  `KAISHA_*` environment variables, `.kaisha/` paths) are stable and should not
  be renamed for cosmetic reasons — that breaks consumers.

---

## Reporting problems

- Bugs and feature requests: open an issue at
  <https://github.com/whajqqbqkwjuw-oss/kaisha-fca/issues>.
- Security vulnerabilities: follow [SECURITY.md](SECURITY.md) — do not open a
  public issue.

Please do not include AppState, cookies, session files, passwords or private
keys in any issue, pull request, log or screenshot.
