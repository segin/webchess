/**
 * The browser client only applies server events that belong to the game it
 * is currently playing. Runs the real public/ files in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

const GAME_1 = 'AAAAAA';
const GAME_2 = 'BBBBBB';
const e2e4 = { from: { row: 6, col: 4 }, to: { row: 4, col: 4 }, piece: 'pawn', color: 'white', captured: null, promotion: null };

describe('client game event scoping', () => {
  let harness;
  let client;
  let socket;
  let window;

  const freshState = () => new window.ChessGame().getGameState();
  const stateAfterE4 = () => {
    const game = new window.ChessGame();
    game.makeMove({ from: e2e4.from, to: e2e4.to });
    return game.getGameState();
  };
  const isVisible = id => !harness.document.getElementById(id).classList.contains('hidden');

  // Join `gameId` as black and receive game-start
  const joinAsBlack = gameId => {
    socket.serverEmit('game-joined', { gameId, color: 'black' });
    socket.serverEmit('game-start', { gameId, gameState: freshState() });
  };

  beforeEach(() => {
    harness = createClient();
    ({ client, socket, window } = harness);
  });

  afterEach(() => harness.close());

  test('applies moves for the current game', () => {
    joinAsBlack(GAME_1);
    socket.serverEmit('move-made', { gameId: GAME_1, move: e2e4, gameState: stateAfterE4() });
    expect(client.gameState.moveHistory).toHaveLength(1);
  });

  test('ignores moves from another game', () => {
    joinAsBlack(GAME_2);
    socket.serverEmit('move-made', { gameId: GAME_1, move: e2e4, gameState: stateAfterE4() });
    expect(client.gameState.moveHistory).toHaveLength(0);
  });

  test('ignores game-end, chat and opponent notices from another game', () => {
    joinAsBlack(GAME_2);
    socket.serverEmit('chat-message', { gameId: GAME_1, message: 'wrong game', sender: 'White', isOwn: false });
    socket.serverEmit('opponent-disconnected', { gameId: GAME_1, color: 'white' });
    socket.serverEmit('game-end', { gameId: GAME_1, status: 'resigned', winner: 'black' });

    expect(client.currentGameId).toBe(GAME_2);
    expect(isVisible('game-end-screen')).toBe(false);
    expect(harness.document.getElementById('chat-messages').textContent).not.toContain('wrong game');
  });

  test('a game left earlier cannot end the game being played now', () => {
    joinAsBlack(GAME_1);
    client.leaveGame();
    // Host a new game, which resigns the left one, then the stale game-end arrives
    client.hostGame();
    socket.serverEmit('game-created', { gameId: GAME_2 });
    socket.serverEmit('game-end', { gameId: GAME_1, status: 'resigned', winner: 'white' });

    expect(client.currentGameId).toBe(GAME_2);
    expect(isVisible('host-screen')).toBe(true);
    expect(isVisible('game-end-screen')).toBe(false);
  });

  test('a cancelled hosted game cannot end a practice game started afterwards', () => {
    client.hostGame();
    socket.serverEmit('game-created', { gameId: GAME_1 });
    harness.document.getElementById('cancel-host-btn').click();
    client.startPracticeGame(); // resigns (cancels) the hosted game
    expect(socket.sentEvents('resign')).toEqual([{ gameId: GAME_1 }]);

    // The server's reply to that resignation arrives after practice started
    socket.serverEmit('game-end', { gameId: GAME_1, status: 'resigned', winner: null });
    expect(client.isPracticeMode).toBe(true);
    expect(client.chess).not.toBeNull();
    expect(isVisible('game-screen')).toBe(true);
    expect(isVisible('game-end-screen')).toBe(false);
  });

  describe('leave game', () => {
    test('tells the server and keeps the session for resuming', () => {
      joinAsBlack(GAME_1);
      client.leaveGame();

      expect(socket.sentEvents('leave-game')).toEqual([{ gameId: GAME_1 }]);
      expect(socket.sentEvents('resign')).toEqual([]);
      expect(isVisible('main-menu')).toBe(true);
      expect(isVisible('resume-section')).toBe(true);
      expect(JSON.parse(window.localStorage.getItem('webchess-session')).gameId).toBe(GAME_1);
    });

    test('does nothing when the player cancels', () => {
      harness.close();
      harness = createClient({ confirm: false });
      ({ client, socket, window } = harness);
      joinAsBlack(GAME_1);
      client.leaveGame();
      expect(socket.sentEvents('leave-game')).toEqual([]);
      expect(isVisible('game-screen')).toBe(true);
    });
  });

  test('an expired game shows why it ended', () => {
    joinAsBlack(GAME_1);
    socket.serverEmit('game-end', { gameId: GAME_1, status: 'expired', winner: null });
    expect(harness.document.getElementById('game-end-title').textContent).toBe('Game Closed');
    expect(harness.document.getElementById('game-end-message').textContent).toMatch(/without any moves/);
  });

  test('the resigning player is told they resigned', () => {
    joinAsBlack(GAME_1);
    client.resignGame();
    expect(socket.sentEvents('resign')).toEqual([{ gameId: GAME_1 }]);
    // The session survives until the server confirms the game ended
    expect(client.currentGameId).toBe(GAME_1);

    socket.serverEmit('game-end', { gameId: GAME_1, status: 'resigned', winner: 'white' });
    expect(harness.document.getElementById('game-end-message').textContent).toBe('You resigned.');
    expect(client.currentGameId).toBeNull();
  });
});
