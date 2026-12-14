// Minimal WebSocket server side (RFC 6455): enough for browser clients.
const crypto = require('crypto');
const EventEmitter = require('events');

class WS extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock; this.buf = Buffer.alloc(0); this.frag = null; this.open = true;
    sock.setNoDelay(true);
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._parse(); });
    sock.on('close', () => this._close());
    sock.on('error', () => this._close());
    sock.on('drain', () => this.emit('drain'));
  }
  _close() { if (!this.open) return; this.open = false; this.emit('close'); }
  _parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const masked = b1 & 0x80;
      const total = off + (masked ? 4 : 0) + len;
      if (this.buf.length < total) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), total);
      if (masked) { const mk = this.buf.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3]; }
      this.buf = this.buf.subarray(total);
      const op = b0 & 0x0f, fin = b0 & 0x80;
      if (op === 8) { this.close(); return; }
      if (op === 9) { this._frame(10, payload); continue; }
      if (op === 10) continue;
      if (op === 0 && this.frag) { this.frag.parts.push(payload); if (!fin) continue; payload = Buffer.concat(this.frag.parts); this._msg(this.frag.op, payload); this.frag = null; continue; }
      if (!fin) { this.frag = { op, parts: [payload] }; continue; }
      this._msg(op, payload);
    }
  }
  _msg(op, payload) { this.emit('message', op === 1 ? payload.toString('utf8') : payload, op === 2); }
  _frame(op, payload) {
    if (!this.open) return false;
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | op, len])
      : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
    return this.sock.write(Buffer.concat([head, payload]));
  }
  send(data) { return typeof data === 'string' ? this._frame(1, Buffer.from(data)) : this._frame(2, data); }
  sendJSON(o) { return this.send(JSON.stringify(o)); }
  get buffered() { return this.sock.writableLength; }
  close() { if (this.open) { try { this._frame(8, Buffer.alloc(0)); this.sock.end(); } catch {} } this._close(); }
}

function accept(req, sock) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return null; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  return new WS(sock);
}

module.exports = { accept };
