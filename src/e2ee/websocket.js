'use strict';

const { Duplex } = require('node:stream');
const WebSocket = require('ws');

module.exports = function createWebSocketStream(url, options = {}) {
  const socket = new WebSocket(url, options);
  let closed = false;

  const stream = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      const send = () => {
        if (socket.readyState !== WebSocket.OPEN) {
          callback(new Error('E2EE WebSocket is not open'));
          return;
        }
        socket.send(chunk, callback);
      };

      if (socket.readyState === WebSocket.CONNECTING) {
        socket.once('open', send);
        socket.once('error', callback);
        socket.once('close', () => callback(new Error('E2EE WebSocket closed before write')));
        return;
      }
      send();
    },
    final(callback) {
      if (socket.readyState === WebSocket.CLOSED) {
        callback();
        return;
      }
      socket.once('close', callback);
      try { socket.close(1000, 'E2EE client disconnect'); } catch (error) { callback(error); }
    },
    destroy(error, callback) {
      if (!closed && socket.readyState !== WebSocket.CLOSED) {
        try { socket.terminate(); } catch {}
      }
      callback(error);
    },
  });

  socket.on('message', (data) => {
    if (!stream.destroyed) stream.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  });
  socket.on('error', (error) => {
    if (!stream.destroyed) stream.destroy(error);
  });
  socket.on('close', () => {
    closed = true;
    if (!stream.destroyed) stream.push(null);
  });

  return stream;
};
