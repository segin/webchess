/**
 * Loads the real browser client (public/index.html, shared.bundle.js,
 * script.js) into jsdom with a scripted stand-in for the Socket.IO
 * connection, so client behaviour can be tested end to end without a
 * browser or a server.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const sources = {};
const readPublic = file => {
  if (!sources[file]) sources[file] = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  return sources[file];
};

/**
 * Stand-in for a socket.io-client Socket. Records what the client emits and
 * lets tests deliver server events. Connect packets follow socket.io-client
 * v4 (Socket#onopen): `auth` is called if it is a function, otherwise the
 * object captured at construction is re-sent on every (re)connect.
 */
class FakeSocket {
  constructor(options = {}) {
    this.auth = options.auth;
    this.handlers = {};
    this.managerHandlers = {};
    this.sent = [];
    this.connectPackets = [];
    this.connected = false;
    this.io = {
      on: (name, fn) => {
        (this.managerHandlers[name] = this.managerHandlers[name] || []).push(fn);
      }
    };
    this._sendConnectPacket();
  }

  on(name, fn) {
    (this.handlers[name] = this.handlers[name] || []).push(fn);
    return this;
  }

  emit(name, data) {
    this.sent.push({ name, data });
    return this;
  }

  /** Deliver an event from the server to the client's handlers. */
  serverEmit(name, data) {
    (this.handlers[name] || []).forEach(fn => fn(data));
  }

  /** Payloads of every `name` event the client emitted. */
  sentEvents(name) {
    return this.sent.filter(e => e.name === name).map(e => e.data);
  }

  /** The auth payload sent with the most recent connect. */
  get lastConnectAuth() {
    return this.connectPackets[this.connectPackets.length - 1];
  }

  _sendConnectPacket() {
    const record = data => this.connectPackets.push(data === undefined ? undefined : JSON.parse(JSON.stringify(data)));
    if (typeof this.auth === 'function') {
      this.auth(record);
    } else {
      record(this.auth);
    }
    this.connected = true;
  }

  /** Drop the transport and reconnect, as socket.io-client does after a network blip. */
  simulateReconnect() {
    this.connected = false;
    this.serverEmit('disconnect', 'transport close');
    this._sendConnectPacket();
    this.serverEmit('connect');
    (this.managerHandlers.reconnect || []).forEach(fn => fn(1));
  }
}

/** Minimal Web Worker stand-in that records posted messages. */
class FakeWorker {
  constructor(url) {
    this.url = url;
    this.messages = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    FakeWorker.instances.push(this);
  }

  postMessage(message) {
    this.messages.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  /** Deliver a message from the worker to the page. */
  reply(data) {
    if (this.onmessage) this.onmessage({ data });
  }
}
FakeWorker.instances = [];

/**
 * Create a client in a fresh jsdom window.
 * @param {object} [options]
 * @param {object} [options.storage] - localStorage entries to seed
 * @param {boolean} [options.confirm=true] - answer for window.confirm()
 * @param {boolean} [options.blockStorage] - make localStorage throw on access
 * @param {boolean} [options.noSocketIO] - simulate the Socket.IO script failing to load
 * @param {string} [options.scriptQuery] - query string script.js is loaded with (e.g. '?v=abc')
 * @returns {{window, document, client, socket: FakeSocket, sockets: FakeSocket[], workers: FakeWorker[], alerts: string[], confirms: string[]}}
 */
function createClient(options = {}) {
  const dom = new JSDOM(readPublic('index.html'), {
    url: 'http://localhost/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;
  const harness = { window, document: window.document, sockets: [], workers: [], alerts: [], confirms: [] };

  Object.entries(options.storage || {}).forEach(([key, value]) => {
    window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  });
  if (options.blockStorage) {
    // As when the browser refuses site data: every access throws
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new window.DOMException('The operation is insecure.', 'SecurityError');
      }
    });
  }

  if (!options.noSocketIO) {
    window.io = socketOptions => {
      const socket = new FakeSocket(socketOptions);
      harness.sockets.push(socket);
      return socket;
    };
  }
  FakeWorker.instances = harness.workers;
  window.Worker = FakeWorker;
  window.alert = message => harness.alerts.push(String(message));
  window.confirm = message => {
    harness.confirms.push(String(message));
    return options.confirm !== undefined ? options.confirm : true;
  };
  window.console = console;

  window.eval(readPublic('shared.bundle.js'));
  // As the browser runs it: document.currentScript is script.js while it executes
  Object.defineProperty(window.document, 'currentScript', {
    configurable: true,
    get: () => ({ src: `http://localhost/script.js${options.scriptQuery || ''}` })
  });
  window.eval(readPublic('script.js'));
  delete window.document.currentScript;
  harness.client = new window.WebChessClient();
  harness.socket = harness.sockets[0];
  harness.close = () => window.close();
  return harness;
}

module.exports = { createClient, FakeSocket, FakeWorker };
