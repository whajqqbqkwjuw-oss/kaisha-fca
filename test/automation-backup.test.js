'use strict';

// Group backup: records, snapshots, membership history, dedupe, export,
// preview/restore honesty and garbage collection.
//
// `groups` is a stub with mutable state; no Facebook request is made. The tests
// assert the documented limits too: roles are never fabricated, partial member
// pages are marked partial, and restore never claims to restore membership.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createBackupService, LIMITATIONS } = require('../src/automation/backup');
const { createMemoryStore } = require('../src/automation/store');
const { PermissionError, ValidationError, NotFoundError } = require('../src/errors');
const { silentLogger, createFakeGroups } = require('./helpers/automation-fixtures');

function build(overrides = {}) {
  const store = overrides.store || createMemoryStore();
  const groups = overrides.groups || createFakeGroups();
  const events = [];
  const backup = createBackupService({
    store,
    groups: overrides.withGroups === false ? null : groups,
    logger: silentLogger(),
    emit: (name, payload) => events.push({ name, payload }),
    maxMembers: overrides.maxMembers,
    retention: overrides.retention,
  });
  return { backup, store, groups, events };
}

test('a backup stores the exposed group information and member snapshot', async () => {
  const { backup, events } = build();

  const record = await backup.createGroupBackup('123456789');

  assert.equal(record.groupID, '123456789');
  assert.equal(record.groupName, 'Test Group');
  assert.equal(record.status, 'complete');
  assert.equal(record.memberCount, 3);
  assert.deepEqual(record.members.map((member) => member.userID), ['11', '22', '33']);
  assert.equal(record.members[0].name, 'Ada');
  assert.equal(record.info.privacy, 'Private group');
  assert.equal(record.info.memberCount, 3);
  assert.equal(record.info.memberCountSource, 'graphql');
  assert.equal(record.reason, 'manual');

  // Roles are not exposed by the web surface: null, never guessed.
  assert.equal(record.admins, null);
  assert.equal(record.moderators, null);
  assert.equal(record.roleSource, 'unavailable');

  assert.deepEqual(record.limitations, [...LIMITATIONS]);
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'automation:backup');
  assert.equal(events[0].payload.status, 'complete');
});

test('an identical snapshot is not stored twice', async () => {
  const { backup } = build();

  const first = await backup.createGroupBackup('123456789');
  const second = await backup.createGroupBackup('123456789');

  assert.equal(second.deduplicated, true);
  assert.equal(second.backupID, first.backupID);
  assert.equal((await backup.getHistory('123456789')).length, 1);
});

test('added and removed members are recorded incrementally', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });

  await backup.createGroupBackup('123456789');
  groups.data.members = [
    { userID: '11', name: 'Ada', url: null },
    { userID: '44', name: 'Linus', url: null },
  ];

  const second = await backup.createGroupBackup('123456789');

  assert.deepEqual(second.changes.added, ['44']);
  assert.deepEqual(second.changes.removed.sort(), ['22', '33']);
  assert.equal(second.previousBackupID != null, true);

  const history = await backup.getHistory('123456789');
  assert.equal(history.length, 2);
  assert.deepEqual(history[0].changes.added, ['44']);
});

test('group information changes are detected', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });

  await backup.createGroupBackup('123456789');
  groups.data.info.name = 'Renamed Group';
  groups.data.info.memberCount = 9;

  const second = await backup.createGroupBackup('123456789');
  assert.deepEqual(second.changes.infoChanged.sort(), ['memberCount', 'name']);
  assert.equal(second.groupName, 'Renamed Group');
});

test('a full member page is reported as partial, not complete', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups, maxMembers: 2 });

  const record = await backup.createGroupBackup('123456789');
  assert.equal(record.memberCount, 2);
  assert.equal(record.membersComplete, false);
  assert.equal(record.status, 'partial');
});

test('a failing member fetch still stores the group information', async () => {
  const groups = createFakeGroups();
  groups.members = async () => { throw new Error('member search unavailable'); };
  const { backup } = build({ groups });

  const record = await backup.createGroupBackup('123456789');
  assert.equal(record.status, 'partial');
  assert.equal(record.memberCount, 0);
  assert.match(record.membersError, /member search unavailable/);
  assert.equal(record.info.name, 'Test Group');
});

test('backup validates its input and requires the groups capability', async () => {
  const { backup } = build({ withGroups: false });

  await assert.rejects(() => backup.createGroupBackup(''), ValidationError);
  await assert.rejects(() => backup.createGroupBackup('123456789'), PermissionError);

  const withGroups = build();
  await assert.rejects(() => withGroups.backup.getHistory(null), ValidationError);
  await assert.rejects(() => withGroups.backup.previewRestore('missing'), NotFoundError);
  await assert.rejects(() => withGroups.backup.setSchedule({ intervalMs: 10 }), ValidationError);
  await assert.rejects(() => withGroups.backup.setSchedule({ groupIDs: 'nope' }), ValidationError);
});

test('latest backup, history and group listing are queryable', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });

  assert.equal(await backup.getGroupBackup('123456789'), null);

  await backup.createGroupBackup('123456789');
  groups.data.members = groups.data.members.slice(0, 2);
  const second = await backup.createGroupBackup('123456789');

  const latest = await backup.getGroupBackup('123456789');
  assert.equal(latest.backupID, second.backupID);

  const history = await backup.getHistory('123456789', { limit: 1 });
  assert.equal(history.length, 1);

  const list = await backup.listGroups();
  assert.equal(list.length, 1);
  assert.equal(list[0].groupID, '123456789');
  assert.equal(list[0].backupCount, 2);
});

test('export produces JSON and CSV from stored data', async () => {
  const { backup } = build();
  const record = await backup.createGroupBackup('123456789');

  const json = JSON.parse(await backup.exportBackup('123456789'));
  // `export` is the documented alias and must return the same payload.
  assert.equal(await backup.export('123456789'), JSON.stringify(json, null, 2));
  assert.equal(json.latest.backupID, record.backupID);
  assert.equal(json.history.length, 1);

  const csv = await backup.exportBackup('123456789', { format: 'csv' });
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'userID,name,url');
  assert.equal(lines.length, 4);

  const byID = JSON.parse(await backup.exportBackup(record.backupID, { byID: true }));
  assert.equal(byID.backupID, record.backupID);

  await assert.rejects(() => backup.exportBackup('999', { byID: true }), NotFoundError);
});

test('preview describes what could be restored without changing anything', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });
  const record = await backup.createGroupBackup('123456789');

  groups.data.members = [{ userID: '11', name: 'Ada', url: null }];
  groups.data.info.description = 'Changed description';

  const plan = await backup.previewRestore(record.backupID);

  assert.equal(plan.applied, false);
  assert.deepEqual(plan.missingMembers.sort(), ['22', '33']);
  assert.deepEqual(plan.newMembers, []);
  assert.ok(plan.infoDiff.some((change) => change.field === 'description'));
  assert.ok(plan.actions.some((action) => action.type === 'invite' && action.available === true));
  assert.equal(groups.calls.invite.length, 0, 'preview must not invite anyone');
  assert.equal(groups.calls.updateInfo.length, 0);
});

test('restore without explicit flags changes nothing', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });
  const record = await backup.createGroupBackup('123456789');

  const result = await backup.restore(record.backupID);
  assert.equal(result.applied, false);
  assert.match(result.skippedReason, /inviteMissing|updateInfo/);
  assert.equal(groups.calls.invite.length, 0);
});

test('restore only invites, and never claims membership was restored', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups });
  const record = await backup.createGroupBackup('123456789');

  groups.data.members = [{ userID: '11', name: 'Ada', url: null }];
  groups.data.info.description = 'Changed description';

  const result = await backup.restore(record.backupID, { inviteMissing: true, updateInfo: true });

  assert.equal(result.applied, true);
  assert.equal(result.membershipRestored, false);
  assert.match(result.note, /not guaranteed/i);
  assert.deepEqual(groups.calls.invite[0].userIDs.sort(), ['22', '33']);
  assert.deepEqual(groups.calls.updateInfo[0].settings, { description: 'A group for tests' });
  assert.ok(result.performed.every((action) => !action.error));
});

test('restore reports per-action failures instead of throwing', async () => {
  const groups = createFakeGroups();
  groups.invite = async () => { throw new Error('Facebook refused the invite'); };
  const { backup } = build({ groups });
  const record = await backup.createGroupBackup('123456789');
  groups.data.members = [];

  const result = await backup.restore(record.backupID, { inviteMissing: true });

  assert.equal(result.applied, true);
  assert.match(result.performed[0].error, /refused/);
});

test('garbage collection keeps the newest records only', async () => {
  const groups = createFakeGroups();
  const { backup } = build({ groups, retention: 10 });

  for (let i = 0; i < 5; i += 1) {
    groups.data.members = groups.data.members.slice(0, 3 - (i % 3)).concat(
      i >= 3 ? [{ userID: `${90 + i}`, name: `Member ${i}`, url: null }] : [],
    );
    await backup.createGroupBackup('123456789');
  }
  const before = (await backup.getHistory('123456789')).length;

  const result = await backup.gc({ keep: 2 });
  const after = await backup.getHistory('123456789');

  assert.ok(before > 2);
  assert.equal(after.length, 2);
  assert.equal(result.removed, before - 2);
  assert.equal((await backup.getGroupBackup('123456789')).backupID, after[0].backupID);
});

test('schedules persist and are validated', async () => {
  const { backup } = build();

  assert.equal(await backup.getSchedule(), null);
  const saved = await backup.setSchedule({ enabled: true, groupIDs: ['123456789', 42] });
  assert.equal(saved.enabled, true);
  assert.equal(saved.intervalMs, 3600000);
  assert.deepEqual(saved.groupIDs, ['123456789', '42']);

  const reread = await backup.getSchedule();
  assert.deepEqual(reread, saved);
});

test('backup records never contain credentials', async () => {
  const { backup } = build();
  const record = await backup.createGroupBackup('123456789');
  const serialised = JSON.stringify(record);
  assert.ok(!/c_user|"xs"|appstate|password|access_token|cookie/i.test(serialised));
});
