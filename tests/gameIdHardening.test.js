/**
 * Game IDs are hard to guess, join failures reveal nothing about which IDs
 * exist, and one identity cannot occupy unlimited guest seats.
 */
const GameManager = require('../src/server/gameManager');

const { JOIN_UNAVAILABLE, GAME_ID_ALPHABET } = GameManager;

describe('game ID hardening', () => {
  let gm;

  beforeEach(() => {
    gm = new GameManager();
  });

  afterEach(() => gm.cleanup());

  describe('ID generation', () => {
    test('IDs are 6 characters from A-Z and 0-9', () => {
      for (let i = 0; i < 2000; i++) {
        expect(gm.generateGameId()).toMatch(/^[A-Z0-9]{6}$/);
      }
    });

    test('every character of the alphabet is used, roughly uniformly', () => {
      const counts = Object.fromEntries([...GAME_ID_ALPHABET].map(c => [c, 0]));
      const samples = 6000; // 36,000 characters, ~1000 per symbol
      for (let i = 0; i < samples; i++) {
        for (const c of gm.generateGameId()) counts[c]++;
      }
      const expected = (samples * 6) / 36;
      for (const c of GAME_ID_ALPHABET) {
        // Generous bounds (> 7 sigma): catches a missing or heavily biased symbol
        expect(counts[c]).toBeGreaterThan(expected * 0.75);
        expect(counts[c]).toBeLessThan(expected * 1.25);
      }
    });

    test('lookups are case-insensitive', () => {
      const gameId = gm.createGame('host');
      expect(gm.joinGame(gameId.toLowerCase(), 'guest').success).toBe(true);
    });
  });

  describe('join errors', () => {
    test('missing, full and started games give the same answer', () => {
      const full = gm.createGame('host');
      gm.joinGame(full, 'guest');

      const missing = gm.joinGame('ZZZZZZ', 'outsider');
      const taken = gm.joinGame(full, 'outsider');
      expect(missing).toEqual({ success: false, message: JOIN_UNAVAILABLE });
      expect(taken).toEqual(missing);
    });
  });

  describe('guest seat cap', () => {
    const fillGuestSeats = playerId => {
      const ids = [];
      for (let i = 0; i < gm.settings.maxGamesPerPlayer; i++) {
        const gameId = gm.createGame(`host-${i}`);
        expect(gm.joinGame(gameId, playerId).success).toBe(true);
        ids.push(gameId);
      }
      return ids;
    };

    test('one identity cannot take unlimited guest seats', () => {
      fillGuestSeats('collector');
      const another = gm.createGame('host-extra');
      const result = gm.joinGame(another, 'collector');
      expect(result.success).toBe(false);
      expect(gm.getGame(another).guest).toBeNull();
    });

    test('the cap answer is the same whether or not the game exists', () => {
      fillGuestSeats('collector');
      const real = gm.createGame('host-extra');
      expect(gm.joinGame(real, 'collector')).toEqual(gm.joinGame('ZZZZZZ', 'collector'));
    });

    test('rejoining an occupied seat is still allowed at the cap', () => {
      const [first] = fillGuestSeats('collector');
      expect(gm.joinGame(first, 'collector')).toMatchObject({ success: true, rejoined: true });
    });

    test('a finished game cannot be rejoined by either player', () => {
      const gameId = gm.createGame('host');
      gm.joinGame(gameId, 'guest');
      gm.resignGame(gameId, 'host');
      expect(gm.getGame(gameId).status).toBe('resigned');
      expect(gm.joinGame(gameId, 'guest')).toEqual({ success: false, message: JOIN_UNAVAILABLE });
      expect(gm.joinGame(gameId, 'host').success).toBe(false);
    });

    test('an active game can still be rejoined', () => {
      const gameId = gm.createGame('host');
      gm.joinGame(gameId, 'guest');
      expect(gm.joinGame(gameId, 'guest')).toMatchObject({ success: true, rejoined: true, color: 'black' });
      expect(gm.joinGame(gameId, 'host')).toMatchObject({ success: true, rejoined: true, color: 'white' });
    });

    test('finished games free their guest seat', () => {
      const [first] = fillGuestSeats('collector');
      gm.resignGame(first, 'collector');
      const another = gm.createGame('host-extra');
      expect(gm.joinGame(another, 'collector').success).toBe(true);
    });
  });
});
