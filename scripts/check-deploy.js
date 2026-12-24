'use strict';

/**
 * Deployment check for Kaisha FCA.
 *
 * Validates that `render.yaml` describes a service that can actually run the
 * files in this repository, then boots `server.js` on an ephemeral port and
 * asserts that the health check Render uses (`GET /health`) answers correctly.
 *
 * Usage:
 *   node scripts/check-deploy.js
 *   npm run check:deploy
 *
 * Exits non-zero when any check fails. Nothing here contacts Render or
 * Facebook; it only reads local files and talks to a local HTTP server.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const { createHealthServer, bannerLines } = require(path.join(ROOT, 'server.js'));

const PROJECT_NAME = 'Kaisha FCA';
const AUTHOR_NAME = 'Aldwin Padronia';
const AUTHOR_FACEBOOK = 'https://www.facebook.com/share/1BPKkB55RK/';
const PROJECT_GITHUB = 'https://github.com/whajqqbqkwjuw-oss/kaisha-fca';

const failures = [];
let checked = 0;

function check(label, condition, detail) {
  checked += 1;
  if (condition) {
    process.stdout.write(`  ok   ${label}\n`);
  } else {
    failures.push(detail ? `${label} — ${detail}` : label);
    process.stdout.write(`  FAIL ${label}${detail ? ` — ${detail}` : ''}\n`);
  }
}

/** Parses the subset of the Render Blueprint we author and depend on. */
function parseBlueprint(text) {
  const service = { envVars: {} };
  for (const line of text.split('\n')) {
    const field = /^ {4}([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/.exec(line);
    if (field) {
      const [, key, value] = field;
      if (value !== '') service[key] = value;
      continue;
    }
    // First key of the list item itself, e.g. "  - type: web".
    const listField = /^ {2}- ([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/.exec(line);
    if (listField) {
      const [, key, value] = listField;
      if (value !== '') service[key] = value;
      continue;
    }
    const key = /^ {6}- key:[ \t]*(\S+)$/.exec(line);
    if (key) {
      service.envVars[key[1]] = null;
      service._lastEnvKey = key[1];
      continue;
    }
    const value = /^ {8}value:[ \t]*(.+)$/.exec(line);
    if (value && service._lastEnvKey) {
      service.envVars[service._lastEnvKey] = value[1].trim();
    }
  }
  delete service._lastEnvKey;
  return service;
}

function satisfiesNodeRange(version, range) {
  const [major, minor, patch] = String(version).split('.').map(Number);
  if (![major, minor, patch].every(Number.isInteger)) return false;
  const ge = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(range.trim().split(' ')[0] || '');
  const lt = /^<\s*(\d+)\.(\d+)\.(\d+)$/.exec(range.trim().split(' ')[1] || '');
  const asTuple = (v) => v;
  const current = asTuple([major, minor, patch]);
  const compare = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
  if (ge) {
    const min = asTuple([Number(ge[1]), Number(ge[2]), Number(ge[3])]);
    if (compare(current, min) < 0) return false;
  }
  if (lt) {
    const max = asTuple([Number(lt[1]), Number(lt[2]), Number(lt[3])]);
    if (compare(current, max) >= 0) return false;
  }
  return true;
}

function requestHealth(port) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 5_000 },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ statusCode: response.statusCode, body }));
      }
    );
    request.on('timeout', () => request.destroy(new Error('health request timed out')));
    request.on('error', reject);
  });
}

async function run() {
  process.stdout.write(`\nKaisha FCA deployment check\n\n`);

  // ── render.yaml ──────────────────────────────────────────────────────────
  const blueprintPath = path.join(ROOT, 'render.yaml');
  const hasBlueprint = fs.existsSync(blueprintPath);
  check('render.yaml exists', hasBlueprint, blueprintPath);
  if (!hasBlueprint) return finish();

  const service = parseBlueprint(fs.readFileSync(blueprintPath, 'utf8'));
  check('service name is "kaisha-fca"', service.name === pkg.name,
    `render.yaml name=${service.name}, package.json name=${pkg.name}`);
  check('service type is "web"', service.type === 'web', `got ${service.type}`);
  check('runtime is "node"', service.runtime === 'node', `got ${service.runtime}`);
  check('health check path is /health', service.healthCheckPath === '/health',
    `got ${service.healthCheckPath}`);
  check('start command is "npm start"', service.startCommand === 'npm start',
    `got ${service.startCommand}`);
  check('package.json defines the start script', pkg.scripts && pkg.scripts.start === 'node server.js',
    `got ${pkg.scripts && pkg.scripts.start}`);
  check('server.js (start target) exists', fs.existsSync(path.join(ROOT, 'server.js')));
  check('build command uses the committed lockfile',
    /^npm ci\b/.test(service.buildCommand || '') && fs.existsSync(path.join(ROOT, 'package-lock.json')),
    `buildCommand=${service.buildCommand}`);
  check('lockfile package name matches package.json',
    fs.existsSync(path.join(ROOT, 'package-lock.json')) &&
      require(path.join(ROOT, 'package-lock.json')).name === pkg.name);
  check('NODE_VERSION satisfies engines.node',
    satisfiesNodeRange(service.envVars.NODE_VERSION, pkg.engines.node),
    `NODE_VERSION=${service.envVars.NODE_VERSION}, engines.node=${pkg.engines.node}`);
  check('NODE_ENV is production', service.envVars.NODE_ENV === 'production',
    `got ${service.envVars.NODE_ENV}`);

  // ── project identity ─────────────────────────────────────────────────────
  check('package.json name is "kaisha-fca"', pkg.name === 'kaisha-fca', `got ${pkg.name}`);
  check('package.json author is Aldwin Padronia',
    pkg.author && pkg.author.name === AUTHOR_NAME, JSON.stringify(pkg.author));
  check('package.json author link is the official Facebook profile',
    pkg.author && pkg.author.url === AUTHOR_FACEBOOK, pkg.author && pkg.author.url);
  check('package.json repository points at Kaisha FCA',
    pkg.repository && pkg.repository.url.includes('whajqqbqkwjuw-oss/kaisha-fca'));
  check('README names the project and author',
    fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').includes(PROJECT_NAME) &&
    fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').includes(AUTHOR_NAME));

  // ── startup banner ───────────────────────────────────────────────────────
  const banner = bannerLines().join('\n');
  check('banner shows project name and version',
    banner.includes(`${PROJECT_NAME} v${pkg.version}`));
  check('banner shows author name', banner.includes(AUTHOR_NAME));
  check('banner shows Facebook link', banner.includes(AUTHOR_FACEBOOK));
  check('banner shows GitHub link', banner.includes(PROJECT_GITHUB));

  // ── live health check ────────────────────────────────────────────────────
  const server = createHealthServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address();
    const { statusCode, body } = await requestHealth(port);
    let payload = null;
    try { payload = JSON.parse(body); } catch { /* asserted below */ }

    check('GET /health returns 200', statusCode === 200, `status ${statusCode}`);
    check('health payload status is "ok"', payload && payload.status === 'ok', body.slice(0, 120));
    check('health payload service matches package name',
      payload && payload.service === pkg.name, payload && String(payload.service));
    check('health payload project is "Kaisha FCA"',
      payload && payload.project === PROJECT_NAME, payload && String(payload.project));
    check('health payload version matches package.json',
      payload && payload.version === pkg.version, payload && String(payload.version));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  finish();
}

function finish() {
  process.stdout.write('\n');
  if (failures.length > 0) {
    process.stderr.write(`Deployment check failed (${failures.length} of ${checked}):\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Deployment check passed: ${checked} checks.\n`);
  process.stdout.write('Render will run: npm ci --no-audit --no-fund && npm start (health: /health)\n\n');
}

run().catch((error) => {
  process.stderr.write(`Deployment check crashed: ${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
