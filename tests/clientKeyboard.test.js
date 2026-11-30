/**
 * The board can be played from the keyboard, as its help text promises.
 * Real public/ files in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

const sq = s => ({ row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 });

describe('keyboard play', () => {
  let harness;
  let client;
  let document;

  const squareEl = name => document.querySelector(`.chess-square[data-row="${sq(name).row}"][data-col="${sq(name).col}"]`);
  const press = (key, target = document.activeElement) =>
    target.dispatchEvent(new harness.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const focusedName = () => {
    const el = document.activeElement;
    return 'abcdefgh'[Number(el.dataset.col)] + (8 - Number(el.dataset.row));
  };

  const startSelfPractice = () => {
    document.getElementById('whitePlayerType').value = 'human';
    document.getElementById('blackPlayerType').value = 'human';
    client.startPracticeGame();
  };

  beforeEach(() => {
    harness = createClient();
    ({ client, document } = harness);
  });

  afterEach(() => harness.close());

  test('the board has one tab stop and labelled grid cells', () => {
    startSelfPractice();
    const squares = [...document.querySelectorAll('.chess-square')];
    expect(squares).toHaveLength(64);
    expect(squares.filter(s => s.tabIndex === 0)).toEqual([squareEl('e1')]);
    expect(squares.every(s => s.getAttribute('role') === 'gridcell')).toBe(true);
    expect(document.querySelectorAll('#chess-board [role="row"]')).toHaveLength(8);
    expect(squareEl('e2').getAttribute('aria-label')).toBe('e2, white pawn');
    expect(squareEl('e4').getAttribute('aria-label')).toBe('e4');
    // The help text the board points to survives the board being built
    expect(document.getElementById('board-help')).not.toBeNull();
  });

  test('arrow keys move, Enter selects and then moves', () => {
    startSelfPractice();
    squareEl('e1').focus();
    press('ArrowUp');
    expect(focusedName()).toBe('e2');
    press('Enter');
    expect(client.selectedSquare).toEqual(sq('e2'));
    press('ArrowUp');
    press('ArrowUp');
    expect(focusedName()).toBe('e4');
    press(' ');
    expect(client.chess.moveHistory).toHaveLength(1);
    expect(client.gameState.board[sq('e4').row][sq('e4').col]).toMatchObject({ type: 'pawn', color: 'white' });
  });

  test('Escape cancels a selection', () => {
    startSelfPractice();
    squareEl('e1').focus();
    press('ArrowUp');
    press('Enter');
    press('Escape');
    expect(client.selectedSquare).toBeNull();
  });

  test('on a board flipped for Black, up is toward White', () => {
    harness.socket.serverEmit('game-joined', { gameId: 'AAAAAA', color: 'black' });
    harness.socket.serverEmit('game-start', { gameId: 'AAAAAA', gameState: new harness.window.ChessGame().getGameState() });
    expect(squareEl('e8').tabIndex).toBe(0);
    squareEl('e8').focus();
    press('ArrowUp');
    expect(focusedName()).toBe('e7');
    press('ArrowLeft');
    expect(focusedName()).toBe('f7');
  });

  describe('promotion by keyboard', () => {
    const promotionPosition = () => {
      startSelfPractice();
      const board = Array(8).fill(null).map(() => Array(8).fill(null));
      board[sq('a7').row][sq('a7').col] = { type: 'pawn', color: 'white' };
      board[sq('e1').row][sq('e1').col] = { type: 'king', color: 'white' };
      board[sq('h5').row][sq('h5').col] = { type: 'king', color: 'black' };
      // (keeps a knight promotion from being a dead, drawn position)
      board[sq('h7').row][sq('h7').col] = { type: 'pawn', color: 'black' };
      client.chess.loadFromState({ board, currentTurn: 'white', castlingRights: { white: {}, black: {} } });
      client.gameState = client.normalizeGameState(client.chess.getGameState());
      client.updateGameBoard();
      // a7 -> a8
      client.setKeyboardCursor(sq('a7'), true);
      press('Enter');
      press('ArrowUp');
      press('Enter');
    };
    const modalOpen = () => !document.getElementById('promotion-modal').classList.contains('hidden');

    test('every piece can be reached and focus starts on the queen', () => {
      promotionPosition();
      expect(modalOpen()).toBe(true);
      const buttons = [...document.querySelectorAll('.promotion-piece')];
      expect(buttons.map(b => b.tabIndex)).toEqual([0, 0, 0, 0]);
      expect(document.activeElement.dataset.piece).toBe('queen');
    });

    test('Escape cancels without moving', () => {
      promotionPosition();
      press('Escape');
      expect(modalOpen()).toBe(false);
      expect(client.pendingPromotionMove).toBeNull();
      expect(client.chess.moveHistory).toHaveLength(0);
      expect(focusedName()).toBe('a8');
    });

    test('the Cancel button cancels, and an under-promotion can be chosen', () => {
      promotionPosition();
      document.getElementById('promotion-cancel').click();
      expect(modalOpen()).toBe(false);
      expect(client.chess.moveHistory).toHaveLength(0);

      client.setKeyboardCursor(sq('a7'), true);
      press('Enter');
      press('ArrowUp');
      press('Enter');
      document.querySelector('.promotion-piece[data-piece="knight"]').click();
      expect(client.gameState.board[sq('a8').row][sq('a8').col]).toMatchObject({ type: 'knight', color: 'white' });
    });
  });
});
