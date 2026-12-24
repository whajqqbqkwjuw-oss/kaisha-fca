'use strict';

/**
 * @module http
 * @description HTTP client with cookie management, automatic retry, and
 * Facebook-compatible default headers.
 *
 * Improvements in this version:
 * - `NetworkError` is thrown on permanent failure instead of the raw Axios error.
 * - `axios.isCancel` check prevents retry on request cancellation.
 * - Cookie jar uses `Object.create(null)` to prevent prototype pollution.
 * - `BASE_HEADERS` is a frozen constant to avoid per-request allocations.
 * - Retry delays use the shared `exponentialBackoff` helper.
 */

const axios = require('axios');
const { sleep, exponentialBackoff } = require('./utils');
const { NetworkError } = require('./errors');
const { parseSetCookie, cookieHeaderWithFallback, normalizeCookieRecord } = require('./cookies');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/138.0.0.0 Safari/537.36';

/** @type {Readonly<Record<string,string>>} */
const BASE_HEADERS = Object.freeze({
  accept:                      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language':           'en-US,en;q=0.9',
  'accept-encoding':           'gzip, deflate, br',
  connection:                  'keep-alive',
  'sec-fetch-dest':            'document',
  'sec-fetch-mode':            'navigate',
  'sec-fetch-site':            'same-origin',
  'upgrade-insecure-requests': '1',
});

/**
 * @typedef {object} HttpClient
 * @property {function} get
 * @property {function} post
 * @property {function} request
 * @property {function} getCookies
 * @property {function} setCookies
 */

/**
 * Creates an HTTP client.
 *
 * @param {object}  [opts={}]
 * @param {Record<string,string>} [opts.cookies={}]
 * @param {string}  [opts.userAgent]
 * @param {number}  [opts.timeout=30000]
 * @param {number}  [opts.maxRetries=3]
 * @param {number}  [opts.retryDelay=1000]
 * @param {import('./logger').Logger} opts.logger
 * @returns {HttpClient}
 */
function createHttpClient({
  cookies    = {},
  cookieDetails = [],
  userAgent  = DEFAULT_USER_AGENT,
  timeout    = 30_000,
  maxRetries = 3,
  retryDelay = 1_000,
  logger,
} = {}) {
  const jar = Object.assign(Object.create(null), cookies);
  const records = (Array.isArray(cookieDetails) ? cookieDetails : []).map((c) => normalizeCookieRecord(c)).filter(Boolean);
  let legacyCookieMode = records.length === 0 && Object.keys(jar).length > 0;

  const instance = axios.create({
    timeout,
    maxRedirects: 5,
    // Treat anything < 500 as a non-error so callers can inspect status themselves.
    validateStatus: (s) => s < 500,
  });

  /**
   * @param {import('axios').AxiosResponse} res
   */
  function absorbCookies(res) {
    const raw = res.headers['set-cookie'];
    if (!raw) return;
    const requestUrl = res.config?.url;
    for (const header of (Array.isArray(raw) ? raw : [raw])) {
      const record = parseSetCookie(header, requestUrl);
      if (!record) continue;
      const index = records.findIndex((item) => item.name === record.name && item.domain === record.domain && item.path === record.path);
      if (record.expires !== null && record.expires <= Date.now()) {
        if (index !== -1) records.splice(index, 1);
        delete jar[record.name];
      } else {
        if (index === -1) records.push(record); else records[index] = record;
        jar[record.name] = record.value;
      }
    }
  }

  /**
   * Executes a request with exponential-backoff retry on network errors.
   *
   * @param {import('axios').AxiosRequestConfig} config
   * @returns {Promise<import('axios').AxiosResponse>}
   */
  async function request(config) {
    // Scoped records plus any jar cookie that has no record: a session cookie
    // dropped for lack of a domain would make the request unauthenticated.
    const cookieStr = cookieHeaderWithFallback(
      legacyCookieMode ? [] : records,
      jar,
      config.url
    );
    const headers   = {
      ...BASE_HEADERS,
      'user-agent': userAgent,
      ...(cookieStr ? { cookie: cookieStr } : {}),
      ...config.headers,
    };

    let lastErr;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const res = await instance.request({ ...config, headers });
        absorbCookies(res);
        return res;
      } catch (err) {
        if (axios.isCancel(err)) throw err;

        lastErr = err;

        if (attempt < maxRetries) {
          const delay = exponentialBackoff(attempt, retryDelay);
          logger.warn(
            `HTTP ${(config.method ?? 'REQ').toUpperCase()} ${config.url} ` +
            `failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms: ${err.message}`
          );
          await sleep(delay);
        }
      }
    }

    throw new NetworkError(
      `HTTP request to ${config.url} failed after ${maxRetries} attempts: ${lastErr?.message}`,
      undefined,
      { cause: lastErr }
    );
  }

  /**
   * GET request.
   *
   * @param {string} url
   * @param {import('axios').AxiosRequestConfig} [config={}]
   */
  const get  = (url, config = {}) => request({ ...config, method: 'GET',  url });

  /**
   * POST request.
   *
   * @param {string} url
   * @param {unknown} data
   * @param {import('axios').AxiosRequestConfig} [config={}]
   */
  const post = (url, data, config = {}) => request({ ...config, method: 'POST', url, data });

  /** @returns {Record<string,string>} */
  const getCookies = () => Object.assign(Object.create(null), jar);
  const getCookieRecords = () => records.map((record) => ({ ...record }));
  const setCookies = (c) => { Object.assign(jar, c); legacyCookieMode = records.length === 0 && Object.keys(jar).length > 0; };
  const setCookieRecords = (values) => {
    if (!Array.isArray(values)) throw new TypeError('cookie records must be an array');
    records.splice(0, records.length, ...values.map((item) => normalizeCookieRecord(item)).filter(Boolean));
    legacyCookieMode = false;
    for (const record of records) jar[record.name] = record.value;
  };

  return { get, post, request, getCookies, getCookieRecords, setCookies, setCookieRecords };
}

module.exports = { createHttpClient, DEFAULT_USER_AGENT };
