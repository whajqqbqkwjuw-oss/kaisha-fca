'use strict';

/**
 * @module automation
 * @description Entry point for the automation system.
 *
 * ```js
 * const client = await login({ type: 'appstate', appstate }, {
 *   automation: { storeFile: '.kaisha/automation.json', adminIDs: ['1000…'] },
 * });
 * await client.listen();
 *
 * client.automation.enable('autoread');
 * client.automation.configure('autoreply', { rules: [{ match: 'hi', reply: 'Hello!' }] });
 * const result = await client.commands.handle({ text: 'kaisha automation list', senderID });
 * ```
 *
 * Storage resolution, in order of precedence:
 * 1. `mongoDb` — an existing MongoDB `Db`/client handle; nothing is bundled, so
 *    this only works when the host application already has a driver;
 * 2. `storeFile` — an atomically written JSON file next to the app;
 * 3. nothing — in-memory state that disappears with the process.
 *
 * No credentials, cookies or tokens are stored; only automation settings,
 * state, schedules, history, backups and logs.
 */

const { createMemoryStore, createFileStore, createMongoStore } = require('./store');
const { createScheduler } = require('./scheduler');
const { createAutomationManager } = require('./manager');
const { createBackupService } = require('./backup');
const { createCommandHandler } = require('./commands');
const { createAutomationClient } = require('./events');
const registry = require('./registry');
const moderation = require('./moderation');

/**
 * Picks a store implementation from the options.
 *
 * @param {object} options
 * @returns {{ store: object, ownsStore: boolean }}
 */
function resolveStore(options = {}) {
  if (options.store) return { store: options.store, ownsStore: false };
  if (options.mongoDb) {
    return {
      store: createMongoStore({ db: options.mongoDb, prefix: options.mongoPrefix || 'kaisha' }),
      ownsStore: false,
    };
  }
  if (options.storeFile) {
    return {
      store: createFileStore({ file: options.storeFile, onWarning: options.onWarning }),
      ownsStore: true,
    };
  }
  return { store: createMemoryStore(), ownsStore: true };
}

/**
 * Builds the automation system for a connected client.
 *
 * @param {object} params
 * @param {object} params.client                Kaisha client
 * @param {object} [params.logger]
 * @param {object} [params.options]             `config.automation`
 * @returns {{ store: object, manager: object, backup: object, commands: Function, scheduler: object, start: Function, shutdown: Function, kind: string }}
 */
function createAutomationSystem({ client, logger, options = {} } = {}) {
  const { store, ownsStore } = resolveStore(options);
  const log = logger || { debug() {}, info() {}, warn() {}, error() {} };

  const scheduler = createScheduler({
    store,
    logger: log,
    onHistory: (entry) => {
      Promise.resolve(store.push('automation_history', { ...entry, at: entry.at || new Date().toISOString() }, { max: 500 }))
        .catch((err) => log.warn(`automation: scheduler history failed: ${err.message}`));
    },
  });

  const backup = createBackupService({
    store,
    groups: client.groups,
    logger: log,
    emit: (event, payload) => {
      try {
        client.events.emit(event, payload);
      } catch (err) {
        log.warn(`automation: could not emit ${event}: ${err.message}`);
      }
    },
    maxMembers: options.maxMembers,
    retention: options.backupRetention,
  });

  const manager = createAutomationManager({
    client: createAutomationClient(client, log),
    store,
    backup,
    scheduler,
    logger: log,
    onNotification: options.onNotification,
    onEvent: options.onEvent,
    maxHistory: options.maxHistory,
  });

  const commands = createCommandHandler({
    manager,
    backup,
    adminIDs: options.adminIDs || [],
    prefix: options.prefix || 'kaisha',
  });

  return {
    store,
    scheduler,
    manager,
    backup,
    commands,
    kind: store.kind,
    ownsStore,
    start: (opts) => manager.init(opts),
    shutdown: async () => {
      await manager.shutdown();
      if (ownsStore && typeof store.close === 'function') await store.close();
    },
    registry,
    moderation,
  };
}

module.exports = {
  createAutomationSystem,
  createAutomationManager,
  createBackupService,
  createScheduler,
  createCommandHandler,
  createMemoryStore,
  createFileStore,
  createMongoStore,
  registry,
  moderation,
  definitions: registry.listDefinitions,
};
