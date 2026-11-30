/**
 * ChessGame.loadFromState restores a getGameState() snapshot completely.
 */
const ChessGame = require('../src/shared/chessGame');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });
function play(game, moves) {
  for (const m of moves) {
    const r = game.makeMove({ from: sq(m.slice(0, 2)), to: sq(m.slice(2, 4)) });
    if (!r.success) throw new Error(`${m}: ${r.message}`);
  }
}

describe('ChessGame.loadFromState', () => {
  test('restores clocks, status, history and repetition tracking', () => {
    const original = new ChessGame();
    play(original, ['g1f3', 'g8f6', 'f3g1', 'f6g8']); // start position, second time
    const state = original.getGameState();

    const loaded = new ChessGame();
    expect(loaded.loadFromState(state).success).toBe(true);
    expect(loaded.halfMoveClock).toBe(4);
    expect(loaded.fullMoveNumber).toBe(3);
    expect(loaded.moveHistory).toHaveLength(4);
    expect(loaded.stateManager.positionHistory).toEqual(original.stateManager.positionHistory);
    expect(loaded.positionHistory).toBe(loaded.stateManager.positionHistory); // still shared

    // Repetition counting continues across the load: third occurrence -> draw
    play(loaded, ['g1f3', 'g8f6', 'f3g1', 'f6g8']);
    expect(loaded.gameStatus).toBe('draw');
  });

  test('recomputes check from the board and keeps the winner', () => {
    const original = new ChessGame();
    play(original, ['f2f3', 'e7e5', 'g2g4', 'd8h4']); // fool's mate
    const loaded = new ChessGame();
    loaded.loadFromState(original.getGameState());
    expect(loaded.gameStatus).toBe('checkmate');
    expect(loaded.winner).toBe('black');
    expect(loaded.inCheck).toBe(true);
  });

  test('later moves do not change the snapshot it was loaded from', () => {
    const state = new ChessGame().getGameState();
    const before = JSON.stringify(state.board);
    const loaded = new ChessGame();
    loaded.loadFromState(state);
    play(loaded, ['e2e4']);
    expect(JSON.stringify(state.board)).toBe(before);
  });

  test('still rejects invalid input', () => {
    expect(new ChessGame().loadFromState(null).success).toBe(false);
    expect(new ChessGame().loadFromState({}).success).toBe(false);
  });
});
