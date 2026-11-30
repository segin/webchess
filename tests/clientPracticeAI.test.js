/**
 * Practice mode against the AI web worker, with the real public/ files in
 * jsdom and a scripted stand-in for the worker.
 */
const { createClient } = require('./helpers/clientHarness');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });

describe('practice mode AI', () => {
  let harness;
  let client;

  // Configure the practice screen and start a game
  const start = (white, black) => {
    const pick = (id, kind) => {
      const select = harness.document.getElementById(id);
      select.value = kind === 'human' ? 'human' : [...select.options].map(o => o.value).find(v => v.startsWith('ai-'));
    };
    pick('whitePlayerType', white);
    pick('blackPlayerType', black);
    client.startPracticeGame();
  };
  const worker = color => harness.workers.find(w => w.messages.some(m => m.type === 'INIT') && w === client[`${color}AIWorker`]);
  const requests = w => w.messages.filter(m => m.type === 'CALCULATE_MOVE');
  const reply = (w, move, extra = {}) => {
    const last = requests(w).slice(-1)[0];
    w.reply({ type: 'MOVE_CALCULATED', data: { move: { from: sq(move.slice(0, 2)), to: sq(move.slice(2, 4)) }, requestId: last && last.data.requestId, ...extra } });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    harness = createClient();
    ({ client } = harness);
  });

  afterEach(() => {
    harness.close();
    jest.useRealTimers();
  });

  test('the AI replies when it is in check', () => {
    start('human', 'ai');
    const black = worker('black');
    client.makeMove(sq('e2'), sq('e4'));
    jest.advanceTimersByTime(2000);
    reply(black, 'f7f6');
    client.makeMove(sq('d1'), sq('h5')); // check
    expect(client.chess.gameStatus).toBe('check');
    jest.advanceTimersByTime(2000);
    expect(requests(black)).toHaveLength(2);
  });
});

describe('AI request matching', () => {
  let harness;
  let client;

  beforeEach(() => {
    jest.useFakeTimers();
    harness = createClient();
    ({ client } = harness);
    harness.document.getElementById('whitePlayerType').value =
      [...harness.document.getElementById('whitePlayerType').options].map(o => o.value).find(v => v.startsWith('ai-'));
    harness.document.getElementById('blackPlayerType').value =
      [...harness.document.getElementById('blackPlayerType').options].map(o => o.value).find(v => v.startsWith('ai-'));
    client.startPracticeGame(); // AI vs AI
    jest.advanceTimersByTime(600); // white's first request
  });

  afterEach(() => {
    harness.close();
    jest.useRealTimers();
  });

  const white = () => client.whiteAIWorker;
  const requests = w => w.messages.filter(m => m.type === 'CALCULATE_MOVE');
  const moveReply = (requestId, from, to) => ({
    type: 'MOVE_CALCULATED',
    data: { move: { from: sq(from), to: sq(to) }, requestId }
  });

  test('requests carry the position history and 50-move clock', () => {
    const [request] = requests(white());
    expect(request.data.history).toEqual(client.chess.stateManager.positionHistory);
    expect(request.data.history.length).toBeGreaterThan(0);
    expect(request.data.halfMoveClock).toBe(0);
  });

  test('Step while the AI is already thinking does not send a duplicate request', () => {
    expect(requests(white())).toHaveLength(1);
    client.stepAI();
    client.toggleAIPause();
    client.toggleAIPause();
    expect(requests(white())).toHaveLength(1);
  });

  test('a duplicate or unknown reply is ignored instead of reported as an invalid move', () => {
    const { requestId } = requests(white())[0].data;
    white().reply(moveReply(requestId, 'e2', 'e4'));
    white().reply(moveReply(requestId, 'd2', 'd4')); // duplicate of an answered request
    white().reply(moveReply(999, 'g1', 'f3')); // never requested
    expect(client.chess.moveHistory).toHaveLength(1);
    expect(harness.document.body.textContent).not.toMatch(/Invalid move/i);
  });

  test('a reply computed for an earlier position is not played', () => {
    const { requestId } = requests(white())[0].data;
    // The position changes before the reply arrives (e.g. a new game)
    client.chess.makeMove({ from: sq('e2'), to: sq('e4') });
    white().reply(moveReply(requestId, 'd2', 'd4'));
    expect(client.chess.moveHistory).toHaveLength(1);
  });
});

describe('AI worker protocol', () => {
  test('the worker echoes the request ID with its move', () => {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');
    const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    const posted = [];
    const context = { console };
    context.self = context;
    context.globalThis = context;
    context.postMessage = message => posted.push(message);
    context.importScripts = () => vm.runInContext(read('shared.bundle.js'), context);
    vm.createContext(context);
    vm.runInContext(read('aiWorker.js'), context);

    context.onmessage({ data: { type: 'INIT', data: { difficulty: 'easy' } } });
    context.onmessage({ data: { type: 'CALCULATE_MOVE', data: { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -', requestId: 42 } } });
    const reply = posted.find(m => m.type === 'MOVE_CALCULATED');
    expect(reply.data.requestId).toBe(42);
    expect(reply.data.move).toHaveProperty('from');
  });
});

describe('leaving a practice game', () => {
  let harness;
  let client;

  beforeEach(() => {
    jest.useFakeTimers();
    harness = createClient();
    ({ client } = harness);
    for (const id of ['whitePlayerType', 'blackPlayerType']) {
      const select = harness.document.getElementById(id);
      select.value = [...select.options].map(o => o.value).find(v => v.startsWith('ai-'));
    }
    client.startPracticeGame(); // AI vs AI
    jest.advanceTimersByTime(600);
  });

  afterEach(() => {
    harness.close();
    jest.useRealTimers();
  });

  const allRequests = () => [client.whiteAIWorker, client.blackAIWorker]
    .flatMap(w => w.messages.filter(m => m.type === 'CALCULATE_MOVE'));
  const isVisible = id => !harness.document.getElementById(id).classList.contains('hidden');

  test('stops the AI, and resuming starts it again', () => {
    const [first] = allRequests();
    client.leaveGame();
    expect(isVisible('main-menu')).toBe(true);

    // The reply already in flight and the timers that follow change nothing
    client.whiteAIWorker.reply({ type: 'MOVE_CALCULATED', data: { move: { from: sq('e2'), to: sq('e4') }, requestId: first.data.requestId } });
    jest.advanceTimersByTime(10000);
    expect(client.chess.moveHistory).toHaveLength(0);
    expect(allRequests()).toHaveLength(1);
    expect(isVisible('game-end-screen')).toBe(false);

    client.resumeGame();
    jest.advanceTimersByTime(600);
    const requests = allRequests();
    expect(requests).toHaveLength(2);
    client.whiteAIWorker.reply({ type: 'MOVE_CALCULATED', data: { move: { from: sq('e2'), to: sq('e4') }, requestId: requests[1].data.requestId } });
    expect(client.chess.moveHistory).toHaveLength(1);
  });
});

describe('AI worker failures', () => {
  let harness;
  let client;

  beforeEach(() => {
    jest.useFakeTimers();
    harness = createClient();
    ({ client } = harness);
    harness.document.getElementById('whitePlayerType').value = 'human';
    const black = harness.document.getElementById('blackPlayerType');
    black.value = [...black.options].map(o => o.value).find(v => v.startsWith('ai-'));
    client.startPracticeGame(); // human (white) vs AI (black)
    client.makeMove(sq('e2'), sq('e4'));
    jest.advanceTimersByTime(2000); // black's request
  });

  afterEach(() => {
    harness.close();
    jest.useRealTimers();
  });

  const black = () => client.blackAIWorker;
  const lastRequest = w => w.messages.filter(m => m.type === 'CALCULATE_MOVE').slice(-1)[0];
  const isVisible = id => !harness.document.getElementById(id).classList.contains('hidden');
  const fail = w => w.reply({ type: 'ERROR', error: 'boom', requestId: lastRequest(w).data.requestId });

  test('a failed request restarts the worker and retries once by itself', () => {
    const first = black();
    fail(first);
    expect(first.terminated).toBe(true);
    expect(black()).not.toBe(first);
    expect(black().messages.map(m => m.type)).toEqual(['INIT', 'CALCULATE_MOVE']);
    expect(harness.document.body.textContent).not.toMatch(/could not move/);
  });

  test('a crashed worker (onerror) is handled the same way', () => {
    const first = black();
    first.onerror({ message: 'Script error', preventDefault() {} });
    expect(black()).not.toBe(first);
    expect(lastRequest(black())).toBeDefined();
  });

  test('a missing move counts as a failure', () => {
    const first = black();
    first.reply({ type: 'MOVE_CALCULATED', data: { move: null, requestId: lastRequest(first).data.requestId } });
    expect(black()).not.toBe(first);
  });

  test('an error for an old request is ignored', () => {
    const first = black();
    first.reply({ type: 'ERROR', error: 'late', requestId: 999 });
    expect(black()).toBe(first);
  });

  test('if the retry fails too, the player is told and Resume retries', () => {
    fail(black());
    fail(black());
    expect(harness.document.body.textContent).toMatch(/could not move/);
    expect(isVisible('ai-controls')).toBe(true);
    expect(harness.document.getElementById('pause-ai-btn').textContent).toBe('Resume');

    client.toggleAIPause(); // Resume
    const request = lastRequest(black());
    expect(request).toBeDefined();
    black().reply({ type: 'MOVE_CALCULATED', data: { move: { from: sq('e7'), to: sq('e5') }, requestId: request.data.requestId } });
    expect(client.chess.moveHistory).toHaveLength(2);
    expect(isVisible('ai-controls')).toBe(false); // human vs AI: controls hidden again
  });
});
