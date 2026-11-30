/**
 * Browser client session behaviour, run against the real public/ files in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

const TOKEN_KEY = 'webchess_session_token';
const ISSUED = '0b7f5f8e-3c2a-4d1b-9e6f-1a2b3c4d5e6f';
const STORED = '5d9a2c71-8e4b-4f3a-a1c2-7b6e5d4c3b2a';

describe('session token reuse', () => {
  let harness;

  afterEach(() => harness && harness.close());

  test('a first-time visitor reconnects with the token the server issued', () => {
    harness = createClient();
    const { socket, window } = harness;
    expect(socket.lastConnectAuth).toEqual({ token: null });

    socket.serverEmit('session-token', { token: ISSUED });
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe(ISSUED);

    // A network blip must not cost the player their identity (and seat)
    socket.simulateReconnect();
    expect(socket.lastConnectAuth).toEqual({ token: ISSUED });
  });

  test('a returning visitor connects with the stored token', () => {
    harness = createClient({ storage: { [TOKEN_KEY]: STORED } });
    expect(harness.socket.lastConnectAuth).toEqual({ token: STORED });

    harness.socket.serverEmit('session-token', { token: STORED });
    harness.socket.simulateReconnect();
    expect(harness.socket.lastConnectAuth).toEqual({ token: STORED });
  });

  test('the token is not written to the console', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      harness = createClient();
      harness.socket.serverEmit('session-token', { token: ISSUED });
      const logged = logSpy.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(ISSUED);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('a replacement token from the server is used on the next reconnect', () => {
    harness = createClient({ storage: { [TOKEN_KEY]: STORED } });
    // e.g. the stored token was malformed and the server issued a new one
    harness.socket.serverEmit('session-token', { token: ISSUED });
    harness.socket.simulateReconnect();
    expect(harness.socket.lastConnectAuth).toEqual({ token: ISSUED });
  });
});

describe('session validation replies', () => {
  let harness;
  const isVisible = id => !harness.document.getElementById(id).classList.contains('hidden');

  afterEach(() => harness && harness.close());

  const playActiveGame = gameId => {
    harness.socket.serverEmit('game-joined', { gameId, color: 'black' });
    harness.socket.serverEmit('game-start', { gameId, gameState: new harness.window.ChessGame().getGameState() });
  };

  test('an invalid session on the game screen returns to the menu with a message', () => {
    harness = createClient();
    playActiveGame('AAAAAA');
    // e.g. the server restarted: the reconnect validation comes back invalid
    harness.socket.simulateReconnect();
    expect(harness.socket.sentEvents('validate-session')).toEqual([{ gameId: 'AAAAAA' }]);
    harness.socket.serverEmit('session-validation', { valid: false, gameId: 'AAAAAA' });

    expect(isVisible('main-menu')).toBe(true);
    expect(harness.document.body.textContent).toMatch(/no longer available/);
    expect(harness.client.currentGameId).toBeNull();
  });

  test('a background check at page load clears a stale session quietly', () => {
    harness = createClient({ storage: { 'webchess-session': { gameId: 'AAAAAA', color: 'white', isPracticeMode: false } } });
    harness.socket.serverEmit('session-validation', { valid: false, gameId: 'AAAAAA' });
    // (index.html's inline bootstrap, not run here, reveals the menu itself)
    expect(isVisible('game-screen')).toBe(false);
    expect(isVisible('resume-section')).toBe(false);
    expect(harness.document.body.textContent).not.toMatch(/no longer available/);
  });

  test('a late reply does not touch a practice game started meanwhile', () => {
    harness = createClient({ storage: { 'webchess-session': { gameId: 'AAAAAA', color: 'white', isPracticeMode: false } } });
    harness.client.currentGameStatus = 'waiting'; // nothing to confirm
    harness.client.startPracticeGame();
    harness.socket.serverEmit('session-validation', { valid: true, gameId: 'AAAAAA', gameStatus: 'active', color: 'white', gameState: new harness.window.ChessGame().getGameState() });
    harness.socket.serverEmit('session-validation', { valid: false, gameId: 'AAAAAA' });
    expect(harness.client.isPracticeMode).toBe(true);
    expect(harness.client.chess).not.toBeNull();
  });

  test('a reply for a different game is ignored', () => {
    harness = createClient();
    playActiveGame('BBBBBB');
    harness.socket.serverEmit('session-validation', { valid: false, gameId: 'AAAAAA' });
    expect(harness.client.currentGameId).toBe('BBBBBB');
    expect(isVisible('game-screen')).toBe(true);
  });
});

describe('resuming a hosted game', () => {
  let harness;
  const isVisible = id => !harness.document.getElementById(id).classList.contains('hidden');
  afterEach(() => harness && harness.close());

  test('a game nobody has joined yet resumes to the host screen', () => {
    harness = createClient({ storage: { 'webchess-session': { gameId: 'AAAAAA', color: 'white', isPracticeMode: false } } });
    harness.client.resumeGame();
    harness.socket.serverEmit('session-validation', {
      valid: true, gameId: 'AAAAAA', gameStatus: 'waiting', color: 'white',
      gameState: new harness.window.ChessGame().getGameState()
    });
    expect(isVisible('host-screen')).toBe(true);
    expect(isVisible('game-screen')).toBe(false);
    expect(harness.document.getElementById('game-id-display').textContent).toBe('AAAAAA');
  });

  test('a game in progress resumes to the board', () => {
    harness = createClient({ storage: { 'webchess-session': { gameId: 'AAAAAA', color: 'white', isPracticeMode: false } } });
    harness.client.resumeGame();
    harness.socket.serverEmit('session-validation', {
      valid: true, gameId: 'AAAAAA', gameStatus: 'active', color: 'white',
      gameState: new harness.window.ChessGame().getGameState()
    });
    expect(isVisible('game-screen')).toBe(true);
  });
});
