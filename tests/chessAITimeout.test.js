/**
 * Searches that run out of time must not corrupt the AI's tables or the
 * game they searched.
 */
const ChessGame = require('../src/shared/chessGame');
const ChessAI = require('../src/shared/chessAI');

const MIDGAME = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP1B1PPP/R2QKB1R w KQ - 0 8';
const KIWIPETE = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -';

// Same FEN loading as public/aiWorker.js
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

const snapshot = game => JSON.stringify({
  board: game.board,
  turn: game.currentTurn,
  castling: game.castlingRights,
  ep: game.enPassantTarget,
  status: game.gameStatus,
  history: game.moveHistory.length,
  score: game.boardScore
});

describe('ChessAI time limit', () => {
  let realNow;

  beforeEach(() => {
    realNow = Date.now.bind(Date);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Make the clock jump past the time limit once `ai` has visited `nodes` nodes
  const runOutOfTimeAfter = (ai, nodes) => {
    jest.spyOn(Date, 'now').mockImplementation(() =>
      realNow() + ((ai.nodesEvaluated || 0) > nodes ? 60 * 1000 : 0));
  };

  test('a timed-out search leaves only finite scores in the transposition table', () => {
    const ai = new ChessAI('expert');
    runOutOfTimeAfter(ai, 3000);
    ai.getBestMove(loadFen(MIDGAME));
    expect(ai.isTimeUp).toBe(true);

    const nonFinite = [...ai.transpositionTable.values()].filter(e => !Number.isFinite(e.score));
    expect(nonFinite).toEqual([]);
  });

  test('a timed-out search leaves the game exactly as it found it', () => {
    const ai = new ChessAI('expert');
    const game = loadFen(KIWIPETE);
    const before = snapshot(game);
    runOutOfTimeAfter(ai, 5000);
    ai.getBestMove(game);
    expect(ai.isTimeUp).toBe(true);
    expect(snapshot(game)).toBe(before);
  });

  test('returns a legal move even if time runs out before any depth completes', () => {
    const ai = new ChessAI('hard');
    const game = loadFen(KIWIPETE);
    runOutOfTimeAfter(ai, 0);
    const move = ai.getBestMove(game);
    const legal = game.getAllLegalMoves('white').map(m => `${m.from.row}${m.from.col}${m.to.row}${m.to.col}`);
    expect(legal).toContain(`${move.from.row}${move.from.col}${move.to.row}${move.to.col}`);
  });

  test('later searches in the same game still find a mate in one', () => {
    const ai = new ChessAI('expert');
    runOutOfTimeAfter(ai, 3000);
    ai.getBestMove(loadFen(MIDGAME));
    jest.restoreAllMocks();

    const move = ai.getBestMove(loadFen('6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1'));
    expect(move).toMatchObject({ from: { row: 7, col: 0 }, to: { row: 0, col: 0 } }); // Ra8#
  });

  test('the transposition table is bounded across searches', () => {
    const ai = new ChessAI('medium');
    for (let i = 0; i <= ChessAI.MAX_TT_ENTRIES; i++) {
      ai.transpositionTable.set(i, { depth: 0, score: 0, flag: 'exact', bestMove: null });
    }
    ai.getBestMove(new ChessGame());
    expect(ai.transpositionTable.size).toBeLessThan(ChessAI.MAX_TT_ENTRIES);
  });
});
