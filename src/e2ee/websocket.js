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
        let completed = false;
        const finishBeforeOpen = (error) => {
          if (completed) return;
          completed = true;
          socket.off('open', onOpen);
          socket.off('error', onError);
          socket.off('close', onClose);
          callback(error);
        };
        const onOpen = () => {
          if (completed) return;
          completed = true;
          socket.off('error', onError);
          socket.off('close', onClose);
          send();
        };
        const onError = (error) => finishBeforeOpen(error);
        const onClose = () => finishBeforeOpen(new Error('E2EE WebSocket closed before write'));
        socket.once('open', onOpen);
        socket.once('error', onError);
        socket.once('close', onClose);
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
