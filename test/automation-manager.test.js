'use strict';

// Automation manager: registry coverage, OFF-by-default behaviour, lifecycle,
// persistence across a restart, listener hygiene, failure isolation, duplicate
// execution prevention and shutdown.
//
// Every client and API here is a stub. Nothing contacts Facebook.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAutomationManager } = require('../src/automation/manager');
const { createMemoryStore, createFileStore, createAsyncStore } = require('../src/automation/store');
const registry = require('../src/automation/registry');
const { NotSupportedError, ValidationError, NotFoundError } = require('../src/errors');
const {
  silentLogger,
  createTestClient,
  messageEvent,
  delay,
  flush,
} = require('./helpers/automation-fixtures');

const MESSENGER = [
  'autoreply', 'autowelcome', 'autogoodbye', 'autogreeting', 'autoread',
  'autounsenddetection', 'autoreactiondetection', 'autotyping', 'autopresence',
  'autokeyworddetection', 'automessagenotification', 'autoattachmentdetection',
  'automedianotification', 'autogroupnotification', 'autonicknamenotification',
  'autogroupnamenotification', 'autoparticipantnotification',
  'automessagemonitoring', 'autodeliverymonitoring', 'autoreadmonitoring',
];

const GROUP = [
  'autowelcomemember', 'autogoodbyemember', 'autogroupactivitynotification',
  'autogroupchangenotification', 'autoadminchangenotification',
  'automoderatorchangenotification', 'autokeywordalert',
  'autogrouprulesnotification', 'autogroupmessagenotification',
  'autogroupmembermonitoring', 'autogroupbackup', 'autogroupmemberchangebackup',
  'autogroupsettingsbackup', 'autogroupbackupnotification', 'automoderation',
  'autogroupactivitylogging',
];

const ACCOUNT = [
  'autoreconnect', 'autosessionmonitoring', 'autoconnectionmonitoring',
  'autopresencemonitoring', 'autoerrornotification', 'autoratelimitmonitoring',
  'autoaccountactivitynotification', 'automqttmonitoring',
];

function buildManager(overrides = {}) {
  const { client, calls, events } = createTestClient(overrides);
  const store = overrides.store || createMemoryStore();
  const manager = createAutomationManager({
    client,
    store,
    logger: silentLogger(),
    now: overrides.now,
    maxHistory: overrides.maxHistory,
  });
  return { manager, client, calls, events, store };
}

// ── registry ────────────────────────────────────────────────────────────────

test('registry exposes exactly the 20 messenger, 16 group and 8 account automations', () => {
  const definitions = registry.listDefinitions();
  assert.equal(definitions.length, 44);

  for (const [group, expected] of [['messenger', MESSENGER], ['group', GROUP], ['account', ACCOUNT]]) {
    const names = definitions.filter((definition) => definition.group === group).map((definition) => definition.name);
    assert.deepEqual(names.slice().sort(), expected.slice().sort(), `${group} automations`);
    assert.equal(names.length, expected.length);
  }

  // Names are unique.
  assert.equal(new Set(definitions.map((definition) => definition.name)).size, definitions.length);
});

test('every definition is documented and either implemented or explicitly unavailable', () => {
  for (const definition of registry.listDefinitions()) {
    assert.equal(typeof definition.description, 'string');
    assert.ok(definition.description.length > 10, `${definition.name} needs a description`);
    if (definition.available === false) {
      assert.equal(typeof definition.unavailableReason, 'string', `${definition.name} must explain why`);
      assert.ok(definition.unavailableReason.length > 20);
      assert.equal(definition.handler, undefined);
      assert.equal(definition.scheduledHandler, undefined);
    } else {
      const hasHandler = typeof definition.handler === 'function';
      const hasScheduled = typeof definition.scheduledHandler === 'function';
      assert.ok(hasHandler || hasScheduled, `${definition.name} must implement something`);
    }
  }
});

test('unavailable automations are named explicitly, not silently missing', () => {
  const unavailable = registry.listDefinitions()
    .filter((definition) => definition.available === false)
    .map((definition) => definition.name);
  assert.deepEqual(unavailable.sort(), ['autodeliverymonitoring', 'automoderatorchangenotification', 'autopresence']);
});

// ── defaults & state ────────────────────────────────────────────────────────

test('every automation is OFF by default and nothing is written before it is enabled', async () => {
  const { manager, store } = buildManager();
  await manager.init();

  assert.ok(manager.list().every((entry) => entry.enabled === false));
  assert.equal(store.list('automation_settings').length, 0);

  const status = manager.status();
  assert.equal(status.enabled, 0);
  assert.equal(status.total, 44);
  assert.equal(status.listening, 0);
  assert.equal(status.jobCount, 0);
});

test('enable/disable affect exactly one automation', async () => {
  const { manager, events } = buildManager();
  await manager.init();

  manager.enable('autoreply', { reply: 'hi' });
  manager.enable('autoread');

  assert.equal(manager.get('autoreply').enabled, true);
  assert.equal(manager.get('autoread').enabled, true);
  assert.equal(manager.get('autogreeting').enabled, false);
  assert.equal(events.count('message'), 2, 'two automations listen to message');

  manager.disable('autoreply');

  assert.equal(manager.get('autoreply').enabled, false);
  assert.equal(manager.get('autoread').enabled, true, 'disabling one must not affect the other');
  assert.equal(events.count('message'), 1);
});

test('enabling twice does not attach a second listener', async () => {
  const { manager, events } = buildManager();
  await manager.init();

  manager.enable('autoread');
  manager.enable('autoread');
  manager.enable('autoread');

  assert.equal(events.count('message'), 1);
  assert.deepEqual(manager.listenersFor('autoread'), ['message']);
});

test('reattach after a reconnect never duplicates listeners or jobs', async () => {
  const { manager, events } = buildManager();
  await manager.init();
  manager.enable('autoread');
  manager.enable('automessagemonitoring');

  const before = { listeners: events.count('message'), jobs: manager.status().jobCount };
  manager.reattach();
  manager.reattach();

  assert.equal(events.count('message'), before.listeners);
  assert.equal(manager.status().jobCount, before.jobs);
});

test('unknown automations and invalid options are rejected with typed errors', async () => {
  const { manager } = buildManager();
  await manager.init();

  assert.throws(() => manager.get('nope'), NotFoundError);
  assert.throws(() => manager.enable('nope'), NotFoundError);
  assert.throws(() => manager.disable('nope'), NotFoundError);
  assert.throws(() => manager.configure('autoreply', { nope: 1 }), ValidationError);
  assert.throws(() => manager.configure('autoreply', { reply: 5 }), ValidationError);
  assert.throws(() => manager.configure('autoreply', 'not-an-object'), ValidationError);
});

test('stored options that no longer exist are dropped on load', async () => {
  const store = createMemoryStore();
  store.set('automation_settings', 'autoread', {
    enabled: true,
    config: { ignoreGroups: true, removedOption: 'stale' },
  });

  const { manager } = buildManager({ store });
  await manager.init();

  const entry = manager.get('autoread');
  assert.equal(entry.enabled, true);
  assert.equal(entry.config.ignoreGroups, true);
  assert.equal('removedOption' in entry.config, false);
});

test('unavailable automations cannot be enabled, and enableAll skips them', async () => {
  const { manager } = buildManager();
  await manager.init();

  assert.throws(() => manager.enable('autopresence'), NotSupportedError);
  assert.equal(manager.get('autopresence').enabled, false);

  const result = manager.enableAll();
  assert.ok(!result.some((entry) => entry.name === 'autopresence'));
  assert.ok(result.every((entry) => entry.enabled === true));
  assert.equal(manager.status().enabled, 41);
});

// ── execution ───────────────────────────────────────────────────────────────

test('a matching rule replies to the triggering message exactly once', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();

  manager.enable('autoreply', { reply: 'hello back', cooldownMs: 0 });
  events.emit('message', messageEvent({ body: 'hello there' }));
  await flush();

  assert.equal(calls.replies.length, 1);
  assert.deepEqual(calls.replies[0], {
    threadID: 't-1',
    text: 'hello back',
    messageID: calls.replies[0].messageID,
  });
  assert.equal(manager.get('autoreply').runCount, 1);
});

test('duplicate events for the same message are ignored', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();
  manager.enable('autoreply', { reply: 'once', cooldownMs: 0 });

  const event = messageEvent({ body: 'ping', messageID: 'm-fixed' });
  events.emit('message', event);
  events.emit('message', { ...event });
  await flush();

  assert.equal(calls.replies.length, 1);
  const history = await manager.history({ name: 'autoreply' });
  assert.ok(history.some((entry) => entry.status === 'skipped' && entry.reason === 'duplicate'));
});

test('the account never answers its own messages', async () => {
  const { manager, calls, events } = buildManager({ userID: '1' });
  await manager.init();
  manager.enable('autoreply', { reply: 'self', cooldownMs: 0 });

  events.emit('message', messageEvent({ senderID: '1', body: 'hi' }));
  await flush();

  assert.equal(calls.replies.length, 0);
});

test('a failing automation is isolated, recorded and reported', async () => {
  const notifications = [];
  const { client, calls, events } = createTestClient({
    failOn: { markAsRead: new Error('boom') },
  });
  const manager = createAutomationManager({
    client,
    store: createMemoryStore(),
    logger: silentLogger(),
    onNotification: (notification) => notifications.push(notification),
  });
  await manager.init();

  manager.enable('autoreply', { reply: 'still works', cooldownMs: 0 });
  manager.enable('autoread');

  events.emit('message', messageEvent({ body: 'hi' }));
  await flush();

  assert.equal(calls.replies.length, 1, 'the healthy automation still ran');
  assert.equal(manager.get('autoread').failureCount, 1);
  assert.match(manager.get('autoread').lastError, /boom/);
  assert.equal(manager.get('autoreply').failureCount, 0);

  const history = await manager.history({ name: 'autoread' });
  assert.ok(history.some((entry) => entry.status === 'error' && /boom/.test(entry.error)));
  assert.ok(notifications.some((notification) => notification.automation === 'autoread' && notification.level === 'error'));
});

test('scheduled automations register one job and disappear when disabled', async () => {
  const { manager } = buildManager();
  await manager.init();

  manager.enable('automessagemonitoring');
  assert.equal(manager.status().jobCount, 1);
  const job = manager.scheduler.list()[0];
  assert.equal(job.key, 'automation:automessagemonitoring');
  assert.equal(job.owner, 'automessagemonitoring');

  const run = await manager.runNow('automessagemonitoring');
  assert.equal(run.status, 'ok');

  manager.disable('automessagemonitoring');
  assert.equal(manager.status().jobCount, 0);
});

test('configuration changes reach a running automation without re-attaching', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();

  manager.enable('autoreply', { reply: 'first', cooldownMs: 0 });
  manager.configure('autoreply', { reply: 'second' });

  events.emit('message', messageEvent({ body: 'hi', messageID: 'm-cfg' }));
  await flush();

  assert.equal(calls.replies[0].text, 'second');
  assert.equal(events.count('message'), 1);
});

test('keyword detection emits an event payload for subscribers', async () => {
  const { manager, events } = buildManager();
  await manager.init();
  manager.enable('autokeyworddetection', { keywords: ['invoice'] });

  const received = [];
  events.on('automation:keyword', (payload) => received.push(payload));
  events.emit('message', messageEvent({ body: 'Please send the INVOICE today' }));
  await flush();

  assert.equal(received.length, 1);
  assert.deepEqual(received[0].keywords, ['invoice']);
});

test('group automations ignore direct messages unless configured otherwise', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();
  manager.enable('autowelcomemember', { message: 'Welcome {name}' });

  events.emit('participant:join', {
    type: 'participant:join',
    threadID: 't-direct',
    senderID: '5',
    senderName: 'Ada',
    participantIDs: ['1', '5'],
  });
  await flush();
  assert.equal(calls.sent.length, 0, 'a two-person thread is not a group');

  events.emit('participant:join', {
    type: 'participant:join',
    threadID: 't-group',
    senderID: '5',
    senderName: 'Ada',
    participantIDs: ['1', '5', '9'],
  });
  await flush();
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0].text, 'Welcome Ada');
});

// ── moderation ──────────────────────────────────────────────────────────────

test('moderation defaults to a dry run and only performs authorised actions', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();

  manager.enable('automoderation', {
    rules: [{ id: 'spam', type: 'keyword', match: 'buy now', actions: ['delete', 'notify'] }],
  });

  events.emit('message', messageEvent({ body: 'BUY NOW cheap', messageID: 'm-spam' }));
  await flush();

  assert.equal(calls.unsent.length, 0, 'dry run must not delete anything');
  const result = await manager.history({ name: 'automoderation' });
  const entry = result.find((item) => item.event === 'message');
  assert.equal(entry.status, 'ok');
  assert.equal(entry.result.actions[0].performed, false);
  assert.equal(entry.result.actions[0].reason, 'dry-run');

  manager.disable('automoderation');
  manager.enable('automoderation', {
    dryRun: false,
    authorizedActions: ['delete'],
    rules: [{ id: 'spam', type: 'keyword', match: 'buy now', actions: ['delete', 'notify'] }],
  });
  events.emit('message', messageEvent({ body: 'buy now', messageID: 'm-spam-2' }));
  await flush();

  assert.deepEqual(calls.unsent, ['m-spam-2']);
  const outcome = (await manager.history({ name: 'automoderation' }))
    .find((item) => item.result && Array.isArray(item.result.actions) && item.result.actions.some((a) => a.performed));
  assert.ok(outcome, 'the performed action is recorded');
  assert.ok(!outcome.result.actions.some((action) => action.type === 'notify' && action.performed === true && action.reason !== 'dry-run'));
});

// ── automation cooperation ──────────────────────────────────────────────────

test('the backup automation creates records and the notification automation reports them', async () => {
  const { createFakeGroups } = require('./helpers/automation-fixtures');
  const { createBackupService } = require('../src/automation/backup');

  const groups = createFakeGroups();
  const { client } = createTestClient({ groups });
  const store = createMemoryStore();
  const backup = createBackupService({
    store,
    groups,
    logger: silentLogger(),
    emit: (name, payload) => client.events.emit(name, payload),
  });
  const notifications = [];
  const manager = createAutomationManager({
    client,
    store,
    backup,
    logger: silentLogger(),
    onNotification: (notification) => notifications.push(notification),
  });
  await manager.init();

  manager.enable('autogroupbackup', { groupIDs: ['123456789'], notifyAdmins: true });
  manager.enable('autogroupbackupnotification');

  const result = await manager.runNow('autogroupbackup');
  await flush();

  assert.equal(result.status, 'ok');
  const record = await backup.getGroupBackup('123456789');
  assert.equal(record.memberCount, 3);

  assert.ok(notifications.some((n) => n.automation === 'autogroupbackupnotification'));
  assert.ok(notifications.some((n) => n.automation === 'autogroupbackup' && n.title === 'Group backup finished'));

  await manager.shutdown();
});

test('reconnect attempts are bounded and give up loudly', async () => {
  const { client, calls, events } = createTestClient();
  const notifications = [];
  const manager = createAutomationManager({
    client,
    store: createMemoryStore(),
    logger: silentLogger(),
    onNotification: (notification) => notifications.push(notification),
  });
  await manager.init();
  manager.enable('autoreconnect', { maxAttempts: 1, baseDelayMs: 20 });

  events.emit('disconnected', 1);
  await delay(80);
  assert.equal(calls.reconnects, 1, 'the client was asked for a full reconnect once');
  assert.equal(calls.listens, 0, 'listen() is not used when reconnect() exists');

  events.emit('disconnected', 2);
  await delay(40);
  assert.equal(calls.reconnects, 1, 'no attempt beyond the configured maximum');
  assert.ok(notifications.some((n) => n.automation === 'autoreconnect' && n.level === 'error'));

  events.emit('connected');
  await manager.shutdown();
});

test('rate-limit errors are classified without mislabelling ordinary errors', async () => {
  const { client, events } = createTestClient();
  const notifications = [];
  const manager = createAutomationManager({
    client,
    store: createMemoryStore(),
    logger: silentLogger(),
    onNotification: (notification) => notifications.push(notification),
  });
  await manager.init();

  manager.enable('autoratelimitmonitoring');
  manager.enable('autoerrornotification');

  const rateLimit = new Error('Too many requests');
  rateLimit.code = 'RATE_LIMIT';
  events.emit('error', rateLimit);
  await flush();

  events.emit('error', new Error('something else'));
  await flush();

  const rateLimitNotifications = notifications.filter((n) => n.automation === 'autoratelimitmonitoring');
  assert.equal(rateLimitNotifications.length, 1);
  assert.match(rateLimitNotifications[0].body, /Too many requests/);
  assert.equal(notifications.filter((n) => n.automation === 'autoerrornotification').length, 2);

  await manager.shutdown();
});

test('session monitoring reports a missing session cookie instead of pretending it is healthy', async () => {
  const { client } = createTestClient({ cookies: { c_user: '1' } });
  const notifications = [];
  const manager = createAutomationManager({
    client,
    store: createMemoryStore(),
    logger: silentLogger(),
    onNotification: (notification) => notifications.push(notification),
  });
  await manager.init();
  manager.enable('autosessionmonitoring');

  const result = await manager.runNow('autosessionmonitoring');
  assert.equal(result.status, 'ok');
  assert.equal(result.result.valid, false);
  assert.deepEqual(result.result.missing, ['xs']);
  assert.ok(notifications.some((n) => n.level === 'error' && /xs/.test(n.body)));

  await manager.shutdown();
});

// ── persistence ─────────────────────────────────────────────────────────────

test('enabled automations, configuration and counters survive a restart', async () => {
  const store = createMemoryStore();

  const first = buildManager({ store });
  await first.manager.init();
  first.manager.enable('autoread');
  first.manager.enable('autokeyworddetection', { keywords: ['urgent'] });
  first.events.emit('message', messageEvent({ body: 'urgent thing' }));
  await flush();
  await flush();
  await first.manager.shutdown();

  const second = buildManager({ store });
  const { started } = await second.manager.init();

  assert.ok(started >= 2);
  assert.equal(second.manager.get('autoread').enabled, true);
  assert.equal(second.manager.get('autokeyworddetection').enabled, true);
  assert.deepEqual(second.manager.get('autokeyworddetection').config.keywords, ['urgent']);
  assert.ok(second.manager.get('autokeyworddetection').runCount >= 1);
  assert.equal(second.manager.get('autoreply').enabled, false, 'automations that were off stay off');
  assert.equal(second.events.count('message'), 2);
});

test('automation state persists through the file store', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-auto-')), 'automation.json');
  const store = createFileStore({ file });

  const first = buildManager({ store });
  await first.manager.init();
  first.manager.enable('autogroupactivitynotification', { threshold: 5 });
  await first.manager.shutdown();
  await flush();

  const reread = createFileStore({ file });
  const second = buildManager({ store: reread });
  await second.manager.init();

  assert.equal(second.manager.get('autogroupactivitynotification').enabled, true);
  assert.equal(second.manager.get('autogroupactivitynotification').config.threshold, 5);

  // Nothing credential-shaped is ever written.
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!/c_user|xs-token|password|appstate|cookie/i.test(raw));
});

test('rapid setting changes persist the newest state, not an older one', async () => {
  const base = createMemoryStore();
  const slow = {
    ...base,
    kind: 'slow-async',
    set: async (collection, key, value) => {
      await delay(3);
      base.set(collection, key, value);
    },
  };

  const { manager } = buildManager({ store: slow });
  await manager.init();

  manager.enable('autoreply', { reply: 'a', cooldownMs: 0 });
  manager.configure('autoreply', { reply: 'b' });
  manager.configure('autoreply', { reply: 'c' });
  manager.disable('autoreply');
  await manager.flushSettings();

  const stored = base.get('automation_settings', 'autoreply');
  assert.equal(stored.enabled, false);
  assert.equal(stored.config.reply, 'c');
});

test('an asynchronous store works unchanged', async () => {
  const store = createAsyncStore(createMemoryStore());
  const { manager } = buildManager({ store });
  await manager.init();

  manager.enable('autoread');
  await flush();
  await manager.shutdown();

  const again = buildManager({ store });
  await again.manager.init();
  assert.equal(again.manager.get('autoread').enabled, true);
});

// ── shutdown ────────────────────────────────────────────────────────────────

test('shutdown detaches every listener and clears every timer', async () => {
  const { manager, events } = buildManager();
  await manager.init();
  manager.enable('autoread');
  manager.enable('autogroupbackup', { groupIDs: [] });
  manager.enable('autoconnectionmonitoring');

  assert.ok(events.total() > 0);
  assert.ok(manager.status().jobCount > 0);

  await manager.shutdown();

  assert.equal(events.total(), 0);
  assert.equal(manager.status().jobCount, 0);
  assert.equal(manager.status().shutdown, true);
  assert.equal(manager.status().enabled, 3, 'shutdown keeps the persisted intent to run');
});

test('a shutdown during initialisation does not leave listeners behind', async () => {
  const base = createMemoryStore();
  base.set('automation_settings', 'autoread', { enabled: true, config: {} });

  const slowStore = {
    ...base,
    kind: 'slow-get',
    get: async (collection, key) => {
      await delay(2);
      return base.get(collection, key);
    },
  };

  const { manager, events } = buildManager({ store: slowStore });
  const initialising = manager.init();
  await manager.shutdown();
  await initialising;

  assert.equal(events.total(), 0);
  assert.equal(manager.status().listening, 0);
});

test('handlers stop running after shutdown', async () => {
  const { manager, calls, events } = buildManager();
  await manager.init();
  manager.enable('autoreply', { reply: 'x', cooldownMs: 0 });

  await manager.shutdown();
  events.emit('message', messageEvent({ body: 'hi' }));
  await delay(10);

  assert.equal(calls.replies.length, 0);
});
