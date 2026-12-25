'use strict';

// `kaisha automation …` / `kaisha backup gc …` handler: parsing, authorisation,
// success and error output. The bot trigger stays in the bot application; this
// module only handles the text and returns a reply.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAutomationManager } = require('../src/automation/manager');
const { createBackupService } = require('../src/automation/backup');
const { createCommandHandler, parseCommand } = require('../src/automation/commands');
const { createMemoryStore } = require('../src/automation/store');
const {
  silentLogger,
  createTestClient,
  createFakeGroups,
} = require('./helpers/automation-fixtures');

const ADMIN = '100000000000001';

async function build(options = {}) {
  const store = createMemoryStore();
  const { client } = createTestClient();
  const groups = options.groups || createFakeGroups();
  client.groups = groups;
  const backup = createBackupService({ store, groups, logger: silentLogger() });
  const manager = createAutomationManager({ client, store, backup, logger: silentLogger() });
  await manager.init();
  const handle = createCommandHandler({ manager, backup, adminIDs: [ADMIN] });
  return { handle, manager, backup, groups, store };
}

const asAdmin = (text) => ({ text, senderID: ADMIN });

// ── parsing ─────────────────────────────────────────────────────────────────

test('commands are parsed into scope, action and arguments', () => {
  assert.deepEqual(parseCommand('kaisha automation list'), {
    scope: 'automation', action: 'list', args: [], raw: 'kaisha automation list',
  });
  assert.equal(parseCommand('kaisha automation on all').action, 'on');
  assert.deepEqual(parseCommand('KAISHA AUTOMATION OFF autoread').args, ['autoread']);
  assert.equal(parseCommand('kaisha backup gc on 123456789').action, 'on');
  assert.deepEqual(parseCommand('kaisha backup gc on 123456789').args, ['123456789']);
  assert.equal(parseCommand('kaisha backup gc').action, 'status');
  assert.equal(parseCommand('kaisha automation').action, 'data-love');

  assert.equal(parseCommand('hello world'), null);
  assert.equal(parseCommand('kaisha unknown'), null);
  assert.equal(parseCommand(null), null);
});

test('non-admins are refused and nothing changes', async () => {
  const { handle, manager } = await build();

  const denied = await handle({ text: 'kaisha automation on autoread', senderID: '2' });
  assert.equal(denied.ok, false);
  assert.match(denied.reply, /not authorised/i);
  assert.equal(manager.get('autoread').enabled, false);

  const unflagged = await handle({ text: 'kaisha automation on autoread' });
  assert.equal(unflagged.ok, false);

  const hostResolved = await handle({ text: 'kaisha automation on autoread', isAdmin: true });
  assert.equal(hostResolved.ok, true);
  assert.equal(manager.get('autoread').enabled, true);

  const ignored = await handle({ text: 'hello' });
  assert.equal(ignored.ok, false);
  assert.match(ignored.reply, /Not an automation command/);
});

// ── automation commands ─────────────────────────────────────────────────────

test('list shows every automation with an on/off/unavailable marker', async () => {
  const { handle, manager } = await build();
  manager.enable('autoread');

  const result = await handle(asAdmin('kaisha automation list'));
  assert.equal(result.ok, true);
  assert.match(result.reply, /✓ autoread/);
  assert.match(result.reply, /✗ autoreply/);
  assert.match(result.reply, /⊘ autopresence/);
  assert.equal(result.data.length, 44);
});

test('status reports counts that match the manager', async () => {
  const { handle, manager } = await build();
  manager.enable('autoread');

  const result = await handle(asAdmin('kaisha automation status'));
  assert.equal(result.ok, true);
  assert.match(result.reply, /1\/44 on/);
  assert.equal(result.data.enabled, 1);
});

test('on/off acknowledge the change and report failures accurately', async () => {
  const { handle, manager } = await build();

  const on = await handle(asAdmin('kaisha automation on autoread'));
  assert.equal(on.ok, true);
  assert.equal(manager.get('autoread').enabled, true);

  const off = await handle(asAdmin('kaisha automation off autoread'));
  assert.equal(off.ok, true);
  assert.equal(manager.get('autoread').enabled, false);

  const missing = await handle(asAdmin('kaisha automation on nope'));
  assert.equal(missing.ok, false);
  assert.match(missing.reply, /Unknown automation/);

  const unavailable = await handle(asAdmin('kaisha automation on autopresence'));
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.reply, /autopresence/);

  const usage = await handle(asAdmin('kaisha automation on'));
  assert.equal(usage.ok, false);
  assert.match(usage.reply, /Usage/);

  const all = await handle(asAdmin('kaisha automation on all'));
  assert.equal(all.ok, true);
  assert.equal(manager.get('autoread').enabled, true);
});

test('history lists recent executions', async () => {
  const { handle, manager } = await build();
  manager.enable('autoread');

  const empty = await handle(asAdmin('kaisha automation history autoerrornotification'));
  assert.equal(empty.ok, true);
  assert.match(empty.reply, /No execution history/);

  const result = await handle(asAdmin('kaisha automation history'));
  assert.equal(result.ok, true);
  assert.ok(result.data.some((entry) => entry.event === 'enable'));
});

// ── backup commands ─────────────────────────────────────────────────────────

test('backup gc on/off stores a schedule and toggles the automation', async () => {
  const { handle, manager, backup } = await build();

  const on = await handle(asAdmin('kaisha backup gc on 123456789'));
  assert.equal(on.ok, true);
  assert.deepEqual(on.data.groupIDs, ['123456789']);
  assert.equal(manager.get('autogroupbackup').enabled, true);
  assert.equal((await backup.getSchedule()).enabled, true);

  const off = await handle(asAdmin('kaisha backup gc off'));
  assert.equal(off.ok, true);
  assert.equal(manager.get('autogroupbackup').enabled, false);
  assert.equal((await backup.getSchedule()).enabled, false);
});

test('backup gc now takes a backup and reports the result per group', async () => {
  const { handle, groups } = await build();

  const missing = await handle(asAdmin('kaisha backup gc now'));
  assert.equal(missing.ok, false);
  assert.match(missing.reply, /No groups configured/);

  const now = await handle(asAdmin('kaisha backup gc now 123456789'));
  assert.equal(now.ok, true);
  assert.equal(now.data[0].status, 'complete');
  assert.equal(now.data[0].members, 3);
  assert.equal(groups.calls.info >= 1, true);
});

test('backup gc status/list/history/export/preview/restore produce honest output', async () => {
  const { handle, groups } = await build();

  const status = await handle(asAdmin('kaisha backup gc status'));
  assert.equal(status.ok, true);
  assert.match(status.reply, /off/);

  const emptyList = await handle(asAdmin('kaisha backup gc list'));
  assert.match(emptyList.reply, /No backups stored/);

  await handle(asAdmin('kaisha backup gc now 123456789'));

  const list = await handle(asAdmin('kaisha backup gc list'));
  assert.match(list.reply, /123456789/);

  const history = await handle(asAdmin('kaisha backup gc history 123456789'));
  assert.equal(history.ok, true);
  assert.equal(history.data.length, 1);

  const exported = await handle(asAdmin('kaisha backup gc export 123456789'));
  assert.equal(exported.ok, true);
  assert.equal(JSON.parse(exported.data).latest.groupID, '123456789');

  const backupID = history.data[0].backupID;
  const preview = await handle(asAdmin(`kaisha backup gc preview ${backupID}`));
  assert.equal(preview.ok, true);
  assert.match(preview.reply, /cannot be guaranteed/i);

  // A group id previews that group's newest backup.
  const byGroup = await handle(asAdmin('kaisha backup gc preview 123456789'));
  assert.equal(byGroup.ok, true);
  assert.equal(byGroup.data.groupID, '123456789');

  const noBackup = await handle(asAdmin('kaisha backup gc preview 999999999'));
  assert.equal(noBackup.ok, false);
  assert.match(noBackup.reply, /No backups stored/);

  const refused = await handle(asAdmin(`kaisha backup gc restore ${backupID}`));
  assert.equal(refused.ok, false);
  assert.match(refused.reply, /No changes applied/);
  assert.equal(groups.calls.invite.length, 0);

  groups.data.members = [{ userID: '11', name: 'Ada', url: null }];
  const restored = await handle(asAdmin(`kaisha backup gc restore ${backupID} invite`));
  assert.equal(restored.ok, true);
  assert.match(restored.reply, /membership restored: no/i);
  assert.deepEqual(groups.calls.invite[0].userIDs.sort(), ['22', '33']);
});

test('unknown backup subcommands and missing arguments do not throw', async () => {
  const { handle } = await build();

  const unknown = await handle(asAdmin('kaisha backup gc nope'));
  assert.equal(unknown.ok, false);
  assert.match(unknown.reply, /Unknown backup command/);

  const noHistory = await handle(asAdmin('kaisha backup gc history'));
  assert.equal(noHistory.ok, false);
  assert.match(noHistory.reply, /Usage/);

  const noPreview = await handle(asAdmin('kaisha backup gc preview'));
  assert.equal(noPreview.ok, false);
});

test('commands work without a backup service', async () => {
  const store = createMemoryStore();
  const { client } = createTestClient();
  const manager = createAutomationManager({ client, store, logger: silentLogger() });
  await manager.init();
  const handle = createCommandHandler({ manager, adminIDs: [ADMIN] });

  const result = await handle(asAdmin('kaisha backup gc status'));
  assert.equal(result.ok, false);
  assert.match(result.reply, /not available/);
});
