/**
 * Game broadcasts identify their game, and "Leave Game" takes a player out of
 * the game's room with a grace period to come back. Real server, raw client.
 */
const { connectClient } = require('./helpers/rawSocketClient');

describe('server game scoping and leave-game', () => {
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

  const startGame = async () => {
    const host = await connect({});
    host.emit('host-game');
    const { gameId } = await host.waitFor('game-created');
    const guest = await connect({});
    guest.emit('join-game', { gameId });
    const [hostStart, guestStart] = await Promise.all([host.waitFor('game-start'), guest.waitFor('game-start')]);
    return { host, guest, gameId, hostStart, guestStart };
  };

  // Pending "left the game" timers for one game (other tests' games may have their own)
  const awayTimersFor = gameId => [...gameManager.awayTimers.keys()].filter(k => k.startsWith(`${gameId}:`)).length;

  const e2e4 = { from: { row: 6, col: 4 }, to: { row: 4, col: 4 } };
  const e7e5 = { from: { row: 1, col: 4 }, to: { row: 3, col: 4 } };

  beforeAll(done => {
    jest.resetModules();
    ({ server, io, gameManager } = require('../src/server/index.js'));
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      done();
    });
  });

  afterEach(() => {
    while (clients.length) clients.pop().close();
    gameManager.settings.disconnectGracePeriod = 15 * 60 * 1000;
  });

  afterAll(done => {
    gameManager.cleanup();
    io.close(() => done());
  });

  test('game broadcasts carry their gameId', async () => {
    const { host, guest, gameId, hostStart } = await startGame();
    expect(hostStart.gameId).toBe(gameId);
    expect((await host.waitFor('opponent-joined')).gameId).toBe(gameId);

    host.emit('make-move', { gameId, move: e2e4 });
    expect((await guest.waitFor('move-made')).gameId).toBe(gameId);

    guest.emit('chat-message', { gameId, message: 'hi' });
    expect((await host.waitFor('chat-message')).gameId).toBe(gameId);

    guest.emit('resign', { gameId });
    expect((await host.waitFor('game-end')).gameId).toBe(gameId);
  });

  test('a player who leaves stops receiving the game and the opponent is told', async () => {
    const { host, guest, gameId } = await startGame();
    guest.emit('leave-game', { gameId });
    const left = await host.waitFor('opponent-left');
    expect(left).toEqual({ gameId, color: 'black' });

    host.emit('make-move', { gameId, move: e2e4 });
    await host.waitFor('move-made');
    await expect(guest.waitFor('move-made', { timeout: 300 })).rejects.toThrow(/timed out/);
  });

  test('resuming cancels the grace period and resubscribes the player', async () => {
    const { host, guest, gameId } = await startGame();
    guest.emit('leave-game', { gameId });
    await host.waitFor('opponent-left');
    expect(awayTimersFor(gameId)).toBe(1);

    guest.emit('validate-session', { gameId });
    expect((await guest.waitFor('session-validation')).valid).toBe(true);
    expect((await host.waitFor('opponent-reconnected')).gameId).toBe(gameId);
    expect(awayTimersFor(gameId)).toBe(0);

    host.emit('make-move', { gameId, move: e2e4 });
    expect((await guest.waitFor('move-made')).gameId).toBe(gameId);
    guest.emit('make-move', { gameId, move: e7e5 });
    await host.waitFor('move-made', { predicate: d => d.gameState.moveHistory.length === 2 });
  });

  test('the opponent wins if the player does not come back in time', async () => {
    gameManager.settings.disconnectGracePeriod = 100;
    const { host, guest, gameId } = await startGame();
    guest.emit('leave-game', { gameId });
    const end = await host.waitFor('game-end');
    expect(end).toEqual({ gameId, status: 'abandoned', winner: 'white' });
    expect(gameManager.getGame(gameId)).toBeFalsy();
  });

  test('a deleted game\'s room is emptied', async () => {
    const host = await connect({});
    host.emit('host-game');
    const { gameId } = await host.waitFor('game-created');
    expect(io.sockets.adapter.rooms.get(gameId).size).toBe(1);

    host.emit('resign', { gameId }); // cancels (deletes) the waiting game
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(gameManager.getGame(gameId)).toBeFalsy();
    expect(io.sockets.adapter.rooms.get(gameId)).toBeUndefined();
  });

  test('a game that reuses a deleted game\'s ID is not heard by its old players', async () => {
    const old = await startGame();
    old.guest.emit('resign', { gameId: old.gameId });
    await old.host.waitFor('game-end');
    gameManager.removeGame(old.gameId);

    const count = name => old.host.events.filter(e => e.name === name).length;
    const before = { start: count('game-start'), chat: count('chat-message') };

    // Force the next game to get the same ID
    const spy = jest.spyOn(gameManager, 'generateGameId').mockReturnValueOnce(old.gameId);
    try {
      const host = await connect({});
      host.emit('host-game');
      expect((await host.waitFor('game-created')).gameId).toBe(old.gameId);
      const guest = await connect({});
      guest.emit('join-game', { gameId: old.gameId });
      await guest.waitFor('game-start');
      guest.emit('chat-message', { gameId: old.gameId, message: 'private' });
      await host.waitFor('chat-message');
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(count('game-start')).toBe(before.start);
      expect(count('chat-message')).toBe(before.chat);
    } finally {
      spy.mockRestore();
    }
  });

  describe('reconnect notices and query limits', () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 300));

    test('validating a session that never dropped does not notify the opponent', async () => {
      const { host, guest, gameId } = await startGame();
      for (let i = 0; i < 20; i++) guest.emit('validate-session', { gameId });
      await guest.waitFor('session-validation');
      await settle();
      expect(host.events.filter(e => e.name === 'opponent-reconnected')).toHaveLength(0);
      // ...and the queries themselves are rate limited
      expect(guest.events.filter(e => e.name === 'session-validation').length).toBeLessThanOrEqual(5);
    });

    test('a real disconnect and reconnect notifies the opponent once', async () => {
      const { host, guest, gameId } = await startGame();
      const { token } = await guest.waitFor('session-token');
      guest.close();
      await host.waitFor('opponent-disconnected');

      const back = await connect({ auth: { token } });
      back.emit('validate-session', { gameId });
      back.emit('validate-session', { gameId });
      expect((await back.waitFor('session-validation')).valid).toBe(true);
      await host.waitFor('opponent-reconnected');
      await settle(); // room for a (wrong) second notice to arrive
      expect(host.events.filter(e => e.name === 'opponent-reconnected')).toHaveLength(1);
    });

    test('chat history requests are rate limited', async () => {
      const { guest, gameId } = await startGame();
      for (let i = 0; i < 20; i++) guest.emit('get-chat-history', { gameId });
      await guest.waitFor('chat-history');
      await settle();
      const replies = guest.events.filter(e => e.name === 'chat-history').length;
      expect(replies).toBeGreaterThan(0);
      expect(replies).toBeLessThanOrEqual(5);
    });
  });

  test('players are told when an idle game is closed', async () => {
    const { host, guest, gameId } = await startGame();
    // Run cleanup three hours from now (cleanup walks games in activity order)
    const later = Date.now() + 3 * 60 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      gameManager.cleanupInactiveGames();
    } finally {
      clock.mockRestore();
    }

    const expected = { gameId, status: 'expired', winner: null };
    expect(await host.waitFor('game-end')).toEqual(expected);
    expect(await guest.waitFor('game-end')).toEqual(expected);
    expect(gameManager.getGame(gameId)).toBeFalsy();
    expect(io.sockets.adapter.rooms.get(gameId)).toBeUndefined();
  });

  test('a rejoin reports the session status', async () => {
    const { guest, gameId } = await startGame();
    guest.emit('join-game', { gameId });
    const joined = await guest.waitFor('game-joined', { predicate: d => d.gameState !== undefined });
    expect(joined.gameStatus).toBe('active');
  });

  test('leave-game from a non-member is ignored', async () => {
    const { host, gameId } = await startGame();
    const outsider = await connect({});
    outsider.emit('leave-game', { gameId });
    await expect(host.waitFor('opponent-left', { timeout: 300 })).rejects.toThrow(/timed out/);
    expect(awayTimersFor(gameId)).toBe(0);
  });
});
