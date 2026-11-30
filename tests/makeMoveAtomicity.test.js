/**
 * makeMove either applies a move completely or leaves the game untouched,
 * including with skipValidation (used by the AI search).
 */
const ChessGame = require('../src/shared/chessGame');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });
const snapshot = g => JSON.stringify({
  board: g.board, turn: g.currentTurn, castling: g.castlingRights, ep: g.enPassantTarget,
  history: g.moveHistory.length, positions: g.stateManager.positionHistory.length,
  score: g.boardScore, half: g.halfMoveClock, full: g.fullMoveNumber
});

describe('makeMove atomicity', () => {
  test.each([
    ['a move of the wrong colour', { from: sq('e7'), to: sq('e5') }, 'WRONG_TURN'],
    ['a move from an empty square', { from: sq('e4'), to: sq('e5') }, 'NO_PIECE']
  ])('with skipValidation, %s is refused without changing anything', (_label, move, code) => {
    const game = new ChessGame();
    const before = snapshot(game);
    const result = game.makeMove(move, null, null, { skipValidation: true });
    expect(result.success).toBe(false);
    expect(result.errorCode || (result.data && result.data.errorCode) || result.code).toBe(code);
    expect(snapshot(game)).toBe(before);
    // ...and the game carries on normally
    expect(game.makeMove({ from: sq('e2'), to: sq('e4') }).success).toBe(true);
  });

  test('a refused move does not disturb a king or rook castling right', () => {
    const game = new ChessGame();
    // Black rook "moves" on White's turn: castling rights must stay intact
    game.makeMove({ from: sq('h8'), to: sq('h6') }, null, null, { skipValidation: true });
    expect(game.castlingRights.black.kingside).toBe(true);
  });
});
