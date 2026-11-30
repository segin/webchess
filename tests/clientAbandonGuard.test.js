/**
 * Starting another game must not silently resign a game in progress, and a
 * failed join must not cost the player their saved game. Real public/ files
 * in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

const SAVED = 'AAAAAA';
const OTHER = 'CCCCCC';

describe('guarding the saved game', () => {
  let harness;
  let client;
  let socket;

  const setup = options => {
    harness = createClient(options);
    ({ client, socket } = harness);
  };

  // An active game as black against an opponent
  const playSavedGame = () => {
    socket.serverEmit('game-joined', { gameId: SAVED, color: 'black' });
    socket.serverEmit('game-start', { gameId: SAVED, gameState: new harness.window.ChessGame().getGameState() });
  };

  const typeJoinId = id => {
    harness.document.getElementById('game-id-input').value = id;
  };

  const savedSession = () => JSON.parse(harness.window.localStorage.getItem('webchess-session') || 'null');

  afterEach(() => harness.close());

  describe('joining another game', () => {
    test('asks first, and a failed join leaves the saved game untouched', () => {
      setup();
      playSavedGame();
      typeJoinId(OTHER);
      client.joinGame();

      expect(harness.confirms).toHaveLength(1);
      expect(harness.confirms[0]).toContain(SAVED);
      expect(socket.sentEvents('join-game')).toEqual([{ gameId: OTHER }]);
      expect(socket.sentEvents('resign')).toEqual([]);

      socket.serverEmit('join-error', { message: 'Game not found' });
      expect(socket.sentEvents('resign')).toEqual([]);
      expect(client.currentGameId).toBe(SAVED);
      expect(savedSession().gameId).toBe(SAVED);
    });

    test('resigns the saved game once the new join succeeds', () => {
      setup();
      playSavedGame();
      typeJoinId(OTHER);
      client.joinGame();
      socket.serverEmit('game-joined', { gameId: OTHER, color: 'black' });

      expect(socket.sentEvents('resign')).toEqual([{ gameId: SAVED }]);
      expect(client.currentGameId).toBe(OTHER);
      expect(savedSession().gameId).toBe(OTHER);
    });

    test('does nothing if the player declines', () => {
      setup({ confirm: false });
      playSavedGame();
      typeJoinId(OTHER);
      client.joinGame();
      expect(socket.sentEvents('join-game')).toEqual([]);
      expect(socket.sentEvents('resign')).toEqual([]);
      expect(client.currentGameId).toBe(SAVED);
    });

    test('joining the saved game itself is a rejoin, not a resignation', () => {
      setup();
      playSavedGame();
      typeJoinId(SAVED.toLowerCase());
      client.joinGame();
      expect(harness.confirms).toHaveLength(0);
      expect(socket.sentEvents('join-game')).toEqual([{ gameId: SAVED }]);
      expect(socket.sentEvents('resign')).toEqual([]);
    });
  });

  test.each([
    ['hosting', c => c.hostGame(), 'host-game'],
    ['practice', c => c.startPracticeGame(), null]
  ])('%s asks before resigning a game in progress', (_label, start, startEvent) => {
    setup({ confirm: false });
    playSavedGame();
    start(client);
    expect(harness.confirms).toHaveLength(1);
    expect(socket.sentEvents('resign')).toEqual([]);
    if (startEvent) expect(socket.sentEvents(startEvent)).toEqual([]);
    expect(client.currentGameId).toBe(SAVED);
    expect(client.isPracticeMode).toBe(false);
  });

  test('hosting after confirming resigns the old game first', () => {
    setup();
    playSavedGame();
    client.hostGame();
    expect(socket.sent.map(e => e.name).filter(n => n === 'resign' || n === 'host-game'))
      .toEqual(['resign', 'host-game']);
  });

  test('replacing an unjoined hosted game needs no confirmation', () => {
    setup();
    client.hostGame();
    socket.serverEmit('game-created', { gameId: SAVED });
    client.hostGame();
    expect(harness.confirms).toHaveLength(0);
    expect(socket.sentEvents('resign')).toEqual([{ gameId: SAVED }]);
  });

  test('a game restored after a reload counts as in progress until validated', () => {
    setup({ confirm: false, storage: { 'webchess-session': { gameId: SAVED, color: 'white', isPracticeMode: false } } });
    client.hostGame();
    expect(harness.confirms).toHaveLength(1);
    expect(socket.sentEvents('host-game')).toEqual([]);
  });
});
