'use strict';

const { URLSearchParams } = require('node:url');
const { E2EEClient } = require('./client');
const { selectCookies, parseSetCookie } = require('../cookies');
const { toQueryString } = require('../utils');

function computeJazoest(dtsg) {
  let sum = 0;
  for (let index = 0; index < String(dtsg || '').length; index++) {
    sum += String(dtsg).charCodeAt(index);
  }
  return '2' + sum;
}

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
      const requestForm = {
        fb_dtsg: session.data.dtsg,
        fb_dtsg_ag: session.data.fbDtsgAg,
        jazoest: computeJazoest(session.data.dtsg),
        __user: session.data.userID,
        __a: '1',
        __dyn: '',
        __csr: '',
        __req: 'a',
        __hs: '',
        dpr: '1',
        __ccg: 'GOOD',
        lsd: session.data.siteData,
        ...form,
      };
      const body = toQueryString(requestForm);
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
      const data = response.data;
      if (data && typeof data === 'object' && !Buffer.isBuffer(data)) {
        return data;
      }

      const raw = (Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? ''))
        .replace(/^\uFEFF/, '')
        .replace(/^for\s*\(;;\);\s*/, '')
        .trim();
      const candidates = [raw];
      const firstJsonLine = raw.split(/\r?\n/).find((line) => /^[\[{]/.test(line.trim()));
      if (firstJsonLine && firstJsonLine !== raw) candidates.push(firstJsonLine);

      for (const candidate of candidates) {
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {
          // Try the next supported Facebook response representation.
        }
      }

      const contentType = response.headers?.['content-type'] || 'unknown';
      const responseType = Buffer.isBuffer(data) ? 'buffer' : typeof data;
      throw new Error(
        'E2EE GraphQL response was not valid JSON ' +
        '(HTTP ' + response.status + ', content-type ' + contentType +
        ', response-type ' + responseType + '). Check Facebook session tokens and GraphQL response format.'
      );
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
        config.headers['content-type'] ||= 'application/x-www-form-urlencoded; charset=UTF-8';
        config.headers['sec-fetch-dest'] = 'empty';
        config.headers['sec-fetch-mode'] = 'cors';
        config.headers['sec-fetch-site'] = 'cross-site';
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
