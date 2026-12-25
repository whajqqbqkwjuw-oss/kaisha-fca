'use strict';

// Health-check server: the endpoint Render probes must stay working, and the
// startup banner must keep announcing Kaisha FCA and its author.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const {
  createHealthServer,
  resolvePort,
  bannerLines,
  printBanner,
} = require('../server');
const pkg = require('../package.json');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function request(port, { method = 'GET', path = '/' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /health reports Kaisha FCA with the package version', async () => {
  const server = createHealthServer();
  const port = await listen(server);
  try {
    const { statusCode, headers, body } = await request(port, { path: '/health' });
    assert.equal(statusCode, 200);
    assert.match(headers['content-type'], /application\/json/);

    const payload = JSON.parse(body);
    assert.equal(payload.status, 'ok');
    assert.equal(payload.service, 'kaisha-fca');
    assert.equal(payload.project, 'Kaisha FCA');
    assert.equal(payload.version, pkg.version);
    assert.equal(typeof payload.uptimeSeconds, 'number');
    assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the root path answers the same health payload', async () => {
  const server = createHealthServer();
  const port = await listen(server);
  try {
    const { statusCode, body } = await request(port, { path: '/' });
    assert.equal(statusCode, 200);
    assert.equal(JSON.parse(body).status, 'ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HEAD /health returns headers without a body', async () => {
  const server = createHealthServer();
  const port = await listen(server);
  try {
    const { statusCode, headers, body } = await request(port, { method: 'HEAD', path: '/health' });
    assert.equal(statusCode, 200);
    assert.equal(Number(headers['content-length']) > 0, true);
    assert.equal(body, '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('unsupported methods and unknown paths are rejected', async () => {
  const server = createHealthServer();
  const port = await listen(server);
  try {
    const post = await request(port, { method: 'POST', path: '/health' });
    assert.equal(post.statusCode, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
    assert.equal(JSON.parse(post.body).status, 'error');

    const missing = await request(port, { path: '/nope' });
    assert.equal(missing.statusCode, 404);
    assert.equal(JSON.parse(missing.body).error, 'Not found');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PORT parsing accepts valid ports and rejects invalid ones', () => {
  assert.equal(resolvePort(undefined), 3000);
  assert.equal(resolvePort(''), 3000);
  assert.equal(resolvePort('10000'), 10000);
  assert.throws(() => resolvePort('0'), TypeError);
  assert.throws(() => resolvePort('65536'), TypeError);
  assert.throws(() => resolvePort('abc'), TypeError);
});

test('the startup banner names Kaisha FCA, the author and the official links', () => {
  const banner = bannerLines().join('\n');
  assert.match(banner, /Kaisha FCA v\d+\.\d+\.\d+/);
  assert.match(banner, /Created and maintained by Aldwin Padronia/);
  assert.match(banner, /https:\/\/www\.facebook\.com\/share\/1BPKkB55RK\//);
  assert.match(banner, /https:\/\/github\.com\/whajqqbqkwjuw-oss\/kaisha-fca/);
  assert.doesNotMatch(banner, /ST[-\s_]?FCA/i);
});

test('printBanner writes the banner to the supplied stream', () => {
  const chunks = [];
  printBanner({ write: (chunk) => chunks.push(chunk) });
  const output = chunks.join('');
  assert.match(output, /Kaisha FCA/);
  assert.match(output, /Aldwin Padronia/);
});
