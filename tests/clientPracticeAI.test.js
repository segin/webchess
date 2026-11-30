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
