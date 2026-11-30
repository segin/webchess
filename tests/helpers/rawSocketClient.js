/**
 * Minimal Socket.IO v4 client speaking the wire protocol directly over `ws`.
 *
 * socket.io-client cannot be used to send hostile frames: it walks payloads
 * with its own recursive hasBinary() and would overflow before sending. This
 * client lets tests put exact bytes on the wire (e.g. a deeply nested
 * handshake token) while still supporting ordinary emit/receive.
 */
const WebSocket = require('ws');

class RawSocketClient {
  /**
   * @param {number} port - server port on 127.0.0.1
   * @param {object} [options]
   * @param {string} [options.authJson] - raw JSON text for the CONNECT packet
   *   (sent verbatim, so it may be something JSON.stringify could not build)
   * @param {object} [options.auth] - auth object, serialized with JSON.stringify
   * @param {object} [options.headers] - extra HTTP headers for the upgrade
   */
  constructor(port, options = {}) {
    this.events = [];
    this.waiters = [];
    this.closed = false;
    this.connectError = null;
    const authJson = options.authJson !== undefined
      ? options.authJson
      : (options.auth ? JSON.stringify(options.auth) : '');

    this.ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`, {
      headers: options.headers
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.on('error', reject);
      this.ws.on('message', raw => {
        const msg = raw.toString();
        if (msg[0] === '0') {
          // Engine.IO OPEN -> Socket.IO CONNECT to the main namespace
          this.ws.send('40' + authJson);
        } else if (msg === '2') {
          this.ws.send('3'); // pong
        } else if (msg.startsWith('40')) {
          resolve(this);
        } else if (msg.startsWith('44')) {
          this.connectError = JSON.parse(msg.slice(2));
          reject(new Error(`connect_error: ${msg.slice(2)}`));
        } else if (msg.startsWith('42')) {
          const [name, data] = JSON.parse(msg.slice(2));
          this.events.push({ name, data });
          this._notify();
        }
      });
      this.ws.on('close', () => {
        this.closed = true;
        reject(new Error('socket closed before connect'));
        this._notify();
      });
    });
  }

  _notify() {
    this.waiters = this.waiters.filter(w => !w.check());
  }

  /** Emit a Socket.IO event with a JSON-serializable payload. */
  emit(name, data) {
    this.ws.send('42' + JSON.stringify(data === undefined ? [name] : [name, data]));
  }

  /** Send a raw Engine.IO/Socket.IO frame. */
  sendRaw(frame) {
    this.ws.send(frame);
  }

  /** Resolve with the first received event named `name` (optionally matching `predicate`). */
  // Positive waits resolve as soon as the event arrives, so the default
  // timeout is generous enough for a heavily loaded CI runner; tests that
  // expect an event NOT to arrive pass a short timeout explicitly.
  waitFor(name, { timeout = 10000, predicate = () => true } = {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.events.find(e => e.name === name && predicate(e.data));
        if (found) {
          clearTimeout(timer);
          resolve(found.data);
          return true;
        }
        if (this.closed) {
          clearTimeout(timer);
          reject(new Error(`socket closed while waiting for ${name}`));
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w.check !== check);
        reject(new Error(`timed out waiting for ${name}`));
      }, timeout);
      if (!check()) this.waiters.push({ check });
    });
  }

  /** Resolve once the server closes the connection. */
  waitForClose(timeout = 2000) {
    return new Promise((resolve, reject) => {
      if (this.closed) return resolve();
      const timer = setTimeout(() => reject(new Error('timed out waiting for close')), timeout);
      this.ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close() {
    if (!this.closed) this.ws.terminate();
  }
}

/** Connect and wait for the namespace CONNECT ack. */
async function connectClient(port, options) {
  const client = new RawSocketClient(port, options);
  await client.opened;
  return client;
}

/** Build a JSON array literal nested `depth` levels deep, e.g. [[[]]]. */
function nestedArrayJson(depth) {
  return '['.repeat(depth) + ']'.repeat(depth);
}

module.exports = { RawSocketClient, connectClient, nestedArrayJson };
