'use strict';

/**
 * @module automation/backup
 * @description Group backup service.
 *
 * A backup captures everything Facebook's web surface actually exposes:
 *
 * | Field                     | Source                          | Notes                                   |
 * |---------------------------|---------------------------------|-----------------------------------------|
 * | group id / name / url     | `groups.info`                   |                                         |
 * | description / privacy     | `groups.info`                   |                                         |
 * | member count              | `groups.info` (GraphQL/About)   | `memberCountSource` records where it came from |
 * | accessible member ids+names | `groups.members`              | one page, capped (`limit`, max 100)     |
 * | admins                    | —                               | **not exposed** → `null`, never guessed |
 * | moderators                | —                               | **not exposed** → `null`, never guessed |
 *
 * Consequence, stated in every record: the member list is a *page*, not the
 * whole group, and role information is unavailable. `restore()` therefore does
 * not claim to restore membership; it can only invite people the snapshot still
 * lists (Facebook may refuse) and optionally write back name/description.
 *
 * Records, member snapshots, membership history, schedules and execution logs
 * are persisted through the automation store, which uses the caller's MongoDB
 * collections when they are available and files/memory otherwise.
 */

const crypto = require('crypto');
const {
  ValidationError,
  NotFoundError,
  PermissionError,
} = require('../errors');

const BACKUP_COLLECTION = 'group_backups';
const INDEX_COLLECTION = 'group_backup_index';
const SCHEDULE_COLLECTION = 'group_backup_schedules';
const LOG_COLLECTION = 'group_backup_logs';

const LIMITATIONS = Object.freeze([
  'Member lists come from one page of Facebook\'s member search (max 100 per request); the snapshot is partial when the page is full.',
  'Facebook\'s web payload exposes no admin or moderator role flag for other people, so roles are stored as null rather than guessed.',
  'Restoring cannot re-add members who left, were removed, or blocked the group; only invites to still-listed members can be attempted.',
  'Group settings beyond name and description cannot be written back through the supported surface.',
]);

/** @param {string} value @returns {string} */
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

/** @param {unknown} value @returns {boolean} */
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * @param {object} options
 * @param {object} options.store automation store (`get`/`set`/`delete`/`list`)
 * @param {object} [options.groups] groups capability
 * @param {object} [options.logger]
 * @param {Function} [options.emit] event emitter callback `(name, payload)`
 * @param {Function} [options.now]
 * @param {number} [options.maxMembers=100]
 * @param {number} [options.retention=50] records kept per group
 * @returns {object} backup service
 */
function createBackupService(options = {}) {
  const { store, groups, logger, emit, now = () => Date.now() } = options;
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new ValidationError('createBackupService requires an automation store', { field: 'store' });
  }

  const maxMembers = Number.isInteger(options.maxMembers) ? options.maxMembers : 100;
  const retention = Number.isInteger(options.retention) ? options.retention : 50;
  const log = logger || { info() {}, warn() {}, error() {}, debug() {} };
  const notify = typeof emit === 'function' ? emit : () => {};

  /** @param {string} message @param {object} [meta] */
  function recordLog(message, meta = {}) {
    log.info(`backup: ${message}`);
    Promise.resolve(store.push(LOG_COLLECTION, { at: new Date(now()).toISOString(), message, ...meta }))
      .catch((err) => log.warn(`backup: could not persist log entry: ${err.message}`));
  }

  /**
   * Fetches the live group information and member page.
   *
   * @param {string} groupID
   * @param {{ limit?: number }} [opts]
   * @returns {Promise<{ info: object, members: object[], membersComplete: boolean }>}
   */
  async function capture(groupID, opts = {}) {
    if (!groups || typeof groups.info !== 'function') {
      throw new PermissionError('Group backup requires the groups capability, which is not enabled in this session');
    }
    const limit = Math.min(Number.isInteger(opts.limit) ? opts.limit : maxMembers, 100);

    const info = await groups.info(groupID);
    let members = [];
    let membersComplete = false;
    let membersError = null;
    try {
      const page = await groups.members(groupID, { limit });
      members = page.map((member) => ({
        userID: String(member.userID),
        name: member.name ?? null,
        url: member.url ?? null,
      }));
      membersComplete = members.length < limit;
    } catch (err) {
      membersError = err.message;
      log.warn(`backup: member page for ${groupID} failed: ${err.message}`);
    }

    return { info, members, membersComplete, membersError };
  }

  /**
   * @param {object} previous
   * @param {{ members: object[], info: object }} current
   * @returns {{ added: string[], removed: string[], infoChanged: string[] }}
   */
  function diff(previous, current) {
    const before = new Set((previous.members || []).map((member) =>member.userID));
    const afterSet = new Set(current.members.map((member) => member.userID));
    const added = [...afterSet].filter((id) => !before.has(id));
    const removed = [...before].filter((id) => !afterSet.has(id));
    const infoChanged = [];
    for (const field of ['name', 'description', 'privacy', 'discoverability', 'memberCount']) {
      const beforeValue = previous.info ? previous.info[field] : null;
      const afterValue = current.info ? current.info[field] : null;
      if (beforeValue !== afterValue) infoChanged.push(field);
    }
    return { added, removed, infoChanged };
  }

  /**
   * Creates a backup record. Identical consecutive snapshots are not written
   * twice (the previous record is returned with `deduplicated: true`).
   *
   * @param {string} groupID
   * @param {object} [opts={}]
   * @param {string} [opts.reason='manual']
   * @param {number} [opts.limit]
   * @returns {Promise<object>} record
   */
  async function createGroupBackup(groupID, opts = {}) {
    if (!isNonEmptyString(groupID)) throw new ValidationError('groupID must be a non-empty string', { field: 'groupID' });
    const id = String(groupID).trim();
    const reason = isNonEmptyString(opts.reason) ? opts.reason : 'manual';

    const current = await capture(id, opts);
    const checksum = digest({ info: current.info, members: current.members });

    const index = await store.get(INDEX_COLLECTION, id);
    const latest = index && index.latest ? await store.get(BACKUP_COLLECTION, index.latest) : null;

    if (latest && latest.checksum === checksum) {
      recordLog('snapshot unchanged; not duplicated', { groupID: id, backupID: latest.backupID });
      return { ...latest, deduplicated: true };
    }

    const changes = latest ? diff(latest, current) : { added: [], removed: [], infoChanged: [] };
    const createdAt = new Date(now()).toISOString();
    const record = {
      backupID: `${id}-${now()}-${checksum.slice(0, 8)}`,
      groupID: id,
      groupName: current.info.name ?? null,
      createdAt,
      reason,
      status: current.membersError ? 'partial' : (current.membersComplete ? 'complete' : 'partial'),
      info: {
        name: current.info.name ?? null,
        url: current.info.url ?? null,
        description: current.info.description ?? null,
        privacy: current.info.privacy ?? null,
        privacyDescription: current.info.privacyDescription ?? null,
        discoverability: current.info.discoverability ?? null,
        memberCount: current.info.memberCount ?? null,
        memberCountSource: current.info.memberCountSource ?? null,
      },
      members: current.members,
      memberCount: current.members.length,
      membersComplete: current.membersComplete,
      admins: null,
      moderators: null,
      roleSource: 'unavailable',
      previousBackupID: latest ? latest.backupID : null,
      changes,
      membersError: current.membersError,
      limitations: LIMITATIONS,
      checksum,
      schemaVersion: 1,
    };

    await store.set(BACKUP_COLLECTION, record.backupID, record);
    const history = index && Array.isArray(index.history) ? index.history : [];
    history.unshift({
      backupID: record.backupID,
      createdAt,
      reason,
      status: record.status,
      memberCount: record.memberCount,
      changes,
    });
    while (history.length > retention) {
      const evicted = history.pop();
      await store.delete(BACKUP_COLLECTION, evicted.backupID);
    }
    await store.set(INDEX_COLLECTION, id, { groupID: id, latest: record.backupID, history });

    recordLog('backup stored', { groupID: id, backupID: record.backupID, members: record.memberCount });
    notify('automation:backup', {
      groupID: id,
      backupID: record.backupID,
      status: record.status,
      memberCount: record.memberCount,
      changes,
    });
    return record;
  }

  /**
   * @param {string} groupID
   * @returns {Promise<object|null>} latest record
   */
  async function getGroupBackup(groupID) {
    if (!isNonEmptyString(groupID)) throw new ValidationError('groupID must be a non-empty string', { field: 'groupID' });
    const index = await store.get(INDEX_COLLECTION, String(groupID));
    if (!index || !index.latest) return null;
    return store.get(BACKUP_COLLECTION, index.latest);
  }

  /**
   * @param {string} groupID
   * @param {{ limit?: number }} [opts]
   * @returns {Promise<object[]>} history, newest first
   */
  async function getHistory(groupID, opts = {}) {
    if (!isNonEmptyString(groupID)) throw new ValidationError('groupID must be a non-empty string', { field: 'groupID' });
    const index = await store.get(INDEX_COLLECTION, String(groupID));
    const history = index && Array.isArray(index.history) ? index.history : [];
    return Number.isInteger(opts.limit) ? history.slice(0, opts.limit) : history;
  }

  /**
   * Lists every group that has at least one stored backup.
   *
   * @returns {Promise<Array<{ groupID: string, groupName: string|null, backupCount: number, lastBackupAt: string|null }>>}
   */
  async function listGroups() {
    const entries = await store.list(INDEX_COLLECTION);
    return entries
      .map((entry) => entry.value || entry)
      .filter((index) => index && index.groupID)
      .map((index) => ({
        groupID: String(index.groupID),
        groupName: index.history && index.history[0] ? (index.history[0].groupName || null) : null,
        backupCount: Array.isArray(index.history) ? index.history.length : 0,
        lastBackupAt: index.history && index.history[0] ? index.history[0].createdAt : null,
      }));
  }

  /**
   * Serialises one backup, or a group's whole history.
   *
   * @param {string} target groupID, or a backupID when `opts.byID` is true
   * @param {{ format?: 'json'|'csv', byID?: boolean }} [opts]
   * @returns {Promise<string>}
   */
  async function exportBackup(target, opts = {}) {
    const format = opts.format === 'csv' ? 'csv' : 'json';
    let payload;

    if (opts.byID) {
      const record = await store.get(BACKUP_COLLECTION, String(target));
      if (!record) throw new NotFoundError(`Unknown backup "${target}"`);
      payload = record;
    } else {
      const record = await getGroupBackup(target);
      if (!record) throw new NotFoundError(`No backup stored for group "${target}"`);
      const history = await getHistory(target);
      payload = { groupID: String(target), latest: record, history };
    }

    if (format === 'json') return JSON.stringify(payload, null, 2);

    const rows = [['userID', 'name', 'url'].join(',')];
    const members = Array.isArray(payload.members)
      ? payload.members
      : (payload.latest && Array.isArray(payload.latest.members) ? payload.latest.members : []);
    for (const member of members) {
      rows.push([member.userID, member.name ?? '', member.url ?? '']
        .map((value) => `"${String(value).replace(/"/g, '""')}"`)
        .join(','));
    }
    return rows.join('\n');
  }

  /**
   * Compares a stored backup with the live group and describes what could be
   * restored — nothing is changed.
   *
   * @param {string} backupID
   * @returns {Promise<object>} plan
   */
  async function previewRestore(backupID) {
    if (!isNonEmptyString(backupID)) throw new ValidationError('backupID must be a non-empty string', { field: 'backupID' });
    const record = await store.get(BACKUP_COLLECTION, String(backupID));
    if (!record) throw new NotFoundError(`Unknown backup "${backupID}"`);

    const current = await capture(record.groupID, { limit: maxMembers });
    const diffNow = diff(record, current);
    const restorableMembers = diffNow.removed;

    return {
      backupID: record.backupID,
      groupID: record.groupID,
      liveMemberCount: current.members.length,
      backupMemberCount: record.memberCount,
      missingMembers: restorableMembers,
      newMembers: diffNow.added,
      infoDiff: diffNow.infoChanged.map((field) => ({
        field,
        backup: record.info[field],
        live: current.info[field],
      })),
      actions: [
        {
          type: 'invite',
          available: restorableMembers.length > 0,
          userIDs: restorableMembers,
          note: 'Invites can be sent to members still listed in the snapshot; Facebook may reject users who left or blocked the group.',
        },
        {
          type: 'updateInfo',
          available: diffNow.infoChanged.some((field) => field === 'name' || field === 'description'),
          note: 'Only name and description can be written back.',
        },
      ],
      limitations: LIMITATIONS,
      applied: false,
    };
  }

  /**
   * Applies the safe subset of a restore. Membership is never asserted as
   * restored: invites are attempted and reported individually.
   *
   * @param {string} backupID
   * @param {{ inviteMissing?: boolean, updateInfo?: boolean }} [opts]
   * @returns {Promise<object>}
   */
  async function restore(backupID, opts = {}) {
    const plan = await previewRestore(backupID);

    if (!opts.inviteMissing && !opts.updateInfo) {
      return {
        ...plan,
        applied: false,
        skippedReason: 'restore requires inviteMissing and/or updateInfo to be enabled',
      };
    }
    if (!groups) {
      throw new PermissionError('Restore requires the groups capability, which is not enabled in this session');
    }

    const performed = [];
    const record = await store.get(BACKUP_COLLECTION, plan.backupID);

    if (opts.inviteMissing && plan.missingMembers.length > 0) {
      const chunks = [];
      for (let i = 0; i < plan.missingMembers.length; i += 100) {
        chunks.push(plan.missingMembers.slice(i, i + 100));
      }
      for (const chunk of chunks) {
        try {
          const result = await groups.invite(plan.groupID, chunk);
          performed.push({ type: 'invite', userIDs: chunk, invited: result.invited, permissionVerified: result.permissionVerified });
        } catch (err) {
          performed.push({ type: 'invite', userIDs: chunk, error: err.message });
        }
      }
    }

    if (opts.updateInfo) {
      const settings = {};
      for (const change of plan.infoDiff) {
        if (change.field === 'name' && change.backup != null) settings.name = change.backup;
        if (change.field === 'description' && change.backup != null) settings.description = change.backup;
      }
      if (Object.keys(settings).length > 0) {
        try {
          const result = await groups.updateInfo(plan.groupID, settings);
          performed.push({ type: 'updateInfo', fields: Object.keys(settings), permissionVerified: result.permissionVerified });
        } catch (err) {
          performed.push({ type: 'updateInfo', error: err.message });
        }
      }
    }

    recordLog('restore attempted', { groupID: plan.groupID, backupID: plan.backupID, performed });
    return {
      ...plan,
      restoredFrom: record ? record.backupID : plan.backupID,
      applied: true,
      performed,
      membershipRestored: false,
      note: 'Invites were attempted; re-adding members is not guaranteed and no membership change is claimed.',
    };
  }

  /**
   * Removes records beyond the retention window and returns a summary.
   *
   * @param {{ keep?: number }} [opts]
   * @returns {Promise<{ groups: number, removed: number }>}
   */
  async function gc(opts = {}) {
    const keep = Number.isInteger(opts.keep) ? opts.keep : retention;
    const entries = await store.list(INDEX_COLLECTION);
    let removed = 0;
    for (const entry of entries) {
      const index = entry.value || entry;
      const history = Array.isArray(index.history) ? [...index.history] : [];
      while (history.length > keep) {
        const evicted = history.pop();
        await store.delete(BACKUP_COLLECTION, evicted.backupID);
        removed += 1;
      }
      if (history.length !== (index.history || []).length) {
        await store.set(INDEX_COLLECTION, index.groupID, {
          groupID: index.groupID,
          latest: history.length > 0 ? history[0].backupID : null,
          history,
        });
      }
    }
    recordLog('garbage collection finished', { removed, keep });
    return { groups: entries.length, removed };
  }

  /**
   * Stores the schedule configuration used by the backup automations.
   *
   * @param {{ enabled?: boolean, intervalMs?: number, groupIDs?: string[], notifyAdmins?: boolean }} schedule
   * @returns {Promise<object>}
   */
  async function setSchedule(schedule = {}) {
    if (schedule.intervalMs != null && (!Number.isInteger(schedule.intervalMs) || schedule.intervalMs < 60000)) {
      throw new ValidationError('intervalMs must be an integer of at least 60000', { field: 'intervalMs' });
    }
    if (schedule.groupIDs != null && !Array.isArray(schedule.groupIDs)) {
      throw new ValidationError('groupIDs must be an array', { field: 'groupIDs' });
    }
    const value = {
      enabled: Boolean(schedule.enabled),
      intervalMs: schedule.intervalMs ?? 3600000,
      groupIDs: (schedule.groupIDs || []).map(String),
      notifyAdmins: schedule.notifyAdmins !== false,
      updatedAt: new Date(now()).toISOString(),
    };
    await store.set(SCHEDULE_COLLECTION, 'default', value);
    return value;
  }

  /** @returns {Promise<object|null>} */
  async function getSchedule() {
    return store.get(SCHEDULE_COLLECTION, 'default');
  }

  /** @param {{ limit?: number }} [opts] @returns {Promise<object[]>} */
  async function getLogs(opts = {}) {
    const entries = await store.list(LOG_COLLECTION);
    const sorted = entries
      .map((entry) => entry.value || entry)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return Number.isInteger(opts.limit) ? sorted.slice(0, opts.limit) : sorted;
  }

  return {
    createGroupBackup,
    getGroupBackup,
    getHistory,
    listGroups,
    exportBackup,
    // `export` is an alias so the documented `api.backup.export(...)` name works.
    export: exportBackup,
    previewRestore,
    restore,
    gc,
    setSchedule,
    getSchedule,
    getLogs,
    capture,
    LIMITATIONS,
    collections: Object.freeze({
      BACKUP_COLLECTION,
      INDEX_COLLECTION,
      SCHEDULE_COLLECTION,
      LOG_COLLECTION,
    }),
  };
}

module.exports = {
  createBackupService,
  LIMITATIONS,
  BACKUP_COLLECTION,
  INDEX_COLLECTION,
  SCHEDULE_COLLECTION,
  LOG_COLLECTION,
  digest,
};
