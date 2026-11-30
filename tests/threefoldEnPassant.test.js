/**
 * Threefold repetition and the en passant square (FIDE 9.2.2: positions are
 * the same unless the possible moves differ, so an en passant square only
 * matters when an en passant capture is actually legal).
 */
const ChessGame = require('../src/shared/chessGame');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });

function play(game, moves) {
  const statuses = [];
  for (const m of moves) {
    const result = game.makeMove({ from: sq(m.slice(0, 2)), to: sq(m.slice(2, 4)) });
    if (!result.success) throw new Error(`${m}: ${result.message}`);
    statuses.push(game.gameStatus);
  }
  return statuses;
}

// Place pieces (e.g. { a5: 'wK', h5: 'bR' }) with `turn` to move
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

const KNIGHT_SHUFFLE = ['g1f3', 'g8f6', 'f3g1', 'f6g8'];

describe('threefold repetition and en passant', () => {
  test('a double push nobody can capture does not make a new position', () => {
    const game = new ChessGame();
    // Third occurrence of the position after 1.e4 (no black pawn can take e3)
    // 1.e4 Nf6 2.Nf3 Ng8 3.Ng1 Nf6 4.Nf3 Ng8 5.Ng1
    const statuses = play(game, ['e2e4', 'g8f6', 'g1f3', 'f6g8', 'f3g1', 'g8f6', 'g1f3', 'f6g8', 'f3g1']);
    expect(statuses[statuses.length - 1]).toBe('draw');
  });

  test('a capturable en passant square keeps positions distinct', () => {
    const game = new ChessGame();
    // After 2...d5 white can play exd6 e.p.; the same placement later,
    // without that capture available, is a different position
    play(game, ['e2e4', 'a7a6', 'e4e5', 'd7d5']);
    play(game, KNIGHT_SHUFFLE);
    const second = play(game, KNIGHT_SHUFFLE);
    // Only the second occurrence without e.p. (ignoring e.p. would make it the third)
    expect(second[3]).toBe('active');
    // The knight shuffle's own positions do reach their third occurrence next
    expect(play(game, ['g1f3'])[0]).toBe('draw');
  });

  test('an en passant capture that would expose the king does not count', () => {
    // b5xc6 e.p. would open the fifth rank from h5 to the king on a5
    const game = setup({ a5: 'wK', b5: 'wP', g1: 'wN', e8: 'bK', c7: 'bP', h5: 'bR', g8: 'bN' }, 'black');
    play(game, ['c7c5']);
    expect(game.enPassantTarget).toEqual(sq('c6'));
    const statuses = play(game, [...KNIGHT_SHUFFLE, ...KNIGHT_SHUFFLE]);
    expect(statuses[statuses.length - 1]).toBe('draw');
  });

  test('the en passant square itself is still tracked for move generation', () => {
    const game = new ChessGame();
    play(game, ['e2e4', 'a7a6', 'e4e5', 'd7d5']);
    const captures = game.getAllLegalMoves('white', null, { capturesOnly: true })
      .map(m => `${m.from.row}${m.from.col}${m.to.row}${m.to.col}`);
    expect(captures).toContain('3423'); // exd6 e.p.
  });
});
