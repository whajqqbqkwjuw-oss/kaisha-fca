'use strict';

/**
 * @module automation/moderation
 * @description Rule evaluation for `automoderation`.
 *
 * Moderation is intentionally conservative:
 * - rules must be written explicitly — there are no built-in heuristics that
 *   could delete a message by accident;
 * - an action runs only when it is listed in `authorizedActions`; `notify` is
 *   the only action allowed by default;
 * - matching is pure (no network), so every decision is reproducible and
 *   testable;
 * - `dryRun` is the default in the registry, so enabling the automation does not
 *   start deleting anything until an operator turns it off deliberately.
 *
 * Supported rule types:
 * - `keyword`  `{ match: 'word' }` — case-insensitive substring match
 * - `regex`    `{ pattern: '\\bword\\b', flags: 'i' }`
 * - `link`     `{}` — any http(s) URL in the body
 * - `mentionSpam` `{ maxMentions: 5 }`
 */

/** @type {Readonly<string[]>} */
const ACTIONS = Object.freeze(['delete', 'removeMember', 'notify']);
const DEFAULT_AUTHORIZED_ACTIONS = Object.freeze(['notify']);

/**
 * @param {string} body
 * @param {object} rule
 * @returns {boolean}
 */
function ruleMatches(body, rule) {
  if (!rule || typeof rule !== 'object') return false;
  const text = typeof body === 'string' ? body : '';

  switch (rule.type) {
    case 'keyword':
      return typeof rule.match === 'string'
        && rule.match.trim() !== ''
        && text.toLowerCase().includes(rule.match.toLowerCase());

    case 'regex': {
      if (typeof rule.pattern !== 'string' || rule.pattern === '') return false;
      try {
        return new RegExp(rule.pattern, rule.flags || '').test(text);
      } catch {
        // An invalid operator-supplied pattern must never take the bot down.
        return false;
      }
    }

    case 'link':
      return /https?:\/\/\S+/i.test(text);

    case 'mentionSpam': {
      const max = Number.isInteger(rule.maxMentions) ? rule.maxMentions : 5;
      const mentions = (text.match(/@\[?\d+/g) || []).length;
      return mentions >= max;
    }

    default:
      return false;
  }
}

/**
 * Evaluates every rule against a message event.
 *
 * @param {object} params
 * @param {object[]} params.rules
 * @param {object} params.event
 * @param {string[]} [params.authorizedActions]
 * @returns {Array<{ruleID: string, type: 'delete'|'removeMember'|'notify', reason: string}>}
 */
function evaluate({ rules, event, authorizedActions } = {}) {
  if (!Array.isArray(rules) || rules.length === 0 || !event) return [];

  const allowed = Array.isArray(authorizedActions) && authorizedActions.length > 0
    ? authorizedActions.filter((action) => ACTIONS.includes(action))
    : DEFAULT_AUTHORIZED_ACTIONS;

  const matchedRules = rules.filter((rule) => ruleMatches(event.body, rule));
  if (matchedRules.length === 0) return [];

  const actions = [];
  for (const rule of matchedRules) {
    const requested = Array.isArray(rule.actions) && rule.actions.length > 0 ? rule.actions : ['notify'];
    for (const action of requested) {
      if (!ACTIONS.includes(action)) continue;
      if (!allowed.includes(action)) continue;
      actions.push({
        ruleID: String(rule.id || rule.match || rule.pattern || rule.type || 'rule'),
        type: action,
        reason: rule.reason || `Rule ${rule.id || rule.type || 'unnamed'} matched`,
      });
    }
  }

  // De-duplicate identical actions from different rules.
  const seen = new Set();
  return actions.filter((action) => {
    const key = `${action.type}:${action.ruleID}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

module.exports = {
  evaluate,
  ruleMatches,
  ACTIONS,
  DEFAULT_AUTHORIZED_ACTIONS,
};
