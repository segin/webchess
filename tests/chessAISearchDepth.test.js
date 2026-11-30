/**
 * Search efficiency: the AI's move generation avoids work it does not need,
 * so higher difficulties actually search deeper than medium.
 */
const ChessGame = require('../src/shared/chessGame');
const ChessAI = require('../src/shared/chessAI');

const MIDGAME = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP1B1PPP/R2QKB1R w KQ - 0 8';
const KIWIPETE = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -';

function loadFen(fen) {
  const game = new ChessGame();
  const [board, turn, castling = '-', ep = '-'] = fen.split(' ');
  const types = { p: 'pawn', r: 'rook', n: 'knight', b: 'bishop', q: 'queen', k: 'king' };
  game.board = Array(8).fill(null).map(() => Array(8).fill(null));
  board.split('/').forEach((row, r) => {
    let c = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) c += Number(ch);
      else game.board[r][c++] = { type: types[ch.toLowerCase()], color: ch === ch.toUpperCase() ? 'white' : 'black' };
    }
  });
  game.currentTurn = turn === 'w' ? 'white' : 'black';
  game.stateManager.currentTurn = game.currentTurn;
  game.castlingRights = {
    white: { kingside: castling.includes('K'), queenside: castling.includes('Q') },
    black: { kingside: castling.includes('k'), queenside: castling.includes('q') }
  };
  game.enPassantTarget = ep !== '-' ? { row: 8 - Number(ep[1]), col: ep.charCodeAt(0) - 97 } : null;
  game._rebuildPieceLocations();
  return game;
}

const key = m => `${m.from.row}${m.from.col}-${m.to.row}${m.to.col}`;

describe('legal move generation options', () => {
  test.each([
    ['kiwipete', KIWIPETE],
    ['en passant available', 'rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6']
  ])('capturesOnly returns exactly the captures (%s)', (_label, fen) => {
    const game = loadFen(fen);
    const ep = game.enPassantTarget;
    const expected = game.getAllLegalMoves('white')
      .filter(m => game.board[m.to.row][m.to.col] ||
        (m.piece === 'pawn' && m.from.col !== m.to.col && ep && ep.row === m.to.row && ep.col === m.to.col))
      .map(key).sort();
    const captures = game.getAllLegalMoves('white', null, { capturesOnly: true }).map(key).sort();
    expect(captures).toEqual(expected);
    expect(captures.length).toBeGreaterThan(0);
  });

  test('the en passant capture is included', () => {
    const game = loadFen('rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6');
    const captures = game.getAllLegalMoves('white', null, { capturesOnly: true }).map(key);
    expect(captures).toContain('34-23'); // exd6 e.p.
  });

  test('notation: false returns the same moves without notation', () => {
    const game = loadFen(KIWIPETE);
    const full = game.getAllLegalMoves('white');
    const bare = game.getAllLegalMoves('white', null, { notation: false });
    expect(bare.map(key)).toEqual(full.map(key));
    expect(bare.every(m => m.notation === null)).toBe(true);
    expect(full.every(m => typeof m.notation === 'string')).toBe(true);
  });
});

describe('search depth by difficulty', () => {
  test('pseudo-legal mobility counts every generated move', () => {
    const game = loadFen(MIDGAME);
    const ai = new ChessAI('hard');
    let expected = 0;
    for (const from of game.pieceLocations.white) {
      expected += game.generatePossibleMoves(from, game.board[from.row][from.col]).length;
    }
    expect(ai.countPseudoLegalMoves(game, 'white')).toBe(expected);
  });

  test('a search generates full move lists at most once per node', () => {
    // Deterministic stand-in for a timing test (wall-clock speed varies a
    // lot between plain Node, Jest and CI). Before this change, hard/expert
    // evaluation generated two full legal move lists per leaf for mobility,
    // which cost most of the search time and kept them no deeper than medium.
    jest.spyOn(Date, 'now').mockReturnValue(1e12); // never time out
    try {
      const game = loadFen(MIDGAME);
      const ai = new ChessAI('hard');
      const calls = [];
      const generate = game.getAllLegalMoves.bind(game);
      game.getAllLegalMoves = (color, inCheck, options = {}) => {
        calls.push(options);
        return generate(color, inCheck, options);
      };
      let nodes = 0;
      const minimax = ai.minimax.bind(ai);
      ai.minimax = (...args) => { nodes++; return minimax(...args); };

      ai.getBestMove(game);
      expect(ai.lastCompletedDepth).toBe(4);
      expect(calls.every(o => o.notation === false)).toBe(true);
      const fullLists = calls.filter(o => !o.capturesOnly).length;
      expect(fullLists).toBeLessThanOrEqual(nodes + 1); // + the root
    } finally {
      jest.restoreAllMocks();
    }
  });
});
