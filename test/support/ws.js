'use strict';

// Minimal WebSocket client for tests and load checks. Uses only node:http and node:crypto.

const crypto = require('node:crypto');
const http = require('node:http');

// Reads one unmasked server frame. Returns null until the whole frame has arrived.
function readServerFrame(buf) {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  if (buf.length < off + len) return null;
  return { text: buf.subarray(off, off + len).toString('utf8'), rest: buf.subarray(off + len) };
}

// Opens a socket and records every message with the time it arrived.
function openSocket(port, query) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: `/ws?${query}`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    req.on('upgrade', (res, socket, head) => {
      const messages = [];
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const drain = () => {
        for (let f = readServerFrame(buf); f; f = readServerFrame(buf)) {
          buf = f.rest;
          messages.push({ ...JSON.parse(f.text), arrived: Date.now() });
        }
      };
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        drain();
      });
      socket.on('error', () => {});
      drain();
      resolve({ messages, close: () => socket.destroy() });
    });
    req.on('response', res => reject(new Error(`upgrade refused with ${res.statusCode}`)));
    req.on('error', reject);
  });
}

module.exports = { openSocket, readServerFrame };
