'use strict';

/**
 * @module automation/commands
 * @description `kaisha automation …` and `kaisha backup gc …` command handler.
 *
 * This module is intentionally transport-free: it parses a text command, checks
 * authorisation, calls the automation manager / backup service and returns
 * `{ ok, reply, data }`. The bot application (KaishaBotV3 or anything else)
 * keeps owning its `kaisha` trigger and simply forwards the text here — no bot
 * code is duplicated inside the library.
 *
 * Authorisation: a command runs only when the caller is listed in `adminIDs`,
 * or when the host passes `isAdmin: true` for the message (for example after
 * resolving the sender's role itself).
 */

const { ValidationError } = require('../errors');

const USAGE = [
  'kaisha automation list|status',
  'kaisha automation on <name>|all',
  'kaisha automation off <name>|all',
  'kaisha automation history [name]',
  'kaisha backup gc [on|off|now|status|list|history|export|preview|restore]',
].join('\n');

/**
 * Parses a command string into a structured command.
 *
 * @param {string} text
 * @param {string} [prefix='kaisha']
 * @returns {{ scope: 'automation'|'backup', action: string, args: string[], raw: string }|null}
 */
function parseCommand(text, prefix = 'kaisha') {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(automation|backup)\\b\\s*(.*)$`, 'i');
  const match = pattern.exec(trimmed);
  if (!match) return null;

  const scope = match[1].toLowerCase();
  const args = match[2].trim() === '' ? [] : match[2].trim().split(/\s+/);
  let action = args.shift();

  if (scope === 'automation' && !action) action = 'data-love';
  if (scope === 'backup') {
    if (action && action.toLowerCase() === 'gc') {
      action = args.shift() || 'status';
    } else {
      action = action || 'status';
    }
  }

  return {
    scope,
    action: String(action).toLowerCase(),
    args,
    raw: trimmed,
  };
}

/**
 * @param {object} options
 * @param {object} options.manager           automation manager
 * @param {object} [options.backup]          backup service
 * @param {string[]} [options.adminIDs=[]]
 * @returns {(input: { text: string, senderID?: string, isAdmin?: boolean }) => Promise<{ok: boolean, reply: string, data?: any}>}
 */
function createCommandHandler({ manager, backup, adminIDs = [], prefix = 'kaisha' } = {}) {
  if (!manager || typeof manager.list !== 'function') {
    throw new ValidationError('createCommandHandler requires an automation manager', { field: 'manager' });
  }

  /**
   * @param {{ text: string, senderID?: string, isAdmin?: boolean }} input
   * @returns {Promise<{ok: boolean, reply: string, data?: any}>}
   */
  return async function handleCommand(input = {}) {
    const command = parseCommand(input.text, prefix);
    if (!command) return { ok: false, reply: 'Not an automation command.' };

    const allowed = input.isAdmin === true
      || (input.senderID != null && adminIDs.map(String).includes(String(input.senderID)));
    if (!allowed) {
      return { ok: false, reply: 'You are not authorised to manage automations.' };
    }

    try {
      if (command.scope === 'automation') return await runAutomationCommand(command, manager);
      return await runBackupCommand(command, manager, backup);
    } catch (err) {
      return { ok: false, reply: `Command failed: ${err.message}` };
    }
  };
}

/**
 * @param {object} command
 * @param {object} manager
 * @returns {Promise<{ok: boolean, reply: string, data?: any}>}
 */
async function runAutomationCommand(command, manager) {
  const { action, args } = command;

  if (action === 'list' || action === 'data-love') {
    const entries = manager.list();
    const groups = { messenger: [], group: [], account: [] };
    for (const entry of entries) {
      const mark = entry.available === false ? '⊘' : entry.enabled ? '✓' : '✗';
      groups[entry.group].push(`${mark} ${entry.name}`);
    }
    const lines = [
      'Automations (✓ on, ✗ off, ⊘ unavailable):',
      `Messenger: ${groups.messenger.join(', ') || '(none)'}`,
      `Group: ${groups.group.join(', ') || '(none)'}`,
      `Account: ${groups.account.join(', ') || '(none)'}`,
    ];
    return { ok: true, reply: lines.join('\n'), data: entries };
  }

  if (action === 'status') {
    const status = manager.status();
    return {
      ok: true,
      reply: `Automations: ${status.enabled}/${status.total} on (${status.available} available). `
        + `Listeners: ${status.listening}, jobs: ${status.jobCount}.`,
      data: status,
    };
  }

  if (action === 'on') {
    const target = args[0];
    if (!target) return { ok: false, reply: 'Usage: kaisha automation on <name>|all' };
    const result = manager.enable(target);
    return { ok: true, reply: `Enabled ${target}.`, data: result };
  }

  if (action === 'off') {
    const target = args[0];
    if (!target) return { ok: false, reply: 'Usage: kaisha automation off <name>|all' };
    const result = manager.disable(target);
    return { ok: true, reply: `Disabled ${target}.`, data: result };
  }

  if (action === 'history') {
    const entries = await manager.history({ name: args[0], limit: 10 });
    if (entries.length === 0) return { ok: true, reply: 'No execution history yet.', data: [] };
    const lines = entries.map((entry) => (
      `${entry.at} ${entry.automation} ${entry.event} → ${entry.status}${entry.error ? ` (${entry.error})` : ''}`
    ));
    return { ok: true, reply: lines.join('\n'), data: entries };
  }

  return { ok: false, reply: `Unknown automation command.\n${USAGE}` };
}

/**
 * @param {object} command
 * @param {object} manager
 * @param {object} [backup]
 * @returns {Promise<{ok: boolean, reply: string, data?: any}>}
 */
async function runBackupCommand(command, manager, backup) {
  if (!backup) return { ok: false, reply: 'Group backup is not available in this session.' };
  const { action, args } = command;

  if (action === 'on') {
    const groups = args.filter((value) => /^\d{6,}$/.test(value));
    const schedule = await backup.setSchedule({
      enabled: true,
      intervalMs: 3600000,
      groupIDs: groups.length > 0 ? groups : (await backup.getSchedule() || {}).groupIDs || [],
    });
    manager.enable('autogroupbackup', { groupIDs: schedule.groupIDs, notifyAdmins: true });
    return { ok: true, reply: `Backup schedule on for ${schedule.groupIDs.length} group(s).`, data: schedule };
  }

  if (action === 'off') {
    await backup.setSchedule({ ...(await backup.getSchedule() || {}), enabled: false });
    manager.disable('autogroupbackup');
    return { ok: true, reply: 'Backup schedule off.' };
  }

  if (action === 'now') {
    const schedule = await backup.getSchedule() || { groupIDs: [] };
    const groupIDs = args.filter((value) => /^\d{6,}$/.test(value));
    const targets = groupIDs.length > 0 ? groupIDs : schedule.groupIDs || [];
    if (targets.length === 0) {
      return { ok: false, reply: 'No groups configured. Usage: kaisha backup gc now <groupID…>' };
    }
    const results = [];
    for (const groupID of targets) {
      try {
        const record = await backup.createGroupBackup(String(groupID), { reason: 'command' });
        results.push({ groupID, backupID: record.backupID, status: record.status, members: record.memberCount });
      } catch (err) {
        results.push({ groupID, status: 'failed', error: err.message });
      }
    }
    const ok = results.every((result) => result.status !== 'failed');
    return {
      ok,
      reply: results.map((result) => (
        `${result.groupID}: ${result.status}${result.members != null ? ` (${result.members} members)` : ''}${result.error ? ` — ${result.error}` : ''}`
      )).join('\n'),
      data: results,
    };
  }

  if (action === 'status') {
    const schedule = await backup.getSchedule();
    const logs = await backup.getLogs({ limit: 3 });
    return {
      ok: true,
      reply: `Backup schedule: ${schedule && schedule.enabled ? 'on' : 'off'}, `
        + `${schedule ? schedule.intervalMs : 0} ms, groups: ${(schedule && schedule.groupIDs && schedule.groupIDs.join(', ')) || 'none'}.`,
      data: { schedule, logs },
    };
  }

  if (action === 'list') {
    const groups = await backup.listGroups();
    if (groups.length === 0) return { ok: true, reply: 'No backups stored.', data: [] };
    return {
      ok: true,
      reply: groups.map((group) => (
        `${group.groupID}${group.groupName ? ` (${group.groupName})` : ''}: ${group.backupCount} backup(s), last ${group.lastBackupAt || 'never'}`
      )).join('\n'),
      data: groups,
    };
  }

  if (action === 'history') {
    const groupID = args[0];
    if (!groupID) return { ok: false, reply: 'Usage: kaisha backup gc history <groupID>' };
    const history = await backup.getHistory(groupID, { limit: 10 });
    if (history.length === 0) return { ok: true, reply: 'No backups for that group.', data: [] };
    return {
      ok: true,
      reply: history.map((entry) => (
        `${entry.createdAt} ${entry.backupID} ${entry.status} (${entry.memberCount} members)`
      )).join('\n'),
      data: history,
    };
  }

  if (action === 'export') {
    const [target, format] = args;
    if (!target) return { ok: false, reply: 'Usage: kaisha backup gc export <groupID> [json|csv]' };
    const payload = await backup.exportBackup(target, { format: format === 'csv' ? 'csv' : 'json' });
    return { ok: true, reply: payload.slice(0, 3000), data: payload };
  }

  if (action === 'preview') {
    const target = args[0];
    if (!target) return { ok: false, reply: 'Usage: kaisha backup gc preview <backupID|groupID>' };
    // Accept a group id too: previewing the newest backup of a group is the
    // common case, and a missing backup must still be an explicit error.
    let plan;
    try {
      plan = await backup.previewRestore(target);
    } catch (err) {
      if (err && err.code === 'NOT_FOUND' && /^\d{6,}$/.test(target)) {
        const latest = await backup.getGroupBackup(target);
        if (!latest) return { ok: false, reply: `No backups stored for group ${target}.` };
        plan = await backup.previewRestore(latest.backupID);
      } else {
        throw err;
      }
    }
    return {
      ok: true,
      reply: `Backup ${plan.backupID}: ${plan.backupMemberCount} members stored, ${plan.liveMemberCount} live. `
        + `Missing: ${plan.missingMembers.length}, new: ${plan.newMembers.length}, info changes: ${plan.infoDiff.length}. `
        + 'Membership cannot be guaranteed on restore.',
      data: plan,
    };
  }

  if (action === 'restore') {
    const [target, ...flags] = args;
    if (!target) return { ok: false, reply: 'Usage: kaisha backup gc restore <backupID> [invite] [info]' };
    const result = await backup.restore(target, {
      inviteMissing: flags.includes('invite'),
      updateInfo: flags.includes('info'),
    });
    if (!result.applied) {
      return { ok: false, reply: `No changes applied: ${result.skippedReason || 'no flags given'}`, data: result };
    }
    return {
      ok: true,
      reply: `Restore attempted (${result.performed.length} action(s)). Membership restored: no — invites only.`,
      data: result,
    };
  }

  return { ok: false, reply: `Unknown backup command.\n${USAGE}` };
}

module.exports = {
  createCommandHandler,
  parseCommand,
  runAutomationCommand,
  runBackupCommand,
  USAGE,
};
