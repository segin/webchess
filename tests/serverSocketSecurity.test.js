/**
 * Integration tests against the real Socket.IO server for hostile input.
 * Each test talks to the server over a real WebSocket on an ephemeral port.
 */
const { connectClient, nestedArrayJson } = require('./helpers/rawSocketClient');

// Server-issued tokens: a UUID plus a 22-character base64url HMAC
const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{22}$/;

describe('Socket server hostile input', () => {
  let server;
  let io;
  let gameManager;
  let port;
  const clients = [];

  const connect = async options => {
    const client = await connectClient(port, options);
    clients.push(client);
    return client;
  };

  beforeAll(done => {
    process.env.ALLOWED_ORIGINS = 'https://allowed.example';
    jest.resetModules();
    ({ server, io, gameManager } = require('../src/server/index.js'));
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      done();
    });
  });

  afterEach(() => {
    while (clients.length) clients.pop().close();
  });

  afterAll(done => {
    delete process.env.ALLOWED_ORIGINS;
    io.close(() => done());
  });

  describe('handshake session token', () => {
    // Ask the server for a token, as a first-time visitor would
    const issueToken = async () => {
      const client = await connect({});
      const { token } = await client.waitFor('session-token');
      client.close();
      return token;
    };

    test('keeps a token the server issued', async () => {
      const token = await issueToken();
      expect(token).toMatch(TOKEN_RE);
      const client = await connect({ auth: { token } });
      const issued = await client.waitFor('session-token');
      expect(issued.token).toBe(token);
    });

    test('replaces a client-chosen UUID', async () => {
      const token = '0b7f5f8e-3c2a-4d1b-9e6f-1a2b3c4d5e6f';
      const client = await connect({ auth: { token } });
      const issued = await client.waitFor('session-token');
      expect(issued.token).not.toContain(token);
      expect(issued.token).toMatch(TOKEN_RE);
    });

    test('replaces a token with a forged signature', async () => {
      const [id] = (await issueToken()).split('.');
      const forged = `${id}.${'A'.repeat(22)}`;
      const client = await connect({ auth: { token: forged } });
      const issued = await client.waitFor('session-token');
      expect(issued.token).not.toBe(forged);
      expect(issued.token.startsWith(id)).toBe(false);
    });

    test.each([
      ['a number', '{"token":12345}'],
      ['a boolean', '{"token":true}'],
      ['an object', '{"token":{"a":1}}'],
      ['a non-UUID string', '{"token":"not-a-uuid"}'],
      ['an oversized string', JSON.stringify({ token: 'x'.repeat(5000) })],
      ['a shallow nested array', `{"token":${nestedArrayJson(10)}}`]
    ])('replaces %s with a fresh token', async (_label, authJson) => {
      const client = await connect({ authJson });
      const issued = await client.waitFor('session-token');
      expect(typeof issued.token).toBe('string');
      expect(issued.token).toMatch(TOKEN_RE);
    });

    test('issues a token when no auth is sent', async () => {
      const client = await connect({ authJson: '' });
      const issued = await client.waitFor('session-token');
      expect(issued.token).toMatch(TOKEN_RE);
    });

    test('replaces a deeply nested token that fits the message limit', async () => {
      const attacker = await connect({ authJson: `{"token":${nestedArrayJson(3500)}}` });
      const issued = await attacker.waitFor('session-token');
      expect(issued.token).toMatch(TOKEN_RE);
    });
  });

  test('logs never contain the session token', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await connect({});
      const { token } = await client.waitFor('session-token');
      client.close();
      await new Promise(resolve => setTimeout(resolve, 100)); // let disconnect log
      const logged = logSpy.mock.calls.flat().map(String).join('\n');
      expect(logged).toContain('User connected:');
      expect(logged).not.toContain(token);
      expect(logged).not.toContain(token.split('.')[0]);
    } finally {
      logSpy.mockRestore();
    }
  });

  describe('connection origin', () => {
    test.each([
      ['another website', 'https://evil.example'],
      ['a sandboxed page', 'null'],
      ['a lookalike host', 'http://127.0.0.1.evil.example']
    ])('refuses %s', async (_label, origin) => {
      await expect(connectClient(port, { headers: { Origin: origin } })).rejects.toThrow();
    });

    test('accepts the page\'s own origin', async () => {
      const client = await connect({ headers: { Origin: `http://127.0.0.1:${port}` } });
      await expect(client.waitFor('session-token')).resolves.toHaveProperty('token');
    });

    test('accepts an origin listed in ALLOWED_ORIGINS', async () => {
      const client = await connect({ headers: { Origin: 'https://allowed.example' } });
      await expect(client.waitFor('session-token')).resolves.toHaveProperty('token');
    });

    test('accepts clients that send no Origin', async () => {
      const client = await connect({});
      await expect(client.waitFor('session-token')).resolves.toHaveProperty('token');
    });
  });

  describe('transport limits and handler errors', () => {
    test('an oversized frame closes only that connection', async () => {
      // 20,000 levels (~40 KB) overflowed socket.io-parser's recursive
      // hasBinary() when echoed back; it now exceeds maxHttpBufferSize
      await expect(
        connectClient(port, { authJson: `{"token":${nestedArrayJson(20000)}}` })
      ).rejects.toThrow();

      const bystander = await connect({});
      await expect(bystander.waitFor('session-token')).resolves.toHaveProperty('token');
    });

    test('an oversized event closes the connection without crashing the server', async () => {
      const client = await connect({});
      await client.waitFor('session-token');
      client.emit('chat-message', { gameId: 'ABCDEF', message: 'x'.repeat(10 * 1024) });
      await client.waitForClose();

      const bystander = await connect({});
      await expect(bystander.waitFor('session-token')).resolves.toHaveProperty('token');
    });

    test('an exception in a handler is contained', async () => {
      const spy = jest.spyOn(gameManager, 'createGame')
        .mockImplementationOnce(() => { throw new Error('boom'); });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const client = await connect({});
        client.emit('host-game');
        // The same connection keeps working after the handler threw
        client.emit('host-game');
        await expect(client.waitFor('game-created')).resolves.toHaveProperty('gameId');
        expect(errorSpy).toHaveBeenCalledWith("Error handling 'host-game':", expect.any(Error));
      } finally {
        spy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('rate limits', () => {
    test('reconnecting with the same token does not reset the action budget', async () => {
      const first = await connect({});
      const { token } = await first.waitFor('session-token');
      // actionRateLimit allows 5 host-game events per 5 s
      const seen = new Set();
      for (let i = 0; i < 5; i++) {
        first.emit('host-game');
        const { gameId } = await first.waitFor('game-created', {
          predicate: d => !seen.has(d.gameId)
        });
        seen.add(gameId);
        first.emit('resign', { gameId });
      }
      first.close();

      const second = await connect({ auth: { token } });
      await second.waitFor('session-token');
      second.emit('host-game');
      await expect(second.waitFor('game-created', { timeout: 300 })).rejects.toThrow(/timed out/);
    });
  });

  describe('move broadcast', () => {
    // Host (white) and guest (black) in a fresh active game
    const startGame = async () => {
      const host = await connect({});
      host.emit('host-game');
      const { gameId } = await host.waitFor('game-created');
      const guest = await connect({});
      guest.emit('join-game', { gameId });
      await Promise.all([host.waitFor('game-start'), guest.waitFor('game-start')]);
      return { host, guest, gameId };
    };

    test('relays the engine record of the move, not the client object', async () => {
      const { host, guest, gameId } = await startGame();
      host.emit('make-move', {
        gameId,
        move: {
          from: { row: 6, col: 4 },
          to: { row: 4, col: 4 },
          // Spoofed metadata and padding the client should not be able to relay
          piece: 'queen',
          captured: 'king',
          pad: 'x'.repeat(2000)
        }
      });
      const { move } = await guest.waitFor('move-made');
      expect(move).toEqual({
        from: { row: 6, col: 4 },
        to: { row: 4, col: 4 },
        piece: 'pawn',
        color: 'white',
        captured: null,
        promotion: null
      });
    });

    test('reports captures from the engine', async () => {
      const { host, guest, gameId } = await startGame();
      const play = async (player, from, to, n) => {
        player.emit('make-move', { gameId, move: { from, to } });
        await guest.waitFor('move-made', { predicate: d => d.gameState.moveHistory.length === n });
      };
      await play(host, { row: 7, col: 6 }, { row: 5, col: 5 }, 1); // Nf3
      await play(guest, { row: 1, col: 4 }, { row: 3, col: 4 }, 2); // e5
      host.emit('make-move', { gameId, move: { from: { row: 5, col: 5 }, to: { row: 3, col: 4 } } }); // Nxe5
      const { move } = await guest.waitFor('move-made', {
        predicate: d => d.gameState.moveHistory.length === 3
      });
      expect(move).toMatchObject({ piece: 'knight', captured: 'pawn' });
    });

    test('a deeply nested field on a legal move is not relayed', async () => {
      const { host, guest, gameId } = await startGame();
      const junk = nestedArrayJson(3500);
      host.sendRaw(
        `42["make-move",{"gameId":"${gameId}","move":{"from":{"row":6,"col":4},` +
        `"to":{"row":4,"col":4},"junk":${junk}}}]`
      );
      const { move } = await guest.waitFor('move-made');
      expect(move).not.toHaveProperty('junk');

      const bystander = await connect({});
      await expect(bystander.waitFor('session-token')).resolves.toHaveProperty('token');
    });
  });
});
