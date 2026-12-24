'use strict';

const { URLSearchParams } = require('node:url');
const { E2EEClient } = require('./client');
const { selectCookies, parseSetCookie } = require('../cookies');

function createE2EEAdapter({ session, httpClient, logger, devicePath, selfListen = false }) {
  if (!session || !session.data || !session.data.userID) {
    throw new TypeError('A valid authenticated session is required for E2EE');
  }
  if (!httpClient || typeof httpClient.request !== 'function') {
    throw new TypeError('A compatible HTTP client is required for E2EE');
  }

  const jar = {
    getCookies(url) {
      return selectCookies(httpClient.getCookieRecords(), url).map((cookie) => ({
        key: cookie.name,
        value: cookie.value,
        toString() { return cookie.name + '=' + cookie.value; },
      }));
    },
    setCookie(value, url) {
      const cookie = parseSetCookie(value, url);
      if (!cookie) return;
      const records = httpClient.getCookieRecords();
      const index = records.findIndex((item) =>
        item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path
      );
      if (cookie.expires !== null && cookie.expires <= Date.now()) {
        if (index !== -1) records.splice(index, 1);
      } else if (index === -1) {
        records.push(cookie);
      } else {
        records[index] = cookie;
      }
      httpClient.setCookieRecords(records);
      session.data.cookieDetails = httpClient.getCookieRecords();
      session.data.cookies = httpClient.getCookies();
    },
  };

  const context = {
    userID: session.data.userID,
    fb_dtsg: session.data.dtsg,
    lsd: session.data.siteData || '',
    globalOptions: {
      e2eeDevicePath: devicePath,
      selfListen: Boolean(selfListen),
      listenEvents: true,
    },
    jar,
    logger,
    globalCallback: null,
  };

  const defaultFuncs = {
    async post(url, _jar, form) {
      const body = new URLSearchParams(
        Object.entries(form || {}).map(([key, value]) => [key, String(value)])
      ).toString();
      const response = await httpClient.post(url, body, {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://www.facebook.com',
          referer: 'https://www.facebook.com/',
          'x-requested-with': 'XMLHttpRequest',
        },
      });
      if (response.status !== 200) {
        throw new Error('E2EE GraphQL request failed with HTTP ' + response.status);
      }
      const raw = String(response.data).replace(/^for\s*\(;;\);/, '');
      try {
        return JSON.parse(raw);
      } catch (error) {
        throw new Error('E2EE GraphQL response was invalid JSON', { cause: error });
      }
    },

    async request(options) {
      const config = {
        method: options.method || 'GET',
        url: options.url,
        headers: options.headers || {},
        timeout: options.timeout,
      };
      if (options.form) {
        config.data = new URLSearchParams(
          Object.entries(options.form).map(([key, value]) => [key, String(value)])
        ).toString();
        config.headers['content-type'] ||= 'application/x-www-form-urlencoded';
      } else if (options.body !== undefined) {
        config.data = options.body;
      }
      if (options.encoding === null) config.responseType = 'arraybuffer';

      const response = await httpClient.request(config);
      const body = options.encoding === null
        ? Buffer.from(response.data)
        : (typeof response.data === 'string' ? response.data : JSON.stringify(response.data));
      return { statusCode: response.status, body };
    },
  };

  const client = new E2EEClient(context, defaultFuncs);
  return { client, context };
}

module.exports = { createE2EEAdapter };
