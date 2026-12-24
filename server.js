'use strict';

const http = require('node:http');

const HOST = '0.0.0.0';
const DEFAULT_PORT = 3000;
const SERVICE_NAME = 'kaisha-fca';

function resolvePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError('PORT must be an integer between 1 and 65535');
  }
  return port;
}

function sendJson(response, statusCode, payload, headOnly = false) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  response.end(headOnly ? undefined : body);
}

function createHealthServer() {
  return http.createServer((request, response) => {
    const method = request.method || 'GET';
    const headOnly = method === 'HEAD';

    if (method !== 'GET' && !headOnly) {
      response.setHeader('allow', 'GET, HEAD');
      sendJson(response, 405, { status: 'error', error: 'Method not allowed' });
      return;
    }

    let pathname;
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      sendJson(response, 400, { status: 'error', error: 'Invalid request URL' }, headOnly);
      return;
    }

    if (pathname === '/' || pathname === '/health') {
      sendJson(response, 200, {
        status: 'ok',
        service: SERVICE_NAME,
        version: require('./package.json').version,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      }, headOnly);
      return;
    }

    sendJson(response, 404, { status: 'error', error: 'Not found' }, headOnly);
  });
}

function start() {
  const port = resolvePort(process.env.PORT);
  const server = createHealthServer();

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;

  server.on('error', (error) => {
    process.stderr.write(`[kaisha-fca] HTTP server error: ${error.message}\n`);
    process.exitCode = 1;
  });

  server.listen(port, HOST, () => {
    process.stdout.write(`[kaisha-fca] Health server listening on ${HOST}:${port}\n`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[kaisha-fca] Received ${signal}; shutting down\n`);

    const forceExit = setTimeout(() => {
      process.stderr.write('[kaisha-fca] Graceful shutdown timed out\n');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    server.close((error) => {
      clearTimeout(forceExit);
      if (error) {
        process.stderr.write(`[kaisha-fca] Shutdown failed: ${error.message}\n`);
        process.exitCode = 1;
      }
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}

if (require.main === module) start();

module.exports = { createHealthServer, resolvePort, start };
