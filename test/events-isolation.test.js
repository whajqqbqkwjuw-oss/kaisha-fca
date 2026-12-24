'use strict';

// Event bus isolation: a throwing listener, a throwing "error" listener and an
// async listener that rejects must never crash the dispatcher, recurse until the
// stack overflows, or terminate the process with an unhandled rejection.

const test = require('node:test');
const assert = require('node:assert/strict');
const { KaishaEventEmitter, VALID_EVENTS } = require('../src/events');

/** Captures stderr writes made while `fn` runs. */
function captureStderr(fn) {
  const original = process.stderr.write;
  const lines = [];
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return lines;
}

test('a throwing listener does not stop the remaining listeners', () => {
  const emitter = new KaishaEventEmitter();
  const seen = [];
  emitter.on('message', () => { throw new Error('bad listener'); });
  emitter.on('message', (event) => seen.push(event.id));

  const errors = [];
  emitter.on('error', (err) => errors.push(err));

  assert.equal(emitter.emit('message', { id: 'm-1' }), true);
  assert.deepEqual(seen, ['m-1'], 'later listeners still run');
  assert.equal(errors.length, 1, 'the failure is reported once on the error channel');
  assert.equal(errors[0].message, 'bad listener');
});

test('an "error" listener that throws cannot recurse into a stack overflow', () => {
  const emitter = new KaishaEventEmitter();
  emitter.on('error', () => { throw new Error('error listener blew up'); });
  emitter.on('message', () => { throw new Error('message listener blew up'); });

  let lines = [];
  lines = captureStderr(() => {
    // Before the fix this threw RangeError: Maximum call stack size exceeded.
    assert.equal(emitter.emit('message', {}), true, 'listeners were invoked, so emit reports true');
  });

  assert.equal(lines.length, 1, 'the failing error listener is reported exactly once');
  assert.match(lines[0], /Unhandled listener error in "error" listener: error listener blew up/);

  // Emitting the error channel directly is equally safe.
  const direct = captureStderr(() => {
    assert.equal(emitter.emit('error', new Error('direct error')), true);
  });
  assert.equal(direct.length, 1);
  assert.match(direct[0], /direct error/);
});

test('an async listener that rejects is reported instead of becoming an unhandled rejection', async () => {
  const emitter = new KaishaEventEmitter();
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const errors = [];
  emitter.on('error', (err) => errors.push(err));
  emitter.on('message', async () => {
    throw new Error('async listener failed');
  });

  try {
    emitter.emit('message', {});
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  assert.deepEqual(rejections, [], 'no unhandled rejection escapes');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'async listener failed');
});

test('a rejected async listener without an error listener is written to stderr', async () => {
  const emitter = new KaishaEventEmitter();
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    emitter.on('message', async () => {
      throw new Error('lonely async failure');
    });
    emitter.emit('message', {});
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    process.stderr.write = original;
    process.off('unhandledRejection', onUnhandled);
  }

  assert.deepEqual(rejections, []);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /lonely async failure/);
});

test('normal dispatch, one-time listeners and listener bookkeeping are unchanged', () => {
  const emitter = new KaishaEventEmitter();
  const seen = [];

  const onceListener = (value) => seen.push(`once:${value}`);
  emitter.once('message', onceListener);
  emitter.on('message', (value) => seen.push(`on:${value}`));

  assert.equal(emitter.listenerCount('message'), 2);
  emitter.emit('message', 'a');
  emitter.emit('message', 'b');

  // Persistent listeners are dispatched before one-time listeners.
  assert.deepEqual(seen, ['on:a', 'once:a', 'on:b'], 'a one-time listener runs exactly once');
  assert.equal(emitter.listenerCount('message'), 1);

  emitter.off('message', onceListener);
  assert.equal(emitter.listenerCount('message'), 1);

  emitter.removeAllListeners('message');
  assert.equal(emitter.listenerCount('message'), 0);
  assert.equal(emitter.emit('message', 'c'), false, 'emit reports whether anything ran');

  assert.throws(() => emitter.on('not:a:real:event', () => {}), TypeError);
  assert.ok(VALID_EVENTS.has('e2ee:error'));
});
