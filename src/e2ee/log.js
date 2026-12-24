'use strict';

const { createLogger } = require('../logger');

const logger = createLogger({
  namespace: 'Kaisha FCA:E2EE',
  level: process.env.KAISHA_E2EE_LOG_LEVEL || 'warn',
});

function format(args) {
  return args.map((value) => {
    if (value instanceof Error) return value.message;
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }).join(' ');
}

module.exports = {
  verbose(...args) { logger.debug(format(args)); },
  info(...args) { logger.info(format(args)); },
  warn(...args) { logger.warn(format(args)); },
  error(...args) { logger.error(format(args)); },
};
