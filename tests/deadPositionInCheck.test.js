/**
 * A position from which checkmate is impossible ends the game as a draw,
 * even when it arises with a check (FIDE 5.2.2 / 9.6).
 */
const ChessGame = require('../src/shared/chessGame');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });

function setup(pieces, turn) {
  const game = new ChessGame();
  const types = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight', P: 'pawn' };
  game.board = Array(8).fill(null).map(() => Array(8).fill(null));
  for (const [square, code] of Object.entries(pieces)) {
    const { row, col } = sq(square);
    game.board[row][col] = { type: types[code[1]], color: code[0] === 'w' ? 'white' : 'black' };
  }
  game.currentTurn = turn;
  game.stateManager.currentTurn = turn;
  game.castlingRights = { white: { kingside: false, queenside: false }, black: { kingside: false, queenside: false } };
  game.enPassantTarget = null;
  game._rebuildPieceLocations();
  return game;
}

describe('dead positions reached with check', () => {
  test('capturing the last piece with check leaves king and bishop vs king: draw', () => {
    // Bf3xd5+ removes Black's last piece and checks the king on a8
    const game = setup({ e1: 'wK', f3: 'wB', a8: 'bK', d5: 'bN' }, 'white');
    const result = game.makeMove({ from: sq('f3'), to: sq('d5') });
    expect(result.success).toBe(true);
    expect(game.isInCheck('black')).toBe(true);
    expect(game.gameStatus).toBe('draw');
    expect(game.winner).toBeNull();
  });

  test('a check with mating material left is still just check', () => {
    // Bf3xd5+ but White keeps a rook: checkmate is still possible
    const game = setup({ e1: 'wK', f3: 'wB', h1: 'wR', a8: 'bK', d5: 'bN' }, 'white');
    game.makeMove({ from: sq('f3'), to: sq('d5') });
    expect(game.gameStatus).toBe('check');
  });
});
