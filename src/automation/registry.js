'use strict';

/**
 * @module automation/registry
 * @description Definitions for every automation Kaisha FCA exposes.
 *
 * Each definition declares:
 * - `name`        stable identifier used by the API and commands;
 * - `group`       `messenger` | `group` | `account`;
 * - `description` what it does, in one line;
 * - `available`   `false` when Facebook exposes no way to implement it — such
 *                 entries carry `unavailableReason` and can never be enabled;
 * - `defaults`    configuration;
 * - `events`      client events the automation subscribes to (event-driven);
 * - `schedule`    `{ intervalMs }` for scheduler-driven automations;
 * - `handler`     `(ctx, event) => Promise<any>`;
 * - `scheduledHandler` `(ctx) => Promise<any>`.
 *
 * `ctx` carries `{ config, api, client, groups, backup, logger, notify, emit,
 * state, store, now }`. Handlers act through the public API only: no handler
 * touches Facebook directly, so the event system stays the single source of
 * truth.
 *
 * Everything is OFF by default — enabling is always an explicit action.
 */

const { NotSupportedError } = require('../errors');

/** @param {unknown} value @returns {boolean} */
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * Renders a template with `{placeholders}`.
 *
 * @param {string} template
 * @param {Record<string, string|number>} values
 * @returns {string}
 */
function renderTemplate(template, values) {
  if (typeof template !== 'string') return '';
  return template.replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
  ));
}

/**
 * True when the message was written by the logged-in account (never answer
 * yourself).
 *
 * @param {object} ctx
 * @param {object} event
 * @returns {boolean}
 */
function isSelfMessage(ctx, event) {
  const selfID = ctx.sessionUserID;
  if (!selfID || !event) return false;
  return String(event.senderID || event.authorID || '') === String(selfID);
}

/**
 * True when the event belongs to a group thread.
 *
 * @param {object} event
 * @returns {boolean}
 */
function isGroupEvent(event) {
  if (!event) return false;
  if (event.isGroup === true) return true;
  if (event.isGroup === false) return false;
  return Boolean(event.participantIDs && event.participantIDs.length > 2);
}

/**
 * Matches a message body against keyword configuration.
 *
 * @param {string} body
 * @param {string[]} keywords
 * @returns {string[]} matched keywords
 */
function matchKeywords(body, keywords) {
  if (!isNonEmptyString(body) || !Array.isArray(keywords) || keywords.length === 0) return [];
  const haystack = body.toLowerCase();
  return keywords
    .filter((keyword) => isNonEmptyString(keyword))
    .filter((keyword) => haystack.includes(keyword.toLowerCase()));
}

/**
 * Builds an event automation definition.
 *
 * @param {object} definition
 * @returns {object}
 */
function eventAutomation(definition) {
  return {
    available: true,
    events: definition.events,
    schedule: null,
    defaultConfig: definition.defaults || {},
    handler: definition.handler,
    ...definition,
  };
}

/**
 * Builds a scheduled automation definition.
 *
 * @param {object} definition
 * @returns {object}
 */
function scheduledAutomation(definition) {
  if (!definition.schedule || !Number.isInteger(definition.schedule.intervalMs)) {
    throw new TypeError(`${definition.name}: scheduled automations need { schedule: { intervalMs } }`);
  }
  return { available: true, events: [], defaultConfig: definition.defaults || {}, ...definition };
}

/** @type {readonly object[]} */
const DEFINITIONS = Object.freeze([
  // ─── Messenger ────────────────────────────────────────────────────────────
  eventAutomation({
    name: 'autoreply',
    group: 'messenger',
    description: 'Answers messages that match configured rules, as a reply to the triggering message.',
    events: ['message'],
    defaults: { rules: [], reply: '', cooldownMs: 3000, ignoreGroups: false },
    dedupe: (event) => event.messageID,
    async handler(ctx, event) {
      const { config } = ctx;
      if (isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (config.ignoreGroups && isGroupEvent(event)) return { skipped: 'group' };
      if (!isNonEmptyString(event.body)) return { skipped: 'empty-body' };

      const rule = (config.rules || []).find((candidate) => (
        candidate && isNonEmptyString(candidate.match)
        && event.body.toLowerCase().includes(String(candidate.match).toLowerCase())
      ));
      const replyText = rule ? rule.reply : config.reply;
      if (!isNonEmptyString(replyText)) return { skipped: 'no-match' };

      const lastKey = `autoreply:${event.threadID}`;
      const last = ctx.state.get(lastKey) || 0;
      if (config.cooldownMs && ctx.now() - last < config.cooldownMs) return { skipped: 'cooldown' };
      ctx.state.set(lastKey, ctx.now());

      const reply = renderTemplate(replyText, {
        name: event.senderName || '',
        thread: event.threadID || '',
        message: event.body || '',
      });
      await ctx.api.replyMessage(event.threadID, reply, event.messageID);
      ctx.emit('automation:reply', { automation: 'autoreply', threadID: event.threadID, reply });
      return { replied: true };
    },
  }),

  eventAutomation({
    name: 'autowelcome',
    group: 'messenger',
    description: 'Greets participants who join a group conversation.',
    events: ['participant:join'],
    defaults: { message: 'Welcome {name}! 👋', sendToThread: true },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const text = renderTemplate(ctx.config.message, {
        name: event.senderName || event.addedName || '',
        thread: event.threadID || '',
      });
      await ctx.api.sendMessage(event.threadID, text);
      return { welcomed: true };
    },
  }),

  eventAutomation({
    name: 'autogoodbye',
    group: 'messenger',
    description: 'Says goodbye when a participant leaves a group conversation.',
    events: ['participant:leave'],
    defaults: { message: 'Goodbye {name}.' },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const text = renderTemplate(ctx.config.message, {
        name: event.senderName || event.removedName || '',
        thread: event.threadID || '',
      });
      await ctx.api.sendMessage(event.threadID, text);
      return { farewellSent: true };
    },
  }),

  eventAutomation({
    name: 'autogreeting',
    group: 'messenger',
    description: 'Sends a one-time greeting the first time each user writes in a thread.',
    events: ['message'],
    defaults: { message: 'Hi {name}, nice to meet you!', memoryLimit: 5000 },
    async handler(ctx, event) {
      if (isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (!isNonEmptyString(event.threadID) || !isNonEmptyString(event.senderID)) return { skipped: 'no-sender' };
      const key = `autogreeting:${event.threadID}:${event.senderID}`;
      if (ctx.state.get(key)) return { skipped: 'already-greeted' };
      ctx.state.set(key, ctx.now());
      const text = renderTemplate(ctx.config.message, { name: event.senderName || '', thread: event.threadID });
      await ctx.api.sendMessage(event.threadID, text);
      return { greeted: true };
    },
  }),

  eventAutomation({
    name: 'autoread',
    group: 'messenger',
    description: 'Marks incoming threads as read as messages arrive.',
    events: ['message'],
    defaults: { ignoreGroups: false },
    async handler(ctx, event) {
      if (isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (ctx.config.ignoreGroups && isGroupEvent(event)) return { skipped: 'group' };
      await ctx.api.markAsRead(event.threadID);
      return { read: true };
    },
  }),

  eventAutomation({
    name: 'autounsenddetection',
    group: 'messenger',
    description: 'Reports messages that the sender unsent after they were delivered.',
    events: ['message:unsend'],
    defaults: { includeBody: false },
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autounsenddetection',
        level: 'info',
        threadID: event.threadID,
        title: 'Message unsent',
        body: `A message was unsent in thread ${event.threadID}`,
        data: ctx.config.includeBody ? { body: event.body ?? null, messageID: event.messageID ?? null } : { messageID: event.messageID ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autoreactiondetection',
    group: 'messenger',
    description: 'Reports reactions added to or removed from messages.',
    events: ['message:react'],
    defaults: { ignoreSelf: true },
    async handler(ctx, event) {
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      ctx.notify({
        automation: 'autoreactiondetection',
        level: 'info',
        threadID: event.threadID,
        title: 'Reaction detected',
        body: `${event.senderName || event.senderID || 'someone'} reacted with ${event.reaction || 'REMOVED'}`,
        data: { messageID: event.messageID ?? null, reaction: event.reaction ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autotyping',
    group: 'messenger',
    description: 'Shows a typing indicator briefly in threads that receive a message.',
    events: ['message'],
    defaults: { durationMs: 3000, ignoreGroups: false, ignoreSelf: true },
    async handler(ctx, event) {
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (ctx.config.ignoreGroups && isGroupEvent(event)) return { skipped: 'group' };
      await ctx.api.startTyping(event.threadID, isGroupEvent(event));
      const timer = setTimeout(() => {
        Promise.resolve(ctx.api.stopTyping(event.threadID, isGroupEvent(event))).catch((err) => {
          ctx.logger.warn(`autotyping: stop failed: ${err.message}`);
        });
      }, ctx.config.durationMs);
      if (typeof timer.unref === 'function') timer.unref();
      return { typing: true };
    },
  }),

  {
    name: 'autopresence',
    group: 'messenger',
    description: 'Publishes the account\'s own "active now" presence.',
    available: false,
    unavailableReason:
      'Facebook only publishes presence through its gateway websocket, which this library does not implement. '
      + 'Incoming presence events are available (`presence` event) and are handled by autopresencemonitoring.',
    defaultConfig: {},
    events: [],
    schedule: null,
  },

  eventAutomation({
    name: 'autokeyworddetection',
    group: 'messenger',
    description: 'Detects configured keywords in messages and emits an event for each match.',
    events: ['message'],
    defaults: { keywords: [], caseSensitive: false, includeGroups: true },
    async handler(ctx, event) {
      if (isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (!ctx.config.includeGroups && isGroupEvent(event)) return { skipped: 'group' };
      const matched = matchKeywords(event.body, ctx.config.keywords);
      if (matched.length === 0) return { skipped: 'no-keyword' };
      ctx.emit('automation:keyword', {
        automation: 'autokeyworddetection',
        threadID: event.threadID,
        messageID: event.messageID,
        keywords: matched,
      });
      return { matched };
    },
  }),

  eventAutomation({
    name: 'automessagenotification',
    group: 'messenger',
    description: 'Raises a notification for every incoming message.',
    events: ['message'],
    defaults: { ignoreGroups: false, ignoreSelf: true, previewLength: 120 },
    async handler(ctx, event) {
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      if (ctx.config.ignoreGroups && isGroupEvent(event)) return { skipped: 'group' };
      const preview = isNonEmptyString(event.body)
        ? event.body.slice(0, ctx.config.previewLength)
        : '(no text)';
      ctx.notify({
        automation: 'automessagenotification',
        level: 'info',
        threadID: event.threadID,
        title: `New message from ${event.senderName || event.senderID || 'unknown'}`,
        body: preview,
        data: { messageID: event.messageID ?? null },
      });
      return { notified: true };
    },
  }),

  eventAutomation({
    name: 'autoattachmentdetection',
    group: 'messenger',
    description: 'Reports messages that carry attachments.',
    events: ['message'],
    defaults: { ignoreSelf: true },
    async handler(ctx, event) {
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      const attachments = Array.isArray(event.attachments) ? event.attachments : [];
      if (attachments.length === 0) return { skipped: 'no-attachments' };
      ctx.notify({
        automation: 'autoattachmentdetection',
        level: 'info',
        threadID: event.threadID,
        title: 'Attachment received',
        body: `${attachments.length} attachment(s) in thread ${event.threadID}`,
        data: { types: attachments.map((a) => a.type || 'unknown') },
      });
      return { reported: attachments.length };
    },
  }),

  eventAutomation({
    name: 'automedianotification',
    group: 'messenger',
    description: 'Reports incoming images, videos and audio separately from generic attachments.',
    events: ['message'],
    defaults: { ignoreSelf: true },
    async handler(ctx, event) {
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      const media = (Array.isArray(event.attachments) ? event.attachments : [])
        .filter((attachment) => ['image', 'video', 'audio'].includes(attachment.type));
      if (media.length === 0) return { skipped: 'no-media' };
      ctx.notify({
        automation: 'automedianotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Media received',
        body: media.map((m) => m.type).join(', '),
        data: { count: media.length },
      });
      return { reported: media.length };
    },
  }),

  eventAutomation({
    name: 'autogroupnotification',
    group: 'messenger',
    description: 'Reports every message that arrives in a group conversation.',
    events: ['message'],
    defaults: { ignoreSelf: true },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      ctx.notify({
        automation: 'autogroupnotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Group message',
        body: isNonEmptyString(event.body) ? event.body.slice(0, 120) : '(no text)',
        data: { senderID: event.senderID ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autonicknamenotification',
    group: 'messenger',
    description: 'Reports nickname changes in conversations.',
    events: ['nickname:change'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autonicknamenotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Nickname changed',
        body: `Nickname changed in thread ${event.threadID}`,
        data: { userID: event.senderID ?? null, nickname: event.nickname ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autogroupnamenotification',
    group: 'messenger',
    description: 'Reports changes to a conversation\'s name.',
    events: ['group:name'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autogroupnamenotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Group name changed',
        body: `The conversation is now called "${event.name ?? event.newName ?? '(unknown)'}"`,
        data: { name: event.name ?? event.newName ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autoparticipantnotification',
    group: 'messenger',
    description: 'Reports participants joining and leaving conversations.',
    events: ['participant:join', 'participant:leave'],
    defaults: {},
    async handler(ctx, event) {
      const joined = event.type === 'participant:join';
      ctx.notify({
        automation: 'autoparticipantnotification',
        level: 'info',
        threadID: event.threadID,
        title: joined ? 'Participant joined' : 'Participant left',
        body: `${event.senderName || event.senderID || 'A participant'} ${joined ? 'joined' : 'left'} ${event.threadID}`,
        data: { senderID: event.senderID ?? null },
      });
      return { reported: true };
    },
  }),

  scheduledAutomation({
    name: 'automessagemonitoring',
    group: 'messenger',
    description: 'Counts messages per interval and reports throughput to administrators.',
    schedule: { intervalMs: 300000 },
    defaults: { reportEveryRuns: 1 },
    async handler(ctx, event) {
      ctx.state.set('automessagemonitoring:count', (ctx.state.get('automessagemonitoring:count') || 0) + 1);
      if (!isNonEmptyString(event.threadID)) return { counted: false };
      const perThread = ctx.state.get(`automessagemonitoring:thread:${event.threadID}`) || 0;
      ctx.state.set(`automessagemonitoring:thread:${event.threadID}`, perThread + 1);
      return { counted: true };
    },
    events: ['message'],
    async scheduledHandler(ctx) {
      const total = ctx.state.get('automessagemonitoring:count') || 0;
      ctx.state.set('automessagemonitoring:count', 0);
      if (total > 0) {
        ctx.notify({
          automation: 'automessagemonitoring',
          level: 'info',
          title: 'Message volume',
          body: `${total} message(s) observed since the last report`,
          data: { total },
        });
      }
      return { reported: total };
    },
  }),

  {
    name: 'autodeliverymonitoring',
    group: 'messenger',
    description: 'Reports per-message delivery receipts.',
    available: false,
    unavailableReason:
      'Facebook\'s MQTT sync stream exposes read receipts (`message:seen`) but no per-message delivery '
      + 'receipts; this library will not fabricate them. Use autoreadmonitoring for read receipts.',
    defaultConfig: {},
    events: [],
    schedule: null,
  },

  eventAutomation({
    name: 'autoreadmonitoring',
    group: 'messenger',
    description: 'Aggregates read receipts (seen events) per thread.',
    events: ['message:seen'],
    defaults: {},
    async handler(ctx, event) {
      const key = `autoreadmonitoring:${event.threadID}`;
      const count = (ctx.state.get(key) || 0) + 1;
      ctx.state.set(key, count);
      ctx.emit('automation:read-receipt', {
        automation: 'autoreadmonitoring',
        threadID: event.threadID,
        count,
        readerID: event.senderID ?? null,
      });
      return { count };
    },
  }),

  // ─── Groups ───────────────────────────────────────────────────────────────
  eventAutomation({
    name: 'autowelcomemember',
    group: 'group',
    description: 'Welcomes new members of a group conversation (group threads only).',
    events: ['participant:join'],
    defaults: { message: 'Welcome to the group, {name}!', requireGroup: true },
    async handler(ctx, event) {
      if (ctx.config.requireGroup && !isGroupEvent(event)) return { skipped: 'not-a-group' };
      const text = renderTemplate(ctx.config.message, { name: event.senderName || '', thread: event.threadID });
      await ctx.api.sendMessage(event.threadID, text);
      return { welcomed: true };
    },
  }),

  eventAutomation({
    name: 'autogoodbyemember',
    group: 'group',
    description: 'Says goodbye when a member leaves a group conversation.',
    events: ['participant:leave'],
    defaults: { message: '{name} has left the group.' },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const text = renderTemplate(ctx.config.message, { name: event.senderName || '', thread: event.threadID });
      await ctx.api.sendMessage(event.threadID, text);
      return { farewellSent: true };
    },
  }),

  eventAutomation({
    name: 'autogroupactivitynotification',
    group: 'group',
    description: 'Reports group-conversation activity levels per thread.',
    events: ['message'],
    defaults: { threshold: 25 },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const key = `autogroupactivitynotification:${event.threadID}`;
      const count = (ctx.state.get(key) || 0) + 1;
      ctx.state.set(key, count);
      if (count % ctx.config.threshold !== 0) return { counted: count };
      ctx.notify({
        automation: 'autogroupactivitynotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Group activity',
        body: `${count} messages observed in ${event.threadID}`,
        data: { count },
      });
      return { reported: count };
    },
  }),

  eventAutomation({
    name: 'autogroupchangenotification',
    group: 'group',
    description: 'Reports group metadata changes (name, photo, emoji, theme).',
    events: ['group:name', 'group:photo', 'group:emoji', 'theme:change'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autogroupchangenotification',
        level: 'info',
        threadID: event.threadID,
        title: `Group ${event.type} change`,
        body: `Change of type ${event.type} detected in ${event.threadID}`,
        data: { type: event.type },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autoadminchangenotification',
    group: 'group',
    description: 'Reports administrators being promoted or demoted.',
    events: ['admin:promote', 'admin:demote'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autoadminchangenotification',
        level: 'warning',
        threadID: event.threadID,
        title: event.type === 'admin:promote' ? 'Administrator added' : 'Administrator removed',
        body: `${event.senderName || event.senderID || 'A member'} ${event.type === 'admin:promote' ? 'became' : 'is no longer'} an administrator of ${event.threadID}`,
        data: { senderID: event.senderID ?? null },
      });
      return { reported: true };
    },
  }),

  {
    name: 'automoderatorchangenotification',
    group: 'group',
    description: 'Reports moderator changes in a Facebook Group.',
    available: false,
    unavailableReason:
      'Facebook\'s web payload exposes no moderator flag and no moderator-change event; only admin '
      + 'promotions/demotions are observable (autoadminchangenotification).',
    defaultConfig: {},
    events: [],
    schedule: null,
  },

  eventAutomation({
    name: 'autokeywordalert',
    group: 'group',
    description: 'Raises an alert when a configured keyword appears in a group conversation.',
    events: ['message'],
    defaults: { keywords: [], alertLevel: 'warning' },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const matched = matchKeywords(event.body, ctx.config.keywords);
      if (matched.length === 0) return { skipped: 'no-keyword' };
      ctx.notify({
        automation: 'autokeywordalert',
        level: ctx.config.alertLevel,
        threadID: event.threadID,
        title: 'Keyword alert',
        body: `Matched: ${matched.join(', ')}`,
        data: { keywords: matched, messageID: event.messageID ?? null },
      });
      return { matched };
    },
  }),

  scheduledAutomation({
    name: 'autogrouprulesnotification',
    group: 'group',
    description: 'Fetches group rules on a schedule and reports changes to administrators.',
    schedule: { intervalMs: 21600000 },
    defaults: { groupIDs: [] },
    async scheduledHandler(ctx) {
      if (!ctx.groups) return { skipped: 'groups-api-unavailable' };
      const groupIDs = Array.isArray(ctx.config.groupIDs) ? ctx.config.groupIDs : [];
      const changes = [];
      for (const groupID of groupIDs) {
        try {
          const rules = await ctx.groups.rules(String(groupID));
          const signature = JSON.stringify(rules.map((rule) => [rule.ruleID, rule.title, rule.description]));
          const key = `rules:${groupID}`;
          const previous = ctx.state.get(key);
          if (previous && previous !== signature) {
            changes.push({ groupID: String(groupID), count: rules.length });
          }
          ctx.state.set(key, signature);
        } catch (err) {
          ctx.logger.warn(`autogrouprulesnotification: ${groupID} failed: ${err.message}`);
        }
      }
      if (changes.length > 0) {
        ctx.notify({
          automation: 'autogrouprulesnotification',
          level: 'info',
          title: 'Group rules changed',
          body: changes.map((change) => `group ${change.groupID}`).join(', '),
          data: { changes },
        });
      }
      return { checked: groupIDs.length, changes: changes.length };
    },
  }),

  eventAutomation({
    name: 'autogroupmessagenotification',
    group: 'group',
    description: 'Reports every message in a group conversation to administrators.',
    events: ['message'],
    defaults: { ignoreSelf: true },
    async handler(ctx, event) {
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      if (ctx.config.ignoreSelf && isSelfMessage(ctx, event)) return { skipped: 'self' };
      ctx.notify({
        automation: 'autogroupmessagenotification',
        level: 'info',
        threadID: event.threadID,
        title: 'Group message',
        body: `${event.senderName || event.senderID || 'someone'}: ${isNonEmptyString(event.body) ? event.body.slice(0, 100) : '(no text)'}`,
        data: { messageID: event.messageID ?? null },
      });
      return { reported: true };
    },
  }),

  scheduledAutomation({
    name: 'autogroupmembermonitoring',
    group: 'group',
    description: 'Polls group membership and reports additions and removals.',
    schedule: { intervalMs: 900000 },
    defaults: { groupIDs: [], limit: 100 },
    async scheduledHandler(ctx) {
      if (!ctx.groups) return { skipped: 'groups-api-unavailable' };
      const groupIDs = Array.isArray(ctx.config.groupIDs) ? ctx.config.groupIDs : [];
      const results = [];
      for (const groupID of groupIDs) {
        try {
          const members = await ctx.groups.members(String(groupID), { limit: ctx.config.limit });
          const current = new Set(members.map((member) => member.userID));
          const key = `members:${groupID}`;
          const previous = ctx.state.get(key);
          if (previous) {
            const before = new Set(previous);
            const added = [...current].filter((id) => !before.has(id));
            const removed = [...before].filter((id) => !current.has(id));
            if (added.length > 0 || removed.length > 0) {
              ctx.notify({
                automation: 'autogroupmembermonitoring',
                level: 'info',
                title: 'Group membership changed',
                body: `group ${groupID}: +${added.length} / -${removed.length}`,
                data: { groupID: String(groupID), added, removed },
              });
            }
            results.push({ groupID: String(groupID), added: added.length, removed: removed.length });
          }
          ctx.state.set(key, [...current]);
        } catch (err) {
          ctx.logger.warn(`autogroupmembermonitoring: ${groupID} failed: ${err.message}`);
        }
      }
      return { checked: groupIDs.length, results };
    },
  }),

  scheduledAutomation({
    name: 'autogroupbackup',
    group: 'group',
    description: 'Takes scheduled backups of the group information and member snapshot.',
    schedule: { intervalMs: 3600000 },
    defaults: { groupIDs: [], notifyAdmins: true },
    async scheduledHandler(ctx) {
      if (!ctx.backup) return { skipped: 'backup-unavailable' };
      const groupIDs = Array.isArray(ctx.config.groupIDs) ? ctx.config.groupIDs : [];
      const backups = [];
      for (const groupID of groupIDs) {
        try {
          const record = await ctx.backup.createGroupBackup(String(groupID));
          backups.push({ groupID: String(groupID), backupID: record.backupID, status: record.status });
        } catch (err) {
          ctx.logger.warn(`autogroupbackup: ${groupID} failed: ${err.message}`);
          backups.push({ groupID: String(groupID), status: 'failed', error: err.message });
        }
      }
      if (ctx.config.notifyAdmins && backups.length > 0) {
        ctx.notify({
          automation: 'autogroupbackup',
          level: backups.every((b) => b.status === 'complete') ? 'info' : 'warning',
          title: 'Group backup finished',
          body: backups.map((b) => `${b.groupID}: ${b.status}`).join(', '),
          data: { backups },
        });
      }
      return { backups };
    },
  }),

  eventAutomation({
    name: 'autogroupmemberchangebackup',
    group: 'group',
    description: 'Takes a backup immediately after a membership change is observed.',
    events: ['participant:join', 'participant:leave'],
    defaults: { numericGroupIDsOnly: true },
    async handler(ctx, event) {
      if (!ctx.backup) return { skipped: 'backup-unavailable' };
      if (!isGroupEvent(event)) return { skipped: 'not-a-group' };
      const groupID = String(event.threadID || '');
      if (ctx.config.numericGroupIDsOnly && !/^\d{6,}$/.test(groupID)) return { skipped: 'not-a-group-id' };
      const record = await ctx.backup.createGroupBackup(groupID, { reason: event.type });
      return { backupID: record.backupID, status: record.status };
    },
  }),

  scheduledAutomation({
    name: 'autogroupsettingsbackup',
    group: 'group',
    description: 'Snapshots the group information Facebook exposes (name, description, privacy, counts).',
    schedule: { intervalMs: 86400000 },
    defaults: { groupIDs: [] },
    async scheduledHandler(ctx) {
      if (!ctx.groups) return { skipped: 'groups-api-unavailable' };
      const groupIDs = Array.isArray(ctx.config.groupIDs) ? ctx.config.groupIDs : [];
      const written = [];
      for (const groupID of groupIDs) {
        try {
          const info = await ctx.groups.info(String(groupID));
          const snapshot = {
            groupID: String(groupID),
            name: info.name,
            description: info.description,
            privacy: info.privacy,
            discoverability: info.discoverability,
            memberCount: info.memberCount,
            capturedAt: new Date().toISOString(),
            limitations: ['Settings beyond name/description/discoverability are not exposed on the web surface'],
          };
          await ctx.store.set('group_settings_snapshots', String(groupID), snapshot);
          written.push(snapshot);
        } catch (err) {
          ctx.logger.warn(`autogroupsettingsbackup: ${groupID} failed: ${err.message}`);
        }
      }
      return { saved: written.length };
    },
  }),

  eventAutomation({
    name: 'autogroupbackupnotification',
    group: 'group',
    description: 'Notifies administrators when a backup completes or fails.',
    events: ['automation:backup'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'autogroupbackupnotification',
        level: event.status === 'complete' ? 'info' : 'warning',
        title: `Backup ${event.status}`,
        body: `Group ${event.groupID}: ${event.status} (${event.memberCount ?? 0} members)`,
        data: { backupID: event.backupID ?? null, groupID: event.groupID ?? null },
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'automoderation',
    group: 'group',
    description: 'Applies configured moderation rules (delete, remove member, notify) with authorized actions only.',
    events: ['message'],
    defaults: {
      rules: [],
      authorizedActions: [],
      adminIDs: [],
      dryRun: true,
    },
    async handler(ctx, event) {
      if (isSelfMessage(ctx, event)) return { skipped: 'self' };
      const { evaluate } = require('./moderation');
      const actions = evaluate({
        rules: ctx.config.rules,
        event,
        authorizedActions: ctx.config.authorizedActions,
      });
      if (actions.length === 0) return { skipped: 'no-rule-match' };

      const performed = [];
      for (const action of actions) {
        if (ctx.config.dryRun) {
          performed.push({ ...action, performed: false, reason: 'dry-run' });
          continue;
        }
        try {
          if (action.type === 'delete' && isNonEmptyString(event.messageID)) {
            await ctx.api.unsendMessage(event.messageID);
            performed.push({ ...action, performed: true });
          } else if (action.type === 'removeMember' && isNonEmptyString(event.threadID) && isNonEmptyString(event.senderID)) {
            const gate = Array.isArray(ctx.config.adminIDs) && ctx.config.adminIDs.length > 0
              ? ctx.config.adminIDs.includes(String(event.senderID)) ? 'target-is-admin' : 'ok'
              : 'ok';
            if (gate === 'target-is-admin') {
              performed.push({ ...action, performed: false, reason: 'target-is-admin' });
              continue;
            }
            await ctx.api.removeMember(event.threadID, event.senderID);
            performed.push({ ...action, performed: true });
          } else if (action.type === 'notify') {
            ctx.notify({
              automation: 'automoderation',
              level: 'warning',
              threadID: event.threadID,
              title: 'Moderation rule matched',
              body: action.reason || 'A moderation rule matched',
              data: { messageID: event.messageID ?? null },
            });
            performed.push({ ...action, performed: true });
          } else {
            performed.push({ ...action, performed: false, reason: 'unsupported-action' });
          }
        } catch (err) {
          performed.push({ ...action, performed: false, reason: err.message });
        }
      }
      return { actions: performed };
    },
  }),

  eventAutomation({
    name: 'autogroupactivitylogging',
    group: 'group',
    description: 'Appends group events to a persistent activity log.',
    events: ['message', 'participant:join', 'participant:leave', 'admin:promote', 'admin:demote', 'group:name'],
    defaults: { maxEntries: 5000 },
    async handler(ctx, event) {
      const key = `log:${event.threadID}`;
      const entries = ctx.state.get(key) || [];
      entries.push({
        at: new Date().toISOString(),
        type: event.type,
        threadID: event.threadID,
        senderID: event.senderID ?? null,
        messageID: event.messageID ?? null,
        body: isNonEmptyString(event.body) ? event.body.slice(0, 200) : null,
      });
      while (entries.length > ctx.config.maxEntries) entries.shift();
      ctx.state.set(key, entries);
      return { entries: entries.length };
    },
  }),

  // ─── Account ──────────────────────────────────────────────────────────────
  eventAutomation({
    name: 'autoreconnect',
    group: 'account',
    description: 'Re-establishes the listener after a disconnect, with bounded backoff.',
    events: ['disconnected'],
    defaults: { maxAttempts: 5, baseDelayMs: 2000 },
    async handler(ctx, event, meta) {
      const attempt = (meta && meta.reconnectAttempt) || 1;
      if (attempt > ctx.config.maxAttempts) {
        ctx.notify({
          automation: 'autoreconnect',
          level: 'error',
          title: 'Reconnect gave up',
          body: `Stopped after ${ctx.config.maxAttempts} attempts`,
        });
        return { gaveUp: true, attempt };
      }
      const delay = ctx.config.baseDelayMs * 2 ** (attempt - 1);
      // Prefer the client's full reconnect (tears the old session down and
      // re-runs listen()); fall back to listen() for minimal custom clients.
      const reconnect = typeof ctx.client.reconnect === 'function'
        ? () => ctx.client.reconnect()
        : () => ctx.client.listen();
      const timer = setTimeout(() => {
        Promise.resolve(reconnect()).catch((err) => {
          ctx.logger.warn(`autoreconnect: attempt ${attempt} failed: ${err.message}`);
        });
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      return { scheduled: true, attempt, delay };
    },
  }),

  scheduledAutomation({
    name: 'autosessionmonitoring',
    group: 'account',
    description: 'Checks that the session still carries the cookies Facebook requires.',
    schedule: { intervalMs: 600000 },
    defaults: {},
    async scheduledHandler(ctx) {
      const cookies = (ctx.client.session && ctx.client.session.data && ctx.client.session.data.cookies) || {};
      const missing = ['c_user', 'xs'].filter((name) => !isNonEmptyString(cookies[name]));
      if (missing.length > 0) {
        ctx.notify({
          automation: 'autosessionmonitoring',
          level: 'error',
          title: 'Session looks invalid',
          body: `Missing cookie(s): ${missing.join(', ')}`,
        });
        return { valid: false, missing };
      }
      return { valid: true };
    },
  }),

  scheduledAutomation({
    name: 'autoconnectionmonitoring',
    group: 'account',
    description: 'Periodically checks the MQTT connection and reports state changes.',
    schedule: { intervalMs: 60000 },
    defaults: {},
    async scheduledHandler(ctx) {
      const connected = Boolean(ctx.client.isConnected && ctx.client.isConnected());
      const previous = ctx.state.get('autoconnectionmonitoring:state');
      ctx.state.set('autoconnectionmonitoring:state', connected);
      if (previous !== undefined && previous !== connected) {
        ctx.notify({
          automation: 'autoconnectionmonitoring',
          level: connected ? 'info' : 'warning',
          title: connected ? 'Connection restored' : 'Connection lost',
          body: `MQTT is now ${connected ? 'connected' : 'disconnected'}`,
        });
      }
      return { connected };
    },
  }),

  eventAutomation({
    name: 'autopresencemonitoring',
    group: 'account',
    description: 'Tracks incoming presence events and reports changes.',
    events: ['presence'],
    defaults: {},
    async handler(ctx, event) {
      const key = `presence:${event.userID || event.senderID || 'unknown'}`;
      ctx.state.set(key, { status: event.status ?? null, at: ctx.now() });
      ctx.emit('automation:presence', {
        automation: 'autopresencemonitoring',
        userID: event.userID ?? event.senderID ?? null,
        status: event.status ?? null,
      });
      return { tracked: true };
    },
  }),

  eventAutomation({
    name: 'autoerrornotification',
    group: 'account',
    description: 'Raises a notification for every client error event.',
    events: ['error'],
    defaults: { includeStack: false },
    async handler(ctx, event) {
      const err = event instanceof Error ? event : (event && event.error) || {};
      ctx.notify({
        automation: 'autoerrornotification',
        level: 'error',
        title: 'Client error',
        body: err.message || String(event),
        data: ctx.config.includeStack && err.stack ? { stack: String(err.stack).slice(0, 2000) } : {},
      });
      return { reported: true };
    },
  }),

  eventAutomation({
    name: 'autoratelimitmonitoring',
    group: 'account',
    description: 'Detects rate-limit responses and reports them.',
    events: ['error'],
    defaults: {},
    async handler(ctx, event) {
      const err = event instanceof Error ? event : (event && event.error) || {};
      const isRateLimit = err.code === 'RATE_LIMIT'
        || err.name === 'RateLimitError'
        || err.statusCode === 429
        || /rate limit|too many requests/i.test(err.message || '');
      if (!isRateLimit) return { skipped: 'not-a-rate-limit' };
      ctx.notify({
        automation: 'autoratelimitmonitoring',
        level: 'warning',
        title: 'Rate limit hit',
        body: err.message || 'Facebook rate-limited a request',
        data: { retryAfterMs: err.retryAfterMs ?? null },
      });
      return { reported: true };
    },
  }),

  scheduledAutomation({
    name: 'autoaccountactivitynotification',
    group: 'account',
    description: 'Sends a periodic summary of observed account activity.',
    schedule: { intervalMs: 3600000 },
    defaults: {},
    async scheduledHandler(ctx) {
      const messages = ctx.state.get('autoaccountactivitynotification:messages') || 0;
      const errors = ctx.state.get('autoaccountactivitynotification:errors') || 0;
      ctx.state.set('autoaccountactivitynotification:messages', 0);
      ctx.state.set('autoaccountactivitynotification:errors', 0);
      if (messages === 0 && errors === 0) return { reported: false };
      ctx.notify({
        automation: 'autoaccountactivitynotification',
        level: 'info',
        title: 'Account activity summary',
        body: `${messages} message(s), ${errors} error(s) in the last interval`,
        data: { messages, errors },
      });
      return { reported: true, messages, errors };
    },
    events: ['message', 'error'],
    async handler(ctx, event) {
      const key = event && event.type === 'error'
        ? 'autoaccountactivitynotification:errors'
        : 'autoaccountactivitynotification:messages';
      ctx.state.set(key, (ctx.state.get(key) || 0) + 1);
      return { counted: true };
    },
  }),

  eventAutomation({
    name: 'automqttmonitoring',
    group: 'account',
    description: 'Reports MQTT connect, disconnect and reconnect events.',
    events: ['connected', 'disconnected', 'reconnecting'],
    defaults: {},
    async handler(ctx, event) {
      ctx.notify({
        automation: 'automqttmonitoring',
        level: event.type === 'disconnected' ? 'warning' : 'info',
        title: `MQTT ${event.type}`,
        body: `MQTT connection event: ${event.type}`,
      });
      return { reported: true };
    },
  }),
]);

/** @type {Map<string, object>} */
const BY_NAME = new Map(DEFINITIONS.map((definition) => [definition.name, definition]));

/**
 * Returns every definition (deep-frozen views are not required: definitions are
 * treated as immutable by the manager).
 *
 * @returns {object[]}
 */
function listDefinitions() {
  return [...DEFINITIONS];
}

/**
 * @param {string} name
 * @returns {object|null}
 */
function getDefinition(name) {
  return BY_NAME.get(String(name)) || null;
}

/**
 * @param {string} name
 * @returns {object}
 */
function requireDefinition(name) {
  const definition = getDefinition(name);
  if (!definition) {
    throw new NotSupportedError(`Unknown automation "${name}"`, {
      reason: `Available automations: ${[...BY_NAME.keys()].join(', ')}`,
    });
  }
  return definition;
}

module.exports = {
  DEFINITIONS,
  listDefinitions,
  getDefinition,
  requireDefinition,
  renderTemplate,
  matchKeywords,
  isGroupEvent,
  isSelfMessage,
};
