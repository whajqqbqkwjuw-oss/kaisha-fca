'use strict';

/**
 * @module kaisha-fca
 * @description Kaisha FCA — Facebook Messenger Library v1.2.0
 *
 * Entry point.  Exports `login` and every public utility so consumers can
 * import precisely what they need.
 *
 * @author Aldwin Padronia
 * @license MIT
 * @version 1.2.0
 */

const path = require('node:path');
const { createLogger } = require('./logger');
const { createHttpClient } = require('./http');
const { createSession, loadFromAppState } = require('./session');
const { loginWithCredentials, loginWithAppState } = require('./login');
const { createMqttManager } = require('./mqtt');
const { createE2EEAdapter } = require('./e2ee/adapter');
const { createAPI } = require('./api');
const { applyCompatibilityLayer } = require('./compat');
const { createMediaPipeline } = require('./media');
const mediaMime = require('./media/mime');
const mediaDetect = require('./media/detect');
const mediaValidate = require('./media/validate');
const { attachListener } = require('./listener');
const { createAutomationSystem } = require('./automation');
const { KaishaEventEmitter } = require('./events');
const { createPluginSystem } = require('./plugins');
const { createHealthMonitor } = require('./health');
const { loadConfig } = require('./config');
const { createRequestManager } = require('./request');
const { createCacheManager } = require('./cache');
const { createRetryManager } = require('./retry');
const {
  createSecureStorage,
  createCredentialVault,
  createEncryptedCache,
  createTokenManager,
  backupSession,
  restoreSession,
} = require('./secure');
const errors = require('./errors');

/**
 * @typedef {object} KaishaClient
 * @property {KaishaEventEmitter}                   events
 * @property {import('./api').MessengerAPI}          api
 * @property {ReturnType<import('./media').createMediaPipeline>} media
 * @property {ReturnType<import('./groups').createGroupsAPI>} groups
 * @property {ReturnType<import('./pages').createPagesAPI>}   pages
 * @property {ReturnType<import('./stories').createStoriesAPI>} stories
 * @property {import('./session').Session}           session
 * @property {import('./plugins').PluginSystem}      plugins
 * @property {import('./health').HealthMonitorInstance} health
 * @property {import('./request').RequestManager}   request
 * @property {function(): Promise<void>}            listen
 * @property {function(): Promise<object>}           connectE2EE
 * @property {function(): void}                     disconnect
 * @property {function(): boolean}                  isConnected
 * @property {function(import('./plugins').KaishaPlugin, object=): Promise<void>} use
 * @property {function(import('./plugins').MiddlewareFn): void} addMiddleware
 */

/**
 * Creates and connects a Kaisha FCA Messenger client.
 *
 * @param {import('./login').KaishaCredentials}          credentials
 * @param {Partial<import('./config').KaishaConfig>}     [configOverrides={}]
 * @returns {Promise<KaishaClient>}
 *
 * @throws {import('./errors').AuthenticationError}
 * @throws {import('./errors').SessionError}
 * @throws {import('./errors').ConfigurationError}
 *
 * @example
 * const { login } = require('./src');
 * const client = await login({ type: 'appstate', appstate });
 * client.events.on('message', (e) => console.log(e.body));
 * await client.listen();
 */
async function login(credentials, configOverrides = {}) {
  const automationOptions = (configOverrides && configOverrides.automation) || {};
  const cfg = loadConfig(configOverrides);
  const logger = createLogger({ namespace: 'Kaisha FCA', level: cfg.logLevel });

  logger.info('Kaisha FCA v1.2.0 initializing…');

  const httpClient = createHttpClient({
    timeout: cfg.timeout,
    maxRetries: cfg.maxRetries,
    retryDelay: cfg.retryDelay,
    userAgent: cfg.userAgent,
    logger: logger.child('HTTP'),
  });

  let session;

  if (credentials.type === 'email') {
    if (!credentials.email || !credentials.password) {
      throw new errors.AuthenticationError(
        'credentials.email and credentials.password are required for email login'
      );
    }
    session = await loginWithCredentials({ email: credentials.email, password: credentials.password },
      httpClient,
      logger.child('Login')
    );
  } else if (credentials.type === 'appstate') {
    if (!Array.isArray(credentials.appstate)) {
      throw new errors.AuthenticationError(
        'credentials.appstate must be an array for appstate login'
      );
    }
    session = await loginWithAppState(
      credentials.appstate,
      httpClient,
      logger.child('Login')
    );
  } else {
    throw new errors.AuthenticationError(
      `Unknown credentials.type: "${credentials.type}". Use "email" or "appstate".`
    );
  }

  if (!session.isValid()) {
    throw new errors.SessionError(
      'Authentication succeeded but session validation failed'
    );
  }

  // Build the request manager — used by api.js and exposed on the client
  const requestManager = createRequestManager(
    session,
    httpClient,
    logger.child('Request'),
    {
      maxRetries: cfg.maxRetries,
      retryDelay: cfg.retryDelay,
      cacheTtlMs: 30_000,
      maxCacheSize: 200,
    }
  );

  const emitter = new KaishaEventEmitter();
  const pluginSystem = createPluginSystem(logger.child('Plugins'));
  const mqttManager = createMqttManager(session, logger.child('MQTT'), {
    maxReconnectAttempts: cfg.maxReconnectAttempts,
    reconnectBaseDelay: cfg.reconnectBaseDelay,
  });

  // The MQTT manager is handed to the API so plain-text sends can use
  // Facebook's current LightSpeed transport once listen() has connected.
  const rawAPI = createAPI(session, httpClient, logger.child('API'), {
    mqtt: mqttManager,
    sendTimeoutMs: cfg.sendTimeoutMs,
  });

  const e2eeAdapter = cfg.e2eeEnabled
    ? createE2EEAdapter({
        session,
        httpClient,
        logger: logger.child('E2EE'),
        devicePath: path.resolve(cfg.e2eeDevicePath),
      })
    : null;
  let e2eeConnectPromise = null;
  let e2eeReconnectTimer = null;
  let shuttingDown = false;
  // The single in-flight (or already settled) listen() attempt. Sharing it makes
  // listen() idempotent: a second call must not open a second broker connection,
  // replace the manager callbacks and leave the first promise unsettled.
  let listenPromise = null;
  // Automations are created with the client and started on the first listen();
  // they are detached again on disconnect so nothing survives a logout.
  let automationSystem = null;
  let automationStarted = false;

  rawAPI.sendE2EEMessage = async (threadID, message) => {
    if (!e2eeAdapter) throw new Error('E2EE support is disabled by config.e2eeEnabled');
    await connectE2EE();
    return new Promise((resolve, reject) => {
      e2eeAdapter.client.sendText(threadID, message, (err, info) => {
        if (err) {
          reject(err instanceof Error ? err : new Error(err.error || String(err)));
          return;
        }
        resolve({ messageID: info && info.messageID ? String(info.messageID) : null });
      });
    });
  };

  const sendMessageWithoutE2EE = rawAPI.sendMessage.bind(rawAPI);
  rawAPI.sendMessage = async (threadID, message) => {
    if (e2eeAdapter && e2eeAdapter.client.isKnownE2EEThread(threadID)) {
      return rawAPI.sendE2EEMessage(threadID, message);
    }
    return sendMessageWithoutE2EE(threadID, message);
  };

  const api = pluginSystem.wrapAPI(rawAPI);

  // Bot-framework compatibility surface (GoatBot/ws3-fca call styles): dual
  // `sendMessage` signatures, optional trailing callbacks and the familiar
  // method aliases. It only reshapes calls/results of the methods above.
  applyCompatibilityLayer(api, {
    events: emitter,
    logger: logger.child('Compat'),
    getUserID: () => (session.data && session.data.userID ? String(session.data.userID) : null),
  });

  // The media pipeline is built on first access (it owns a temp directory), so
  // it is forwarded with a getter rather than copied into the wrapped API.
  Object.defineProperty(api, 'media', {
    get: () => rawAPI.media,
    enumerable: true,
    configurable: true,
  });

  function forwardE2EEEvent(err, event) {
    if (err) {
      emitter.emit('e2ee:error', err);
      return;
    }
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'message') {
      emitter.emit('message', event);
    } else if (event.type === 'message_reaction') {
      emitter.emit('message:react', {
        ...event,
        type: 'message:react',
        reaction: event.reaction || '',
        action: event.reaction == null ? 'REMOVE_REACTION' : 'ADD_REACTION',
      });
    } else if (event.type === 'message_edit') {
      emitter.emit('message:edit', { ...event, type: 'message:edit' });
    } else if (event.type === 'message_unsend') {
      const normalized = { ...event, type: 'message:unsend' };
      emitter.emit('message:unsend', normalized);
      emitter.emit('unsend', normalized);
    }
  }

  // E2EE reconnection uses bounded exponential backoff. A successful connection
  // resets the counter; exhausting the attempts stops retrying and reports it
  // instead of looping forever.
  const E2EE_RECONNECT_MAX_ATTEMPTS = 8;
  const E2EE_RECONNECT_BASE_DELAY_MS = 5_000;
  const E2EE_RECONNECT_MAX_DELAY_MS = 120_000;
  let e2eeReconnectAttempt = 0;

  function emitE2EEError(error, extra = {}) {
    const normalized = error instanceof Error
      ? error
      : new Error(typeof error === 'string' ? error : 'Unknown E2EE error');
    emitter.emit('e2ee:error', Object.assign(normalized, extra));
  }

  function connectE2EE() {
    if (!e2eeAdapter) {
      return Promise.reject(new Error('E2EE support is disabled by config.e2eeEnabled'));
    }
    if (e2eeConnectPromise) return e2eeConnectPromise;

    e2eeAdapter.context.globalCallback = forwardE2EEEvent;
    e2eeConnectPromise = e2eeAdapter.client.connect().then((info) => {
      e2eeReconnectAttempt = 0;
      emitter.emit('e2ee:connected', info);
      if (info && info.prekeySynchronized === false) {
        const syncError = new Error(
          'E2EE connected but prekey synchronization did not complete (' +
            ((info.prekeySync && info.prekeySync.error && info.prekeySync.error.code) || 'unknown') +
            '); encrypted messages may fail until it succeeds.'
        );
        syncError.code = 'E2EE_PREKEY_SYNC_FAILED';
        syncError.nonFatal = true;
        emitE2EEError(syncError);
      }
      return info;
    }).catch((err) => {
      e2eeConnectPromise = null;
      emitE2EEError(err);
      throw err;
    });
    return e2eeConnectPromise;
  }

  function scheduleE2EEReconnect(reason) {
    if (shuttingDown || !e2eeAdapter) return;
    if (e2eeReconnectTimer) clearTimeout(e2eeReconnectTimer);
    if (e2eeReconnectAttempt >= E2EE_RECONNECT_MAX_ATTEMPTS) {
      const error = new Error(
        'E2EE reconnection gave up after ' + e2eeReconnectAttempt + ' attempts: ' + reason
      );
      error.code = 'E2EE_RECONNECT_EXHAUSTED';
      logger.error(error.message);
      emitE2EEError(error);
      return;
    }
    const delay = Math.min(
      E2EE_RECONNECT_BASE_DELAY_MS * Math.pow(2, e2eeReconnectAttempt),
      E2EE_RECONNECT_MAX_DELAY_MS
    );
    e2eeReconnectAttempt += 1;
    e2eeReconnectTimer = setTimeout(() => {
      e2eeReconnectTimer = null;
      connectE2EE().catch((reconnectError) => {
        logger.warn('E2EE reconnect attempt ' + e2eeReconnectAttempt + ' failed:', reconnectError.message);
        scheduleE2EEReconnect(reconnectError.message);
      });
    }, delay);
    if (typeof e2eeReconnectTimer.unref === 'function') e2eeReconnectTimer.unref();
  }

  if (e2eeAdapter) {
    e2eeAdapter.client.onDisconnect = (err) => {
      if (shuttingDown) return;
      e2eeConnectPromise = null;
      emitE2EEError(err);
      scheduleE2EEReconnect((err && err.message) || 'socket closed');
    };
  }

  /** @returns {object|null} Key-free E2EE state for readiness reporting. */
  function e2eeStatus() {
    return e2eeAdapter ? e2eeAdapter.client.getStatus() : null;
  }

  /**
   * Opt-in diagnostic: asks the server for this device's own prekey bundle to
   * check which signed prekey it actually hands out. The server removes the
   * handed-out one-time prekey from the pool, so call it deliberately.
   *
   * @returns {Promise<{verified: boolean, serverSignedPreKeyId: number|null, localSignedPreKeyId: number|null}>}
   */
  async function verifyE2EEServerSignedPreKey() {
    if (!e2eeAdapter) throw new Error('E2EE support is disabled by config.e2eeEnabled');
    await e2eeAdapter.client.connect();
    const result = await e2eeAdapter.client.verifyServerSignedPreKey();
    e2eeAdapter.client.serverSignedPreKeyVerified = result.verified;
    return result;
  }

  const syncState = {
    sequenceID: null,
    syncToken: null,
    ready: false,
    queueSent: false,
  };

  function publishSyncQueue() {
    if (!syncState.ready || !mqttManager.isConnected()) return false;

    const queue = {
      sync_api_version: 10,
      max_deltas_able_to_process: 1000,
      delta_batch_size: 500,
      encoding: 'JSON',
      entity_fbid: session.data.pageID || session.data.userID,
    };

    let topic;
    if (syncState.syncToken) {
      topic = '/messenger_sync_get_diffs';
      queue.last_seq_id = syncState.sequenceID;
      queue.sync_token = syncState.syncToken;
    } else {
      topic = '/messenger_sync_create_queue';
      queue.initial_titan_sequence_id = syncState.sequenceID;
      queue.device_params = null;
    }

    mqttManager.publish(topic, JSON.stringify(queue), { qos: 1, retain: false });
    syncState.queueSent = true;
    logger.info(`Messenger Sync Queue request sent (${topic})`);
    return true;
  }

  mqttManager.on('/t_ms', (payload) => {
    let raw = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
    raw = raw.replace(/^\d+/, '').trim();
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (message.firstDeltaSeqId !== undefined && message.syncToken) {
      syncState.sequenceID = String(message.firstDeltaSeqId);
      syncState.syncToken = String(message.syncToken);
    }
    if (message.lastIssuedSeqId !== undefined && message.lastIssuedSeqId !== null) {
      const lastIssuedSeqID = Number.parseInt(message.lastIssuedSeqId, 10);
      if (Number.isSafeInteger(lastIssuedSeqID) && lastIssuedSeqID >= 0) {
        syncState.sequenceID = lastIssuedSeqID;
      }
    }
  });

  attachListener(mqttManager, emitter, session.data.userID, logger.child('Listener'));

  // ── Auto-read ─────────────────────────────────────────────────────────────
  if (cfg.autoRead || cfg.autoSeen) {
    emitter.on('message', async (event) => {
      try {
        await api.markAsRead(event.threadID);
      } catch (err) {
        logger.warn(`Auto-read failed for thread ${event.threadID}: ${err.message}`);
      }
    });
  }

  // ── Health monitor ────────────────────────────────────────────────────────
  const hc = cfg.health;

  const healthMonitor = createHealthMonitor({
    isConnected: mqttManager.isConnected,
    logger: logger.child('Health'),
    config: {
      intervalMs: hc.intervalMs,
      timeoutMs: hc.timeoutMs,
      degradedThreshold: hc.degradedThreshold,
      unhealthyThreshold: hc.unhealthyThreshold,
      autoRecover: hc.autoRecover,
      recoverAfterFails: hc.recoverAfterFails,

      onStatusChange(r) {
        logger.warn(`Connection health changed: ${r.status}`);
        if (r.status !== 'healthy') emitter.emit('reconnecting');
      },

      async recoverFn() {
        logger.info('Recovery: reconnecting MQTT…');
        mqttManager.disconnect();
        await new Promise((resolve, reject) => {
          mqttManager.connect(
            () => {
              syncState.queueSent = false;
              publishSyncQueue();
              emitter.emit('connected');
              resolve();
            },
            () => { syncState.queueSent = false; },
            reject
          );
        });
      },
    },
  });

  // ── Client ────────────────────────────────────────────────────────────────

  /** @returns {Promise<void>} */
  function listen() {
    if (listenPromise) {
      // Reconciling listeners on every listen() call is what keeps a reconnect
      // from duplicating subscriptions: attach() is idempotent per automation.
      if (automationSystem && automationStarted) automationSystem.manager.reattach();
      return listenPromise;
    }

    shuttingDown = false;
    if (automationSystem) {
      const started = automationStarted
        ? Promise.resolve(automationSystem.manager.reattach())
        : automationSystem.start();
      started.then(() => {
        automationStarted = true;
      }).catch((err) => {
        logger.warn(`automation: startup failed: ${err.message}`);
      });
    }
    listenPromise = new Promise((resolve, reject) => {
      let settled = false;

      const finishIfReady = () => {
        if (settled || !mqttManager.isConnected() || !syncState.queueSent) return;
        settled = true;
        if (hc.enabled) healthMonitor.start();
        emitter.emit('ready');
        if (e2eeAdapter) {
          connectE2EE().catch((err) => {
            logger.warn('E2EE connection failed; regular MQTT listening remains active:', err.message);
            // The initial attempt is retried with backoff too, not just drops
            // after a successful connection.
            scheduleE2EEReconnect(err.message);
          });
        }
        resolve();
      };

      const handleConnected = () => {
        syncState.queueSent = false;
        emitter.emit('connected');
        try {
          publishSyncQueue();
          finishIfReady();
        } catch (err) {
          emitter.emit('error', err);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      };

      mqttManager.connect(
        handleConnected,
        (code) => {
          syncState.queueSent = false;
          emitter.emit('disconnected', code);
          if (!mqttManager.isConnected()) emitter.emit('reconnecting');
        },
        (err) => {
          emitter.emit('error', err);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );

      api.fetchSyncSequenceId().then((sequenceID) => {
        if (settled) return;
        syncState.sequenceID = sequenceID;
        syncState.syncToken = null;
        syncState.ready = true;
        if (mqttManager.isConnected()) {
          try {
            publishSyncQueue();
            finishIfReady();
          } catch (err) {
            emitter.emit('error', err);
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        }
      }).catch((err) => {
        mqttManager.disconnect();
        emitter.emit('error', err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    // A failed attempt must be retryable; a successful one stays settled so a
    // later listen() observes the same state instead of reconnecting behind the
    // caller's back. disconnect() clears it to allow an explicit restart.
    listenPromise.catch(() => {
      listenPromise = null;
    });

    return listenPromise;
  }

  async function disconnect() {
    shuttingDown = true;
    listenPromise = null;
    if (e2eeReconnectTimer) clearTimeout(e2eeReconnectTimer);
    e2eeReconnectTimer = null;
    e2eeReconnectAttempt = 0;
    if (e2eeAdapter) {
      e2eeAdapter.context.globalCallback = null;
      e2eeAdapter.client.disconnect();
    }
    e2eeConnectPromise = null;
    healthMonitor.stop();
    mqttManager.disconnect();
    requestManager.clearCache();
    // Detach automations before the emitter drops every listener, so the
    // manager's own bookkeeping matches reality and can be restored on the next
    // listen(). Awaiting keeps state flushed for a clean restart.
    if (automationSystem && automationStarted) {
      automationStarted = false;
      try {
        await automationSystem.shutdown();
      } catch (err) {
        logger.warn(`automation: shutdown failed: ${err.message}`);
      }
    }
    // The compatibility layer keeps one message→thread cache listener; drop it
    // explicitly so it is re-attached below and the listener count stays stable
    // across reconnect cycles.
    if (api.__compat && typeof api.__compat.detach === 'function') api.__compat.detach();
    emitter.removeAllListeners();
    if (api.__compat && typeof api.__compat.attach === 'function') api.__compat.attach();
    // Release media temp files if the pipeline was used; never creates it.
    Promise.resolve()
      .then(() => rawAPI.disposeMedia())
      .catch((err) => logger.warn(`media cleanup on disconnect failed: ${err.message}`));
    logger.info('Kaisha FCA client disconnected');
  }

  /**
   * Performs a full reconnect: the current connection, listeners and automation
   * timers are torn down, then `listen()` is started again. Used by the
   * `autoreconnect` automation; safe to call by hand as well.
   *
   * @returns {Promise<void>}
   */
  async function reconnect() {
    await disconnect();
    return listen();
  }

  /**
   * @param {import('./plugins').KaishaPlugin} plugin
   * @param {object} [opts={}]
   */
  const use = (plugin, opts = {}) => pluginSystem.use(plugin, opts, client);

  /** @param {import('./plugins').MiddlewareFn} fn */
  const addMiddleware = (fn) => pluginSystem.addMiddleware(fn);

  /** @type {KaishaClient} */
  const client = {
    events: emitter,
    api,
    get media() {
      return api.media;
    },
    disposeMedia: () => rawAPI.disposeMedia(),
    groups: api.groups,
    pages: api.pages,
    stories: api.stories,
    session,
    plugins: pluginSystem,
    health: healthMonitor,
    request: requestManager,
    listen,
    reconnect,
    connectE2EE,
    e2eeStatus,
    verifyE2EEServerSignedPreKey,
    disconnect,
    isConnected: mqttManager.isConnected,
    use,
    addMiddleware,
  };

  // Automation system: created with the client, started on listen(), stopped on
  // disconnect(). Storage defaults to memory; pass
  // `config.automation = { storeFile }` or `{ mongoDb }` to persist.
  automationSystem = createAutomationSystem({
    client,
    logger: logger.child('Automation'),
    options: automationOptions,
  });
  client.automation = automationSystem.manager;
  client.backup = automationSystem.backup;
  client.automationCommands = automationSystem.commands;
  client.automationStore = automationSystem.store;

  // `api.automation` / `api.backup` mirror the client for callers that work with
  // the wrapped API object directly (plugins, middlewares).
  Object.defineProperty(api, 'automation', {
    configurable: true,
    enumerable: true,
    get: () => automationSystem.manager,
  });
  Object.defineProperty(api, 'backup', {
    configurable: true,
    enumerable: true,
    get: () => automationSystem.backup,
  });

  logger.info(`Kaisha FCA client ready (user: ${session.data.userID})`);
  return client;
}

module.exports = {
  // Primary
  login,
  // Compatibility layer (also applied to every client's api by default)
  applyCompatibilityLayer,
  // Session
  createSession,
  loadFromAppState,
  // Managers (public utility APIs)
  createCacheManager,
  createRetryManager,
  createRequestManager,
  // Security
  createSecureStorage,
  createCredentialVault,
  createEncryptedCache,
  createTokenManager,
  backupSession,
  restoreSession,
  // Logger
  createLogger,
  // Media (usable without a session: detection, validation, format registry)
  createMediaPipeline,
  mediaFormats: mediaMime.listFormats,
  detectMedia: mediaDetect.sniff,
  validateMedia: mediaValidate.validateMedia,
  // Typed errors
  ...errors,
};
