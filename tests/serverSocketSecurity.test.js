/**
 * Integration tests against the real Socket.IO server for hostile input.
 * Each test talks to the server over a real WebSocket on an ephemeral port.
 */
const { connectClient, nestedArrayJson } = require('./helpers/rawSocketClient');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('Socket server hostile input', () => {
  let server;
  let io;
  let port;
  const clients = [];

  const connect = async options => {
    const client = await connectClient(port, options);
    clients.push(client);
    return client;
  };

  beforeAll(done => {
    jest.resetModules();
    ({ server, io } = require('../src/server/index.js'));
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      done();
    });
  });

  afterEach(() => {
    while (clients.length) clients.pop().close();
  });

  afterAll(done => {
    io.close(() => done());
  });

  describe('handshake session token', () => {
    test('keeps a well-formed UUID token', async () => {
      const token = '0b7f5f8e-3c2a-4d1b-9e6f-1a2b3c4d5e6f';
      const client = await connect({ auth: { token } });
      const issued = await client.waitFor('session-token');
      expect(issued.token).toBe(token);
    });

    test.each([
      ['a number', '{"token":12345}'],
      ['a boolean', '{"token":true}'],
      ['an object', '{"token":{"a":1}}'],
      ['a non-UUID string', '{"token":"not-a-uuid"}'],
      ['an oversized string', JSON.stringify({ token: 'x'.repeat(5000) })],
      ['a shallow nested array', `{"token":${nestedArrayJson(10)}}`]
    ])('replaces %s with a fresh UUID', async (_label, authJson) => {
      const client = await connect({ authJson });
      const issued = await client.waitFor('session-token');
      expect(typeof issued.token).toBe('string');
      expect(issued.token).toMatch(UUID_RE);
    });

    test('issues a UUID when no auth is sent', async () => {
      const client = await connect({ authJson: '' });
      const issued = await client.waitFor('session-token');
      expect(issued.token).toMatch(UUID_RE);
    });

    test('a deeply nested token does not crash the server', async () => {
      // 20,000 levels overflowed socket.io-parser's recursive hasBinary()
      // when the token was echoed back, killing the process
      const attacker = await connect({ authJson: `{"token":${nestedArrayJson(20000)}}` });
      const issued = await attacker.waitFor('session-token');
      expect(issued.token).toMatch(UUID_RE);

      // The server keeps serving other clients
      const bystander = await connect({});
      await expect(bystander.waitFor('session-token')).resolves.toHaveProperty('token');
    });
  });
});
