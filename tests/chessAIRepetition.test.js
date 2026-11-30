/**
 * The AI search scores a move that completes a threefold repetition as a
 * draw when it is given the game's position history.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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

const prepare = ai => {
  ai.startTime = Date.now();
  ai.timeLimit = 60 * 1000;
  ai.isTimeUp = false;
  ai.nodesEvaluated = 0;
  ai.killerMoves = [];
};

describe('AI repetition awareness', () => {
  const PIECES = { g1: 'wK', d1: 'wQ', h8: 'bK', a7: 'bP' };
  const move = { from: sq('d1'), to: sq('d2') };

  test('a move that would be the third occurrence of a position scores as a draw', () => {
    // The position after Qd2 has already occurred twice in this game
    const probe = setup(PIECES, 'white');
    probe.makeMove(move);
    const key = probe.stateManager.positionHistory[probe.stateManager.positionHistory.length - 1];

    const fresh = setup(PIECES, 'white');
    const ai = new ChessAI('medium');
    prepare(ai);
    const withoutHistory = ai.minimax(fresh, move, 0, false, -Infinity, Infinity);
    expect(withoutHistory).toBeGreaterThan(500); // a queen up

    const repeated = setup(PIECES, 'white');
    repeated.stateManager.positionHistory.push(key, key);
    const ai2 = new ChessAI('medium');
    prepare(ai2);
    expect(ai2.minimax(repeated, move, 0, false, -Infinity, Infinity)).toBe(0);
  });

  test('the worker loads the history and clock it is sent', () => {
    const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    const posted = [];
    const context = { console };
    context.self = context;
    context.globalThis = context;
    context.postMessage = message => posted.push(message);
    context.importScripts = () => vm.runInContext(read('shared.bundle.js'), context);
    vm.createContext(context);
    vm.runInContext(read('aiWorker.js'), context);

    // Spy on the engine the worker creates
    const games = [];
    const RealChessGame = context.ChessGame;
    context.ChessGame = function (...args) { const g = new RealChessGame(...args); games.push(g); return g; };

    context.onmessage({ data: { type: 'INIT', data: { difficulty: 'medium' } } });
    const history = ['a', 'b', 'c'];
    context.onmessage({ data: { type: 'CALCULATE_MOVE', data: {
      fen: '6k1/p7/8/8/8/8/8/3Q2K1 w - -', requestId: 7, history, halfMoveClock: 42
    } } });
    expect(posted.find(m => m.type === 'MOVE_CALCULATED').data.requestId).toBe(7);
    const engine = games[0];
    expect(engine.stateManager.positionHistory).toEqual(history);
    expect(engine.halfMoveClock).toBe(42);
  });
});
