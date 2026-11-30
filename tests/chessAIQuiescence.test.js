/**
 * Quiescence search must not stand pat while in check, and must see quiet
 * promotions as well as captures.
 */
const ChessGame = require('../src/shared/chessGame');
const ChessAI = require('../src/shared/chessAI');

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

function quiescenceFor(game, ai = new ChessAI('medium')) {
  ai.startTime = Date.now();
  ai.timeLimit = 60 * 1000;
  ai.isTimeUp = false;
  ai.nodesEvaluated = 0;
  ai.killerMoves = [];
  const maximizing = game.currentTurn === 'white';
  return ai.quiescence(game, -Infinity, Infinity, maximizing, game.currentTurn);
}

describe('ChessAI quiescence search', () => {
  test('in check it searches the evasions instead of standing pat', () => {
    // ...Nd4-c2+ forks the king on a1 and the queen on e1: the king must
    // move and the queen is lost, although White is a queen up right now.
    // (Black's spare pawn keeps the ending a real loss, not a dead draw.)
    const game = setup({ a1: 'wK', e1: 'wQ', h8: 'bK', d4: 'bN', h7: 'bP' }, 'black');
    expect(game.makeMove({ from: sq('d4'), to: sq('c2') }).success).toBe(true);
    expect(game.gameStatus).toBe('check');

    const ai = new ChessAI('medium');
    const staticScore = ai.evaluatePosition(game);
    expect(staticScore).toBeGreaterThan(300); // queen vs knight and pawn
    expect(quiescenceFor(game, ai)).toBeLessThan(0); // queen gone, knight left
  });

  test('it sees a quiet promotion', () => {
    const game = setup({ h1: 'wK', a7: 'wP', h6: 'bK' }, 'white');
    const ai = new ChessAI('medium');
    const staticScore = ai.evaluatePosition(game);
    expect(quiescenceFor(game, ai)).toBeGreaterThan(staticScore + 500);
  });

  test('a checkmated position scores as mate', () => {
    const game = new ChessGame();
    for (const [f, t] of [['f2', 'f3'], ['e7', 'e5'], ['g2', 'g4'], ['d8', 'h4']]) game.makeMove({ from: sq(f), to: sq(t) });
    expect(game.gameStatus).toBe('checkmate');
    expect(quiescenceFor(game)).toBe(-10000);
  });
});
