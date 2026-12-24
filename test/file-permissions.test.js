'use strict';

// Credential-bearing files must be owner-only. The session file holds live
// authentication cookies in plain text, and the encrypted stores hold session
// backups and vault entries; none of them may be world-readable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSession } = require('../src/session');
const {
  createSecureStorage,
  createCredentialVault,
  backupSession,
} = require('../src/secure');

const POSIX = process.platform !== 'win32';

function mode(filePath) {
  return fs.statSync(filePath).mode & 0o777;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-perms-'));
}

function makeSession() {
  // A test-only cookie value: no real account material is involved.
  return createSession({
    cookies: { c_user: '100000000000001', xs: 'test-session-value' },
    cookieDetails: [],
    userID: '100000000000001',
    clientID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    dtsg: 'test-dtsg',
  });
}

test('the session file is written owner-only and stays loadable', { skip: POSIX ? false : 'POSIX permissions only' }, () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'nested', 'session.json');
    const session = makeSession();
    session.save(file);

    assert.equal(mode(file), 0o600, 'session cookies must not be readable by other users');

    const reloaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(reloaded.cookies.xs, 'test-session-value');
    assert.equal(reloaded.userID, '100000000000001');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saving over a world-readable session file tightens its permissions', { skip: POSIX ? false : 'POSIX permissions only' }, () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'session.json');
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    assert.equal(mode(file), 0o644);

    makeSession().save(file);
    assert.equal(mode(file), 0o600, 'an existing loose file is fixed on the next save');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('encrypted storage, credential vault and session backup are owner-only', { skip: POSIX ? false : 'POSIX permissions only' }, () => {
  const dir = tempDir();
  try {
    const storePath = path.join(dir, 'store.enc');
    const storage = createSecureStorage(storePath, 'correct horse battery staple');
    storage.save({ cookie: 'test-session-value' });
    assert.equal(mode(storePath), 0o600);
    assert.deepEqual(storage.load(), { cookie: 'test-session-value' });

    const vaultPath = path.join(dir, 'vault.enc');
    const vault = createCredentialVault(vaultPath, 'correct horse battery staple');
    vault.set('token', 'test-token');
    vault.save();
    assert.equal(mode(vaultPath), 0o600);

    const backupPath = path.join(dir, 'session.backup.enc');
    backupSession(makeSession(), backupPath, 'correct horse battery staple');
    assert.equal(mode(backupPath), 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no temporary files are left behind by an atomic save', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'store.enc');
    createSecureStorage(file, 'passphrase').save({ ok: true });
    makeSession().save(path.join(dir, 'session.json'));

    const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp.'));
    assert.deepEqual(leftovers, [], 'a completed save removes its temporary file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
