/**
 * Game lifecycle rules that keep one client from exhausting the global game
 * cap: cancelled games are dropped, ended games expire, and chat cannot keep
 * ended games alive.
 */
const GameManager = require('../src/server/gameManager');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });
const move = (from, to) => ({ from: sq(from), to: sq(to) });

describe('game lifecycle limits', () => {
  let gm;

  beforeEach(() => {
    gm = new GameManager();
  });

  afterEach(() => {
    gm.cleanup && gm.cleanup();
  });

  const startGame = (host = 'host', guest = 'guest') => {
    const gameId = gm.createGame(host);
    expect(gm.joinGame(gameId, guest).success).toBe(true);
    return gameId;
  };

  test('resigning a game nobody joined removes it', () => {
    const gameId = gm.createGame('host');
    const result = gm.resignGame(gameId, 'host');
    expect(result).toEqual({ success: true, winner: null });
    expect(gm.getGame(gameId)).toBeFalsy();
    expect(gm.games.size).toBe(0);
    expect(gm.playerGameCounts.get('host')).toBeUndefined();
  });

  test('a host/cancel loop cannot fill the global game cap', () => {
    for (let i = 0; i < gm.settings.maxTotalGames + 50; i++) {
      const gameId = gm.createGame('attacker');
      expect(gameId).toBeTruthy();
      gm.resignGame(gameId, 'attacker');
    }
    expect(gm.games.size).toBe(0);
    expect(gm.createGame('someone-else')).toBeTruthy();
  });

  test('a resigned game is kept for the retention period, then removed', () => {
    const gameId = startGame();
    expect(gm.resignGame(gameId, 'host')).toEqual({ success: true, winner: 'black' });
    expect(gm.getGame(gameId).status).toBe('resigned');

    gm.cleanupInactiveGames();
    expect(gm.getGame(gameId)).toBeTruthy();

    gm.getGame(gameId).endTime = Date.now() - gm.settings.endedGameRetention - 1;
    expect(gm.cleanupInactiveGames()).toBe(1);
    expect(gm.getGame(gameId)).toBeFalsy();
  });

  test('a checkmated game expires after the retention period despite recent activity', () => {
    const gameId = startGame();
    gm.makeMove(gameId, 'host', move('f2', 'f3'));
    gm.makeMove(gameId, 'guest', move('e7', 'e5'));
    gm.makeMove(gameId, 'host', move('g2', 'g4'));
    gm.makeMove(gameId, 'guest', move('d8', 'h4'));
    const game = gm.getGame(gameId);
    expect(game.status).toBe('finished');

    game.endTime = Date.now() - gm.settings.endedGameRetention - 1;
    game.lastActivity = Date.now();
    gm.cleanupInactiveGames();
    expect(gm.getGame(gameId)).toBeFalsy();
  });

  test('player statistics are dropped once their games are removed', () => {
    const play = (host, guest) => {
      const gameId = startGame(host, guest);
      gm.makeMove(gameId, host, move('f2', 'f3'));
      gm.makeMove(gameId, guest, move('e7', 'e5'));
      gm.makeMove(gameId, host, move('g2', 'g4'));
      gm.makeMove(gameId, guest, move('d8', 'h4'));
      return gameId;
    };
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(play(`host-${i}`, `guest-${i}`));
    expect(gm.playerStats.size).toBe(40);
    expect(gm.getPlayerStatistics('guest-3')).toMatchObject({ wins: 1, losses: 0 });

    ids.forEach(id => { gm.getGame(id).endTime = Date.now() - gm.settings.endedGameRetention - 1; });
    gm.cleanupInactiveGames();
    expect(gm.games.size).toBe(0);
    expect(gm.playerStats.size).toBe(0);
  });

  test('chat is rejected on an ended game and does not refresh its activity', () => {
    const gameId = startGame();
    gm.resignGame(gameId, 'guest');
    const game = gm.getGame(gameId);
    game.lastActivity = 12345;

    const result = gm.addChatMessage(gameId, 'host', 'still here');
    expect(result.success).toBe(false);
    expect(game.lastActivity).toBe(12345);
    expect(game.chatMessages).toHaveLength(0);
  });

  test('chat is rejected while waiting for an opponent', () => {
    const gameId = gm.createGame('host');
    expect(gm.addChatMessage(gameId, 'host', 'anyone?').success).toBe(false);
  });

  test('chat still works in an active game', () => {
    const gameId = startGame();
    expect(gm.addChatMessage(gameId, 'host', 'good luck').success).toBe(true);
  });

  test('chat is stored as typed, not HTML-escaped', () => {
    const gameId = startGame();
    const text = "I'm <3 & \"ok\"";
    expect(gm.addChatMessage(gameId, 'host', text).chatMessage.message).toBe(text);
    expect(gm.getChatMessages(gameId, 'guest').messages[0].message).toBe(text);
  });

  test('chat is capped at 200 characters without splitting a character', () => {
    const gameId = startGame();
    const stored = gm.addChatMessage(gameId, 'host', '♞'.repeat(150) + '😀'.repeat(100)).chatMessage.message;
    expect(Array.from(stored)).toHaveLength(200);
    expect(stored.endsWith('😀')).toBe(true);
  });
});
