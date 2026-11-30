/**
 * En passant is available only to a pawn standing beside the enemy pawn
 * that just double-pushed - not, say, to the pushing side's own pawns.
 */
const ChessGame = require('../src/shared/chessGame');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });
const name = p => 'abcdefgh'[p.col] + (8 - p.row);

function play(game, moves) {
  for (const m of moves) {
    const r = game.makeMove({ from: sq(m.slice(0, 2)), to: sq(m.slice(2, 4)) });
    if (!r.success) throw new Error(`${m}: ${r.message}`);
  }
}

describe('en passant eligibility', () => {
  test('right after 1.e4, white pawns are not offered a capture onto e3', () => {
    const game = new ChessGame();
    play(game, ['e2e4']);
    expect(game.enPassantTarget).toEqual(sq('e3'));

    const toE3 = game.getAllLegalMoves('white').filter(m => name(m.to) === 'e3' && m.piece === 'pawn');
    expect(toE3).toEqual([]);
    for (const from of ['d2', 'f2']) {
      const pseudo = game.generatePossibleMoves(sq(from), game.board[sq(from).row][sq(from).col]).map(name);
      expect(pseudo).not.toContain('e3');
    }
  });

  test('the same holds for black pawns after a black double push', () => {
    const game = new ChessGame();
    play(game, ['g1f3', 'd7d5']);
    expect(game.enPassantTarget).toEqual(sq('d6'));
    for (const from of ['c7', 'e7']) {
      const pseudo = game.generatePossibleMoves(sq(from), game.board[sq(from).row][sq(from).col]).map(name);
      expect(pseudo).not.toContain('d6');
    }
  });

  test('pseudo-legal mobility no longer counts phantom captures', () => {
    const game = new ChessGame();
    play(game, ['e2e4']);
    const ChessAI = require('../src/shared/chessAI');
    let pawnMoves = 0;
    for (const from of game.pieceLocations.white) {
      const piece = game.board[from.row][from.col];
      if (piece.type === 'pawn') pawnMoves += game.generatePossibleMoves(from, piece).length;
    }
    // 7 unmoved pawns x 2 pushes + e4 pawn's single push
    expect(pawnMoves).toBe(15);
    expect(new ChessAI('hard').countPseudoLegalMoves(game, 'white')).toBeGreaterThan(0);
  });

  test('a pawn beside the double-pushed pawn can still capture en passant', () => {
    const game = new ChessGame();
    play(game, ['e2e4', 'a7a6', 'e4e5', 'd7d5']);
    const pawn = game.board[sq('e5').row][sq('e5').col];
    expect(game.generatePossibleMoves(sq('e5'), pawn).map(name)).toContain('d6');
    const result = game.makeMove({ from: sq('e5'), to: sq('d6') });
    expect(result.success).toBe(true);
    expect(game.board[sq('d5').row][sq('d5').col]).toBeNull(); // captured pawn removed
  });
});
