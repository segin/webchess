// vim: sw=4 ts=4 et fenc=utf-8 ft=javascript
class WebChessClient {
  constructor() {
    this.socket = null;
    this.currentGameId = null;
    this.playerColor = null;
    this.gameState = null;
    this.selectedSquare = null;
    this.validMoves = [];
    this.isPracticeMode = false;
    this.practiceMode = 'self'; // 'self', 'ai-white', 'ai-black', 'ai-vs-ai'
    this.players = null; // { white: {type, difficulty?}, black: {type, difficulty?} }
    this.chess = null; // Local ChessGame engine (practice mode only)
    this.whiteAIWorker = null;
    this.blackAIWorker = null;
    this.aiPaused = false;
    this.aiMoveDelay = 1000; // 1 second delay for AI moves
    this.pendingPromotionMove = null;
    this.awaitingResume = false;
    this.keyboardCursor = null; // board square with keyboard focus: { row, col }
    this.currentGameStatus = null; // 'waiting' | 'active' for the current multiplayer game
    this.aiRequest = null; // outstanding AI move request: { id, fen }
    this.aiRequestCounter = 0;
    this.aiSuspended = false; // practice game left for the menu: AI stays quiet until resumed
    this.aiRetriedFen = null; // position whose AI request was already retried after a failure
    this.aiFailed = false; // AI gave up on the current position; Resume retries
    this.pendingResignGameId = null; // saved game to resign once a new join succeeds

    // Make this instance globally accessible for testing
    window.webChessClient = this;
    this.initializeSocket();
    this.initializeEventListeners();
    this.setupSocketListeners();
    if (!this.socket) this.updateConnectionStatus('disconnected');
    this.loadSessionFromStorage();
  }

  initializeSocket() {
    // Storage can be blocked (privacy settings, some embedded browsers).
    // Multiplayer still works; the session just won't survive a reload.
    try {
      this.sessionToken = localStorage.getItem('webchess_session_token');
    } catch (error) {
      console.warn('Session storage unavailable:', error);
      this.sessionToken = null;
    }
    if (typeof io !== 'function') {
      console.error('Socket.IO client not loaded');
      this.socket = null;
      return;
    }
    try {
      // socket.io-client re-sends `auth` on every reconnect. A function is
      // re-evaluated each time, so the token the server issued (not the
      // null a first visit starts with) is what identifies us afterwards.
      this.socket = io({
        auth: cb => cb({ token: this.sessionToken })
      });
    } catch (error) {
      console.error('Could not create the server connection:', error);
      this.socket = null;
      return;
    }
    this.socket.on('session-token', data => {
      this.sessionToken = data.token;
      try {
        localStorage.setItem('webchess_session_token', data.token);
        console.log('Session token persisted');
      } catch (error) {
        console.warn('Unable to persist the session token:', error);
      }
    });
  }

  // Shown when multiplayer is attempted without a server connection object
  showNoServerMessage() {
    this.showStatusMessage("Can't reach the game server. Check your connection and reload the page.", '#ff4444');
  }

  initializeEventListeners() {
    // Main menu buttons
    document.getElementById('resume-btn').addEventListener('click', () => this.resumeGame());
    document.getElementById('host-btn').addEventListener('click', () => this.hostGame());
    document.getElementById('join-btn').addEventListener('click', () => this.showJoinScreen());
    document.getElementById('practice-btn').addEventListener('click', () => this.showPracticeScreen());

    // Host screen
    document.getElementById('cancel-host-btn').addEventListener('click', () => this.showMainMenu());

    // Join screen
    document.getElementById('join-game-btn').addEventListener('click', () => this.joinGame());
    document.getElementById('cancel-join-btn').addEventListener('click', () => this.showMainMenu());
    document.getElementById('game-id-input').addEventListener('keypress', e => {
      if (e.key === 'Enter') this.joinGame();
    });

    // Practice screen
    document.getElementById('start-practice-btn').addEventListener('click', () => this.startPracticeGame());
    document.getElementById('cancel-practice-btn').addEventListener('click', () => this.showMainMenu());

    // Game screen
    document.getElementById('resign-btn').addEventListener('click', () => this.resignGame());
    document.getElementById('leave-game-btn').addEventListener('click', () => this.leaveGame());
    document.getElementById('debug-dump-btn').addEventListener('click', () => this.debugDumpGameState());

    // AI controls
    document.getElementById('pause-ai-btn').addEventListener('click', () => this.toggleAIPause());
    document.getElementById('step-ai-btn').addEventListener('click', () => this.stepAI());

    // Chat controls
    document.getElementById('send-chat-btn').addEventListener('click', () => this.sendChatMessage());
    document.getElementById('chat-input').addEventListener('keypress', e => {
      if (e.key === 'Enter') this.sendChatMessage();
    });

    // Mobile chat controls
    document.getElementById('mobile-chat-toggle').addEventListener('click', () => this.toggleMobileChat());
    document.getElementById('mobile-chat-close').addEventListener('click', () => this.closeMobileChat());
    document.getElementById('mobile-send-chat-btn').addEventListener('click', () => this.sendMobileChatMessage());
    document.getElementById('mobile-chat-input').addEventListener('keypress', e => {
      if (e.key === 'Enter') this.sendMobileChatMessage();
    });

    // Fullscreen control
    document.getElementById('fullscreen-btn').addEventListener('click', () => this.toggleFullscreen());

    // Game end screen
    document.getElementById('new-game-btn').addEventListener('click', () => this.showMainMenu());
    document.getElementById('back-to-menu-btn').addEventListener('click', () => this.showMainMenu());

    // Promotion modal
    document.querySelectorAll('.promotion-piece').forEach(piece => {
      piece.addEventListener('click', e => this.selectPromotion(e.currentTarget.dataset.piece));
    });
    document.getElementById('promotion-cancel').addEventListener('click', () => this.cancelPromotion());
    document.getElementById('promotion-modal').addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.cancelPromotion();
      }
    });

    // Keyboard play on the board
    document.getElementById('chess-board').addEventListener('keydown', e => this.handleBoardKey(e));
  }

  // Game broadcasts carry the gameId they belong to. Ignore events for any
  // game other than the one being played (e.g. a game left earlier).
  isCurrentGameEvent(data) {
    return !!data && !this.isPracticeMode && !!this.currentGameId && data.gameId === this.currentGameId;
  }

  setupSocketListeners() {
    if (!this.socket) return;
    this.socket.on('game-created', data => {
      this.currentGameId = data.gameId;
      this.currentGameStatus = 'waiting';
      this.playerColor = 'white';
      this.isPracticeMode = false;
      this.saveSessionToStorage();
      this.showHostScreen(data.gameId);
    });
    this.socket.on('game-joined', data => {
      // A join started while another game was saved: that game is only
      // resigned now that the new join has succeeded
      const previousGameId = this.pendingResignGameId;
      this.pendingResignGameId = null;
      if (previousGameId && previousGameId !== data.gameId) {
        if (this.socket) this.socket.emit('resign', { gameId: previousGameId });
        this.clearGameSession();
      }
      this.currentGameId = data.gameId;
      this.currentGameStatus = data.gameStatus || 'active';
      if (data.color) this.playerColor = data.color;
      this.isPracticeMode = false;
      this.saveSessionToStorage();

      // Sent on rejoin too: if a game state is included, resync the board fully
      if (data.gameState) {
        this.gameState = this.normalizeGameState(data.gameState);
        this.showGameScreen();
        this.updateGameBoard();
        if (this.socket) this.socket.emit('get-chat-history', {
          gameId: this.currentGameId
        });
      }
    });
    this.socket.on('opponent-joined', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.showGameScreen();

      // Request chat history when opponent joins
      if (!this.isPracticeMode && this.socket) {
        this.socket.emit('get-chat-history', {
          gameId: this.currentGameId
        });
      }
    });
    this.socket.on('game-start', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.currentGameStatus = 'active';
      this.gameState = this.normalizeGameState(data.gameState);
      this.showGameScreen();
      this.updateGameBoard();

      // Request chat history for the game
      if (!this.isPracticeMode && this.socket) {
        this.socket.emit('get-chat-history', {
          gameId: this.currentGameId
        });
      }
    });
    this.socket.on('move-made', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.gameState = this.normalizeGameState(data.gameState);
      this.clearSelection();
      this.updateGameBoard();
      this.updateGameStatus();
      this.addMoveToHistory(data.move);
    });
    this.socket.on('game-end', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.showGameEndScreen(data.status, data.winner);
      // Clear session since game has ended
      this.clearGameSession();
    });
    this.socket.on('join-error', data => {
      // The saved game (if any) stays untouched when a join fails
      this.pendingResignGameId = null;
      this.showJoinError(data.message);
    });
    this.socket.on('host-error', data => {
      this.showStatusMessage(data.message || 'Unable to host game', '#ff4444');
      this.showMainMenu();
    });
    this.socket.on('move-error', data => {
      this.showMoveError(data.message);
    });
    this.socket.on('connect', () => {
      this.updateConnectionStatus('connected');
    });
    this.socket.on('disconnect', () => {
      this.updateConnectionStatus('disconnected');
    });
    // The server could not be reached (socket.io keeps retrying)
    this.socket.on('connect_error', () => {
      this.updateConnectionStatus('disconnected');
    });
    // Socket.IO v4: 'reconnect' fires on the Manager, not the Socket
    if (this.socket.io && typeof this.socket.io.on === 'function') {
      this.socket.io.on('reconnect', () => {
        this.updateConnectionStatus('connected');
        if (this.currentGameId && !this.isPracticeMode) {
          this.validateSession();
        }
      });
    }
    this.socket.on('opponent-disconnected', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.showStatusMessage('Opponent disconnected. Waiting for them to reconnect...', '#ff9800');
    });
    this.socket.on('opponent-left', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.showStatusMessage('Opponent left the game. They have 15 minutes to return.', '#ff9800');
    });
    this.socket.on('opponent-reconnected', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.showStatusMessage('Opponent reconnected.', '#4caf50');
    });
    this.socket.on('chat-message', data => {
      if (!this.isCurrentGameEvent(data)) return;
      this.addChatMessage(data.message, data.sender, data.isOwn);
      // Also add to mobile chat
      this.addMobileChatMessage(data.message, data.sender, data.isOwn);
    });
    this.socket.on('chat-history', data => {
      if (data.gameId === this.currentGameId) {
        this.clearChat();
        // Clear mobile chat too
        const mobileMessages = document.getElementById('mobile-chat-messages');
        mobileMessages.innerHTML = '';
        data.messages.forEach(msg => {
          this.addChatMessage(msg.message, msg.sender, msg.isOwn);
          this.addMobileChatMessage(msg.message, msg.sender, msg.isOwn);
        });
      }
    });
    this.socket.on('session-validation', data => {
      if (!data) return;
      // A late reply must not touch a practice game or a different game
      if (this.isPracticeMode || (data.gameId && data.gameId !== this.currentGameId)) return;
      if (!data.valid) {
        // Session is invalid: clear it and never leave the UI hanging
        const wasAwaitingResume = this.awaitingResume;
        const gameScreen = document.getElementById('game-screen');
        const onGameScreen = gameScreen && !gameScreen.classList.contains('hidden');
        this.awaitingResume = false;
        this.clearGameSession();
        if (wasAwaitingResume || onGameScreen) {
          // e.g. the server restarted or the game was cleaned up
          this.showStatusMessage('That game is no longer available.', '#ff9800');
          this.showMainMenu();
        }
        return;
      }

      // Session is valid: resync local state from the server
      if (data.gameId) this.currentGameId = data.gameId;
      if (data.gameStatus) this.currentGameStatus = data.gameStatus;
      if (data.color) this.playerColor = data.color;
      if (data.gameState) this.gameState = this.normalizeGameState(data.gameState);
      this.isPracticeMode = false;
      this.saveSessionToStorage();
      const gameScreen = document.getElementById('game-screen');
      const gameScreenVisible = gameScreen && !gameScreen.classList.contains('hidden');
      if (this.awaitingResume || gameScreenVisible) {
        this.awaitingResume = false;
        if (data.gameStatus === 'waiting') {
          // Nobody has joined yet: back to the screen with the ID to share
          this.showHostScreen(this.currentGameId);
          return;
        }
        // Restore the game screen (resume click, mid-game reconnect)
        this.showGameScreen();
        this.updateGameBoard();
        if (this.socket) this.socket.emit('get-chat-history', {
          gameId: this.currentGameId
        });
      } else {
        // Validated in the background (e.g. page load): offer resume
        this.updateResumeButton();
      }
    });
  }

  normalizeGameState(gameState) {
    if (!gameState) return gameState;
    if (!gameState.status && gameState.gameStatus) {
      gameState.status = gameState.gameStatus;
    }
    if (!Array.isArray(gameState.moveHistory)) {
      gameState.moveHistory = [];
    }
    return gameState;
  }

  // --- Session persistence (multiplayer only; practice games are not persisted) ---

  saveSessionToStorage() {
    if (this.isPracticeMode || !this.currentGameId) return;
    const session = {
      gameId: this.currentGameId,
      color: this.playerColor,
      isPracticeMode: false
    };
    try {
      localStorage.setItem('webchess-session', JSON.stringify(session));
    } catch (error) {
      console.warn('Unable to persist session:', error);
    }
  }

  loadSessionFromStorage() {
    let data;
    try {
      const raw = localStorage.getItem('webchess-session');
      if (!raw) return;
      data = JSON.parse(raw);
    } catch (error) {
      console.warn('Discarding corrupt session data:', error);
      this.clearSessionStorage();
      return;
    }
    try {
      if (!data || !data.gameId || data.isPracticeMode || data.gameId === 'practice') {
        // Practice sessions are no longer persisted; drop stale entries
        this.clearSessionStorage();
        return;
      }
      this.currentGameId = data.gameId;
      this.playerColor = data.color || null;
      this.isPracticeMode = false;
      this.updateResumeButton();
      this.validateSession();
    } catch (error) {
      console.warn('Unable to restore session:', error);
      this.clearSessionStorage();
      this.currentGameId = null;
      this.playerColor = null;
    }
  }

  clearSessionStorage() {
    try {
      localStorage.removeItem('webchess-session');
    } catch (error) {
      console.warn('Unable to clear session storage:', error);
    }
  }

  validateSession(requestResume = false) {
    if (!this.socket || !this.currentGameId || this.isPracticeMode) return;
    if (requestResume) this.awaitingResume = true;
    this.socket.emit('validate-session', {
      gameId: this.currentGameId
    });
  }

  rejoinGame() {
    this.validateSession(true);
  }

  // --- Resume / session lifecycle ---

  resumeGame() {
    if (!this.currentGameId) return;
    if (this.isPracticeMode) {
      this.resumePracticeGame();
    } else {
      this.rejoinGame();
    }
  }

  resumePracticeGame() {
    // Practice games only live in memory; resume re-displays the current engine state
    if (!this.isPracticeMode || !this.chess) {
      this.clearGameSession();
      this.showMainMenu();
      return;
    }
    this.gameState = this.normalizeGameState(this.chess.getGameState());
    this.aiSuspended = false;
    this.showGameScreen();
    this.updateGameBoard();

    // Continue AI play if needed
    if (this.isPracticeGameInProgress() && this.players &&
        this.players[this.chess.currentTurn] && this.players[this.chess.currentTurn].type === 'ai') {
      setTimeout(() => this.makeAIMove(), 500);
    }
  }

  updateResumeButton() {
    const resumeSection = document.getElementById('resume-section');
    const resumeInfo = document.getElementById('resume-info');
    const hasMultiplayerSession = this.currentGameId && !this.isPracticeMode && this.currentGameId !== 'practice';
    const hasPracticeSession = this.isPracticeMode && !!this.chess;
    if (hasMultiplayerSession || hasPracticeSession) {
      resumeSection.classList.remove('hidden');
      if (hasPracticeSession) {
        resumeInfo.textContent = 'Resume practice game';
      } else {
        resumeInfo.textContent = `Resume game: ${this.currentGameId}`;
      }
    } else {
      resumeSection.classList.add('hidden');
    }
  }

  resignFromPreviousGame() {
    if (this.currentGameId && !this.isPracticeMode) {
      // Send resignation for previous game
      if (this.socket) this.socket.emit('resign', {
        gameId: this.currentGameId
      });
      this.clearGameSession();
    }
  }

  terminateAIWorkers() {
    if (this.whiteAIWorker) {
      this.whiteAIWorker.terminate();
      this.whiteAIWorker = null;
    }
    if (this.blackAIWorker) {
      this.blackAIWorker.terminate();
      this.blackAIWorker = null;
    }
  }

  clearGameSession() {
    this.currentGameId = null;
    this.currentGameStatus = null;
    this.playerColor = null;
    this.gameState = null;
    this.isPracticeMode = false;
    this.practiceMode = 'self';
    this.players = null;
    this.chess = null;
    this.selectedSquare = null;
    this.validMoves = [];
    this.pendingPromotionMove = null;
    this.aiRequest = null;
    this.aiSuspended = false;
    this.aiRetriedFen = null;
    this.aiFailed = false;
    this.terminateAIWorkers();
    this.clearSessionStorage();
    this.updateResumeButton();
  }

  // --- Menus / game setup ---

  // Starting another game ends the saved multiplayer game. Ask first when
  // it has an opponent; cancelling an unjoined hosted game needs no prompt.
  // An unknown status (e.g. right after a reload) counts as in progress.
  confirmEndingCurrentGame() {
    if (!this.currentGameId || this.isPracticeMode || this.currentGameStatus === 'waiting') {
      return true;
    }
    return confirm(`You have a game in progress (${this.currentGameId}). ` +
      'Starting another game will resign it. Continue?');
  }

  hostGame() {
    if (!this.socket) {
      this.showNoServerMessage();
      return;
    }
    if (!this.confirmEndingCurrentGame()) return;
    this.resignFromPreviousGame();
    this.socket.emit('host-game');
  }

  showJoinScreen() {
    this.showScreen('join-screen');
    document.getElementById('game-id-input').focus();
  }

  showPracticeScreen() {
    this.showScreen('practice-screen');
  }

  joinGame() {
    const gameId = document.getElementById('game-id-input').value.trim().toUpperCase();
    if (gameId.length === 6) {
      if (!this.socket) {
        this.showNoServerMessage();
        return;
      }
      const savedGameId = !this.isPracticeMode ? this.currentGameId : null;
      // Joining the saved game itself is a rejoin, not a reason to resign it
      if (savedGameId && savedGameId !== gameId) {
        if (!this.confirmEndingCurrentGame()) return;
        // Resign only once the new join succeeds (see game-joined)
        this.pendingResignGameId = savedGameId;
      }
      if (this.socket) this.socket.emit('join-game', {
        gameId
      });
    } else {
      this.showJoinError('Please enter a 6-character game ID');
    }
  }

  startPracticeGame() {
    if (!this.confirmEndingCurrentGame()) return;
    // Abandon any previous multiplayer session and AI workers
    this.resignFromPreviousGame();
    this.terminateAIWorkers();
    const whiteType = document.getElementById('whitePlayerType').value;
    const blackType = document.getElementById('blackPlayerType').value;

    // Parse types: 'human' or 'ai-difficulty'
    const getPlayerConfig = typeValue => {
      if (typeValue === 'human') return {
        type: 'human'
      };
      return {
        type: 'ai',
        difficulty: typeValue.split('-')[1]
      };
    };
    this.players = {
      white: getPlayerConfig(whiteType),
      black: getPlayerConfig(blackType)
    };
    this.isPracticeMode = true;
    this.currentGameId = 'practice';

    // Keep practiceMode/playerColor bookkeeping in sync with the selected mode
    const whiteHuman = this.players.white.type === 'human';
    const blackHuman = this.players.black.type === 'human';
    if (whiteHuman && blackHuman) {
      this.practiceMode = 'self';
      this.playerColor = 'both';
    } else if (whiteHuman) {
      this.practiceMode = 'ai-white';
      this.playerColor = 'white';
    } else if (blackHuman) {
      this.practiceMode = 'ai-black';
      this.playerColor = 'black';
    } else {
      this.practiceMode = 'ai-vs-ai';
      this.playerColor = 'spectator';
    }

    // Reset AI pause state and any request left from a previous game (a new
    // game at the same position would otherwise look like a duplicate)
    this.aiPaused = false;
    this.aiRequest = null;
    this.aiSuspended = false;
    const pauseBtn = document.getElementById('pause-ai-btn');
    if (pauseBtn) {
      pauseBtn.textContent = 'Pause';
      pauseBtn.setAttribute('aria-pressed', 'false');
    }

    // Spin up a Web Worker per AI side
    this.aiRetriedFen = null;
    this.aiFailed = false;
    if (this.players.white.type === 'ai') this.createAIWorker('white');
    if (this.players.black.type === 'ai') this.createAIWorker('black');
    this.chess = new ChessGame();
    this.gameState = this.normalizeGameState(this.chess.getGameState());
    this.selectedSquare = null;
    this.validMoves = [];
    this.pendingPromotionMove = null;
    this.showGameScreen();
    this.updateGameBoard();

    // Trigger first move if White is AI
    if (this.players.white.type === 'ai') {
      setTimeout(() => this.makeAIMove(), 500);
    }
  }

  // --- AI (Web Worker pipeline) ---

  handleAIWorkerMessage(e) {
    const {
      type,
      data,
      error
    } = e.data;
    if (type === 'ERROR') {
      console.error('AI Worker Error:', error);
      // A failure for the outstanding request, or one the worker could not
      // attribute to a request (its global error handler)
      const requestId = e.data.requestId;
      if (this.aiRequest && (requestId === undefined || requestId === this.aiRequest.id)) {
        this.handleAIWorkerFailure(error);
      }
      return;
    }
    if (type === 'MOVE_CALCULATED') {
      if (!this.isPracticeMode || !this.chess) return;
      // Only the reply to the outstanding request, for the position it was
      // computed from, may move: duplicates and stale replies are dropped
      const request = this.aiRequest;
      if (!request || !data || data.requestId !== request.id) return;
      if (this.currentPracticeFen() !== request.fen) {
        this.aiRequest = null;
        return;
      }
      const move = data.move;
      if (!move) {
        // The game is still in progress, so there is a legal move to find
        this.handleAIWorkerFailure('no move returned');
        return;
      }
      this.aiRequest = null;
      this.aiRetriedFen = null;
      this.setAIFailed(false);
      // makeMove applies the move and schedules the next AI move if needed
      this.makeMove(move.from, move.to, move.promotion || null);
    }
  }

  createAIWorker(color) {
    const worker = new Worker('aiWorker.js');
    worker.postMessage({
      type: 'INIT',
      data: {
        difficulty: this.players[color].difficulty
      }
    });
    worker.onmessage = this.handleAIWorkerMessage.bind(this);
    // Script load failures and uncaught errors surface here, not as messages
    worker.onerror = event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (this[`${color}AIWorker`] === worker && this.aiRequest) {
        this.handleAIWorkerFailure((event && event.message) || 'worker error');
      }
    };
    this[`${color}AIWorker`] = worker;
    return worker;
  }

  // The AI could not produce a move. Restart its worker and retry once;
  // if that fails too, pause and let the player retry with Resume.
  handleAIWorkerFailure(reason) {
    if (!this.isPracticeMode || !this.isPracticeGameInProgress()) return;
    console.error('AI failed to move:', reason);
    const fen = this.currentPracticeFen();
    const color = this.chess.currentTurn;
    this.aiRequest = null;
    const worker = this[`${color}AIWorker`];
    if (worker) worker.terminate();
    this.createAIWorker(color);
    if (this.aiRetriedFen !== fen) {
      this.aiRetriedFen = fen;
      this.makeAIMove(true);
      return;
    }
    this.aiPaused = true;
    const btn = document.getElementById('pause-ai-btn');
    if (btn) {
      btn.textContent = 'Resume';
      btn.setAttribute('aria-pressed', 'true');
    }
    this.setAIFailed(true);
    this.showStatusMessage('The computer player could not move. Press Resume to try again.', '#ff4444');
  }

  // While the AI has given up, its controls are shown in every practice
  // mode so Resume is available as the retry
  setAIFailed(failed) {
    this.aiFailed = failed;
    const aiControls = document.getElementById('ai-controls');
    if (!aiControls) return;
    if (failed || (this.isPracticeMode && this.practiceMode === 'ai-vs-ai')) {
      aiControls.classList.remove('hidden');
    } else {
      aiControls.classList.add('hidden');
    }
  }

  // Position sent to the AI worker (and used to match its reply)
  currentPracticeFen() {
    return this.chess.stateManager.getFENPosition(this.chess.board, this.chess.currentTurn, this.chess.castlingRights, this.chess.enPassantTarget);
  }

  // 'check' is a game in progress too: the side in check must still move
  isPracticeGameInProgress() {
    return !!this.chess && (this.chess.gameStatus === 'active' || this.chess.gameStatus === 'check');
  }

  makeAIMove(force = false) {
    if (!this.isPracticeMode || !this.isPracticeGameInProgress()) return;
    if (this.aiSuspended) return;
    if (this.aiPaused && !force) return;
    const turn = this.chess.currentTurn;
    if (!this.players || !this.players[turn] || this.players[turn].type !== 'ai') return;
    const worker = turn === 'white' ? this.whiteAIWorker : this.blackAIWorker;
    if (!worker) return;

    // One request per position: Step, Pause/Resume or Resume while the AI
    // is already thinking about this position must not ask again
    const fen = this.currentPracticeFen();
    if (this.aiRequest && this.aiRequest.fen === fen) return;
    this.aiRequest = { id: ++this.aiRequestCounter, fen };
    worker.postMessage({
      type: 'CALCULATE_MOVE',
      data: {
        fen: fen,
        requestId: this.aiRequest.id,
        // Earlier positions and the 50-move clock, so the search can see
        // repetitions and 50-move draws (a FEN alone carries neither)
        history: [...this.chess.stateManager.positionHistory],
        halfMoveClock: this.chess.halfMoveClock
      }
    });
  }

  toggleAIPause() {
    this.aiPaused = !this.aiPaused;
    const btn = document.getElementById('pause-ai-btn');
    if (btn) {
      btn.textContent = this.aiPaused ? 'Resume' : 'Pause';
      btn.setAttribute('aria-pressed', String(this.aiPaused));
    }
    if (!this.aiPaused) {
      this.makeAIMove();
    }
  }

  stepAI() {
    if (this.isPracticeMode && this.practiceMode === 'ai-vs-ai' && this.isPracticeGameInProgress()) {
      this.makeAIMove(true);
    }
  }

  // --- Move flow ---

  attemptMove(from, to) {
    if (!this.gameState || !this.gameState.board) return;
    const piece = this.gameState.board[from.row][from.col];
    const isPromotion = piece && piece.type === 'pawn' && (piece.color === 'white' && to.row === 0 || piece.color === 'black' && to.row === 7);
    if (isPromotion) {
      // Ask the player which piece to promote to before sending/applying the move
      this.pendingPromotionMove = {
        from,
        to
      };
      this.showPromotionModal();
      return;
    }
    this.makeMove(from, to);
  }

  makeMove(from, to, promotion = null) {
    if (this.isPracticeMode) {
      if (!this.chess) return;
      const moveResult = this.chess.makeMove({
        from,
        to,
        promotion
      });
      if (!moveResult || !moveResult.success) {
        this.showInvalidMoveMessage();
        return;
      }
      this.gameState = this.normalizeGameState(this.chess.getGameState());
      this.updateGameBoard();
      this.updateGameStatus();
      const history = this.gameState.moveHistory;
      this.addMoveToHistory(history.length ? history[history.length - 1] : {
        from,
        to,
        promotion
      });
      if (this.chess.gameStatus !== 'active' && this.chess.gameStatus !== 'check') {
        this.showGameEndScreen(this.chess.gameStatus, this.chess.winner);
        this.clearGameSession();
        return;
      }

      // If the next player is an AI, trigger its move
      if (this.players && this.players[this.chess.currentTurn] && this.players[this.chess.currentTurn].type === 'ai') {
        setTimeout(() => this.makeAIMove(), this.aiMoveDelay);
      }
      return;
    }

    // Multiplayer: the server is authoritative; state comes back via 'move-made'
    if (!this.socket) return;
    const move = {
      from,
      to
    };
    if (promotion) move.promotion = promotion;
    this.socket.emit('make-move', {
      gameId: this.currentGameId,
      move: move
    });
  }

  // --- Screens ---

  showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(screen => {
      screen.classList.add('hidden');
    });
    document.getElementById(screenId).classList.remove('hidden');
  }

  showMainMenu() {
    // Don't clear session data when just showing main menu
    // Only clear when explicitly leaving/ending a game
    this.clearChat();
    document.getElementById('game-end-screen').classList.add('hidden');
    document.getElementById('promotion-modal').classList.add('hidden');
    this.showScreen('main-menu');
    this.updateResumeButton();
  }

  showHostScreen(gameId) {
    document.getElementById('game-id-display').textContent = gameId;
    this.showScreen('host-screen');
  }

  showGameScreen() {
    this.showScreen('game-screen');
    this.updateGameInfo();
    this.createChessBoard();
    this.renderMoveHistory();
  }

  showGameEndScreen(status, winner) {
    const title = document.getElementById('game-end-title');
    const message = document.getElementById('game-end-message');
    const capitalize = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
    const playsOneSide = this.playerColor === 'white' || this.playerColor === 'black';
    const winnerText = winner ? `${capitalize(winner)} wins!` : '';
    switch (status) {
      case 'checkmate':
        title.textContent = 'Checkmate!';
        if (winner && playsOneSide) {
          message.textContent = winner === this.playerColor ? 'You win!' : 'You lose!';
        } else {
          message.textContent = winnerText || 'Game over.';
        }
        break;
      case 'stalemate':
        title.textContent = 'Stalemate!';
        message.textContent = 'The game is a draw.';
        break;
      case 'draw':
        title.textContent = 'Draw!';
        message.textContent = 'The game ended in a draw.';
        break;
      case 'resigned':
        title.textContent = 'Game Over';
        if (winner && playsOneSide) {
          message.textContent = winner === this.playerColor ? 'Your opponent resigned. You win!' : 'You resigned.';
        } else if (winner) {
          message.textContent = `${capitalize(winner)} wins by resignation.`;
        } else {
          message.textContent = 'The game ended by resignation.';
        }
        break;
      case 'abandoned':
        title.textContent = 'Game Abandoned';
        if (winner && playsOneSide) {
          message.textContent = winner === this.playerColor ? 'Your opponent abandoned the game. You win!' : 'You abandoned the game.';
        } else if (winner) {
          message.textContent = winnerText;
        } else {
          message.textContent = 'The game was abandoned.';
        }
        break;
      case 'expired':
        title.textContent = 'Game Closed';
        message.textContent = 'The game was closed after a long time without any moves.';
        break;
      default:
        title.textContent = 'Game Over';
        message.textContent = winner ? winnerText : 'The game has ended.';
        break;
    }
    document.getElementById('game-end-screen').classList.remove('hidden');
  }

  showJoinError(message) {
    const errorDiv = document.getElementById('join-error');
    errorDiv.textContent = message;
    errorDiv.classList.remove('hidden');
    setTimeout(() => errorDiv.classList.add('hidden'), 5000);
  }

  showMoveError(message) {
    console.error('Move error:', message);
    this.showStatusMessage(message || 'Invalid move', '#ff4444');
  }

  showStatusMessage(text, background = '#2196f3') {
    try {
      const announcer = document.getElementById('game-status-announcer');
      if (announcer) announcer.textContent = text;
      const message = document.createElement('div');
      message.style.cssText = `
        position: fixed;
        top: 20%;
        left: 50%;
        transform: translateX(-50%);
        background: ${background};
        color: white;
        padding: 10px 20px;
        border-radius: 5px;
        z-index: 10000;
        font-weight: bold;
      `;
      message.textContent = text;
      document.body.appendChild(message);
      setTimeout(() => {
        if (document.body.contains(message)) {
          document.body.removeChild(message);
        }
      }, 3000);
    } catch (error) {
      console.warn('Error showing status message:', error);
    }
  }

  updateGameInfo() {
    if (this.currentGameId && this.currentGameId !== 'practice') {
      document.getElementById('game-id-small').textContent = `Game ID: ${this.currentGameId}`;
    } else {
      const modeText = this.getModeDisplayText();
      document.getElementById('game-id-small').textContent = `Practice Mode: ${modeText}`;
    }
    if (this.playerColor === 'spectator') {
      document.getElementById('player-color').textContent = 'Spectating AI vs AI';
    } else if (this.playerColor === 'both') {
      document.getElementById('player-color').textContent = 'Playing both sides';
    } else {
      document.getElementById('player-color').textContent = `You are: ${this.playerColor}`;
    }

    // Show/hide AI controls
    const aiControls = document.getElementById('ai-controls');
    if (this.isPracticeMode && (this.practiceMode === 'ai-vs-ai' || this.aiFailed)) {
      aiControls.classList.remove('hidden');
    } else {
      aiControls.classList.add('hidden');
    }

    // Show/hide chat section (only for multiplayer)
    const chatSection = document.getElementById('chat-section');
    const shouldShowChat = !this.isPracticeMode && this.currentGameId;
    if (shouldShowChat) {
      chatSection.classList.remove('hidden');
    } else {
      chatSection.classList.add('hidden');
    }

    // Update mobile chat visibility
    this.updateMobileChatVisibility();
  }

  getModeDisplayText() {
    switch (this.practiceMode) {
      case 'self':
        return 'Play Both Sides';
      case 'ai-white':
        return 'You vs AI (You: White)';
      case 'ai-black':
        return 'You vs AI (You: Black)';
      case 'ai-vs-ai':
        return 'AI vs AI';
      default:
        return 'Unknown';
    }
  }

  // --- Board rendering ---

  createChessBoard() {
    const board = document.getElementById('chess-board');
    board.innerHTML = '';

    // Render black's perspective (a1 top-right) when the player is black.
    // dataset.row/col always store logical board coordinates, so click
    // handling needs no extra mapping.
    const flipped = this.playerColor === 'black';
    for (let displayRow = 0; displayRow < 8; displayRow++) {
      const rowElement = document.createElement('div');
      rowElement.className = 'chess-board-row';
      rowElement.setAttribute('role', 'row');
      for (let displayCol = 0; displayCol < 8; displayCol++) {
        const row = flipped ? 7 - displayRow : displayRow;
        const col = flipped ? 7 - displayCol : displayCol;
        const square = document.createElement('div');
        square.className = 'chess-square';
        square.classList.add((row + col) % 2 === 0 ? 'light' : 'dark');
        square.dataset.row = row;
        square.dataset.col = col;
        square.setAttribute('role', 'gridcell');
        square.tabIndex = -1;
        square.addEventListener('click', e => this.handleSquareClick(e));
        rowElement.appendChild(square);
      }
      board.appendChild(rowElement);
    }
    // One square is in the tab order (roving tabindex)
    this.setKeyboardCursor(this.keyboardCursor || this.defaultKeyboardCursor(), false);
  }

  // --- Keyboard play ---

  // Start on the player's own king square (e1 for White, e8 for Black)
  defaultKeyboardCursor() {
    return { row: this.playerColor === 'black' ? 0 : 7, col: 4 };
  }

  boardSquareElement({ row, col }) {
    return document.querySelector(`.chess-square[data-row="${row}"][data-col="${col}"]`);
  }

  setKeyboardCursor(cursor, focus) {
    const previous = this.keyboardCursor && this.boardSquareElement(this.keyboardCursor);
    if (previous) previous.tabIndex = -1;
    this.keyboardCursor = cursor;
    const square = this.boardSquareElement(cursor);
    if (!square) return;
    square.tabIndex = 0;
    if (focus) square.focus();
  }

  // Arrow keys move in screen directions (the board is flipped for Black);
  // Enter/Space act like a click on the focused square; Escape deselects.
  handleBoardKey(e) {
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Escape'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const cursor = this.keyboardCursor || this.defaultKeyboardCursor();
    if (e.key === 'Enter' || e.key === ' ') {
      const square = this.boardSquareElement(cursor);
      if (square) this.handleSquareClick({ currentTarget: square });
      return;
    }
    if (e.key === 'Escape') {
      this.clearSelection();
      return;
    }
    const flipped = this.playerColor === 'black';
    let displayRow = flipped ? 7 - cursor.row : cursor.row;
    let displayCol = flipped ? 7 - cursor.col : cursor.col;
    if (e.key === 'ArrowUp') displayRow = Math.max(0, displayRow - 1);
    if (e.key === 'ArrowDown') displayRow = Math.min(7, displayRow + 1);
    if (e.key === 'ArrowLeft') displayCol = Math.max(0, displayCol - 1);
    if (e.key === 'ArrowRight') displayCol = Math.min(7, displayCol + 1);
    this.setKeyboardCursor({
      row: flipped ? 7 - displayRow : displayRow,
      col: flipped ? 7 - displayCol : displayCol
    }, true);
  }

  updateGameBoard() {
    if (!this.gameState || !this.gameState.board) return;
    const squares = document.querySelectorAll('.chess-square');
    squares.forEach(square => {
      const row = parseInt(square.dataset.row);
      const col = parseInt(square.dataset.col);
      const piece = this.gameState.board[row][col];
      square.innerHTML = '';
      square.classList.remove('selected', 'valid-move', 'capture-move');
      const name = String.fromCharCode(97 + col) + (8 - row);
      square.setAttribute('aria-label', piece ? `${name}, ${piece.color} ${piece.type}` : name);
      if (piece) {
        const pieceElement = document.createElement('div');
        pieceElement.className = 'chess-piece';
        pieceElement.textContent = this.getPieceUnicode(piece);
        square.appendChild(pieceElement);
      }
    });
    this.updateGameStatus();
  }

  getPieceUnicode(piece) {
    const pieces = {
      white: {
        king: '♔',
        queen: '♕',
        rook: '♖',
        bishop: '♗',
        knight: '♘',
        pawn: '♙'
      },
      black: {
        king: '♚',
        queen: '♛',
        rook: '♜',
        bishop: '♝',
        knight: '♞',
        pawn: '♟'
      }
    };
    return pieces[piece.color][piece.type];
  }

  handleSquareClick(event) {
    if (!this.gameState || !this.gameState.board) return;
    const square = event.currentTarget;
    const row = parseInt(square.dataset.row);
    const col = parseInt(square.dataset.col);
    this.setKeyboardCursor({ row, col }, false);

    // Don't allow clicks in AI vs AI mode or when it's not the player's turn
    if (this.isPracticeMode && this.practiceMode === 'ai-vs-ai') {
      return;
    }
    if (!this.canPlayerMove()) {
      return;
    }
    if (this.selectedSquare) {
      if (this.selectedSquare.row === row && this.selectedSquare.col === col) {
        this.clearSelection();
        return;
      }
      if (this.isValidMove(row, col)) {
        const from = this.selectedSquare;
        this.clearSelection();
        this.attemptMove(from, {
          row,
          col
        });
        return;
      }
    }
    const piece = this.gameState.board[row][col];
    if (piece && this.canPlayerMovePiece(piece)) {
      this.selectSquare(row, col);
    }
  }

  canPlayerMove() {
    if (!this.gameState) return false;

    // Multiplayer mode
    if (!this.isPracticeMode) {
      return this.gameState.currentTurn === this.playerColor;
    }

    // Practice mode logic using player config
    if (this.playerColor === 'spectator') return false;
    if (this.playerColor === 'both') return true;

    // Human vs AI (or specific side)
    return this.gameState.currentTurn === this.playerColor;
  }

  canPlayerMovePiece(piece) {
    if (!this.gameState) return false;

    // Multiplayer mode
    if (!this.isPracticeMode) {
      return piece.color === this.playerColor;
    }

    // Practice mode logic
    if (this.playerColor === 'spectator') return false;
    if (this.playerColor === 'both') return piece.color === this.gameState.currentTurn;
    return piece.color === this.playerColor;
  }

  selectSquare(row, col) {
    this.clearSelection();
    this.selectedSquare = {
      row,
      col
    };
    const square = document.querySelector(`[data-row="${row}"][data-col="${col}"]`);
    if (square) {
      square.classList.add('selected');
      square.setAttribute('aria-selected', 'true');
    }
    this.highlightValidMoves(row, col);
  }

  clearSelection() {
    document.querySelectorAll('.chess-square').forEach(square => {
      square.classList.remove('selected', 'valid-move', 'capture-move');
      square.removeAttribute('aria-selected');
    });
    this.selectedSquare = null;
    this.validMoves = [];
  }

  highlightValidMoves(row, col) {
    this.validMoves = this.getValidMoves(row, col);
    this.validMoves.forEach(move => {
      const square = document.querySelector(`[data-row="${move.row}"][data-col="${move.col}"]`);
      if (square) {
        const isCapture = this.gameState.board[move.row][move.col] !== null;
        square.classList.add(isCapture ? 'capture-move' : 'valid-move');
      }
    });
  }

  getValidMoves(row, col) {
    if (!this.gameState || !this.gameState.board) return [];
    const piece = this.gameState.board[row][col];
    if (!piece || piece.color !== this.gameState.currentTurn) return [];

    // Practice mode: ask the local engine for exact legal moves
    if (this.isPracticeMode && this.chess) {
      const allLegalMoves = this.chess.getAllLegalMoves(piece.color);
      return allLegalMoves.filter(move => move.from.row === row && move.from.col === col).map(move => ({
        row: move.to.row,
        col: move.to.col
      }));
    }

    // Multiplayer: approximate legality locally for highlighting; the server
    // remains authoritative and rejects anything illegal.
    const moves = [];
    for (let toRow = 0; toRow < 8; toRow++) {
      for (let toCol = 0; toCol < 8; toCol++) {
        const move = {
          from: {
            row,
            col
          },
          to: {
            row: toRow,
            col: toCol
          }
        };
        if (this.isValidMoveObject(move)) {
          moves.push({
            row: toRow,
            col: toCol
          });
        }
      }
    }
    return moves;
  }

  isValidMove(row, col) {
    return this.validMoves.some(move => move.row === row && move.col === col);
  }

  // --- Client-side move validation (used for highlighting in multiplayer) ---

  isValidMoveObject(move) {
    if (!move || !move.from || !move.to) return false;
    if (!this.gameState || !this.gameState.board) return false;
    const piece = this.gameState.board[move.from.row][move.from.col];
    if (!piece || piece.color !== this.gameState.currentTurn) return false;

    // Can't capture a king
    const targetSquare = this.gameState.board[move.to.row][move.to.col];
    if (targetSquare && targetSquare.type === 'king') return false;
    if (!this.isValidPieceMove(move, piece)) return false;
    if (this.wouldLeaveKingInCheck(move)) return false;
    return true;
  }

  isValidPieceMove(move, piece) {
    if (!move || !move.from || !move.to) return false;
    const dx = Math.abs(move.to.col - move.from.col);
    const dy = Math.abs(move.to.row - move.from.row);
    const target = this.gameState.board[move.to.row][move.to.col];

    // Can't capture own piece
    if (target && target.color === piece.color) return false;
    switch (piece.type) {
      case 'pawn':
        return this.isValidPawnMove(move, piece);
      case 'rook':
        return (dx === 0 || dy === 0) && this.isPathClear(move);
      case 'bishop':
        return dx === dy && this.isPathClear(move);
      case 'queen':
        return (dx === 0 || dy === 0 || dx === dy) && this.isPathClear(move);
      case 'knight':
        return dx === 2 && dy === 1 || dx === 1 && dy === 2;
      case 'king':
        if (dx === 0 && dy === 0) return false;
        // Normal king move (one square in any direction)
        if (dx <= 1 && dy <= 1) return true;
        // Castling move
        if (dy === 0 && dx === 2) {
          return this.isValidCastlingMove(move.from.row, move.from.col, move.to.row, move.to.col);
        }
        return false;
      default:
        return false;
    }
  }

  isValidPawnMove(move, piece) {
    if (!move || !move.from || !move.to) return false;
    const direction = piece.color === 'white' ? -1 : 1;
    const startRow = piece.color === 'white' ? 6 : 1;
    const dy = move.to.row - move.from.row;
    const dx = Math.abs(move.to.col - move.from.col);
    const target = this.gameState.board[move.to.row][move.to.col];

    // Forward move
    if (dx === 0) {
      if (target) return false; // Blocked
      if (dy === direction) return true; // One square forward
      if (dy === 2 * direction && move.from.row === startRow) {
        // Two squares from start; intermediate square must be empty
        const midRow = move.from.row + direction;
        return !this.gameState.board[midRow][move.from.col];
      }
      return false;
    }

    // Diagonal capture
    if (dx === 1 && dy === direction) {
      if (target && target.color !== piece.color) return true;

      // En passant capture
      if (this.gameState.enPassantTarget &&
          move.to.row === this.gameState.enPassantTarget.row &&
          move.to.col === this.gameState.enPassantTarget.col) {
        return true;
      }
      return false;
    }
    return false;
  }

  isPathClear(move) {
    const dx = Math.sign(move.to.col - move.from.col);
    const dy = Math.sign(move.to.row - move.from.row);
    let row = move.from.row + dy;
    let col = move.from.col + dx;
    while (row !== move.to.row || col !== move.to.col) {
      if (this.gameState.board[row][col]) return false;
      row += dy;
      col += dx;
    }
    return true;
  }

  hasCastlingRight(color, side) {
    const rights = this.gameState && this.gameState.castlingRights;
    if (!rights) return false;

    // Nested shape: { white: { kingside, queenside }, black: { ... } }
    if (rights[color] && typeof rights[color] === 'object') {
      return !!rights[color][side];
    }

    // Flat legacy shape: { whiteKingSide, whiteQueenSide, ... }
    const key = color + (side === 'kingside' ? 'KingSide' : 'QueenSide');
    return !!rights[key];
  }

  isValidCastlingMove(fromRow, fromCol, toRow, toCol) {
    const piece = this.gameState.board[fromRow][fromCol];
    if (!piece || piece.type !== 'king') return false;

    // King must be on starting square
    const startRow = piece.color === 'white' ? 7 : 0;
    if (fromRow !== startRow || fromCol !== 4 || toRow !== startRow) return false;
    const isKingSide = toCol > fromCol;
    if (!this.hasCastlingRight(piece.color, isKingSide ? 'kingside' : 'queenside')) return false;

    // King can't castle out of check
    if (this.isKingInCheck(piece.color)) return false;
    const rookCol = isKingSide ? 7 : 0;
    const direction = isKingSide ? 1 : -1;
    const rook = this.gameState.board[startRow][rookCol];
    if (!rook || rook.type !== 'rook' || rook.color !== piece.color) return false;

    // Squares between king and rook must be empty
    const startCol = Math.min(fromCol, rookCol) + 1;
    const endCol = Math.max(fromCol, rookCol) - 1;
    for (let col = startCol; col <= endCol; col++) {
      if (this.gameState.board[startRow][col] !== null) return false;
    }

    // King can't pass through or land on an attacked square
    for (let col = fromCol + direction; ; col += direction) {
      if (this.wouldKingBeInCheck(piece.color, startRow, col, fromRow, fromCol)) return false;
      if (col === toCol) break;
    }
    return true;
  }

  wouldKingBeInCheck(color, row, col, kingFromRow, kingFromCol) {
    // Temporarily move the king to the position and test for check
    const originalPiece = this.gameState.board[row][col];
    const king = this.gameState.board[kingFromRow][kingFromCol];
    this.gameState.board[kingFromRow][kingFromCol] = null;
    this.gameState.board[row][col] = king;
    const inCheck = this.isKingInCheck(color);
    this.gameState.board[row][col] = originalPiece;
    this.gameState.board[kingFromRow][kingFromCol] = king;
    return inCheck;
  }

  wouldLeaveKingInCheck(move) {
    // Make a temporary move to test
    const originalPiece = this.gameState.board[move.to.row][move.to.col];
    const movingPiece = this.gameState.board[move.from.row][move.from.col];
    this.gameState.board[move.to.row][move.to.col] = movingPiece;
    this.gameState.board[move.from.row][move.from.col] = null;
    const inCheck = this.isKingInCheck(movingPiece.color);

    // Restore the board
    this.gameState.board[move.from.row][move.from.col] = movingPiece;
    this.gameState.board[move.to.row][move.to.col] = originalPiece;
    return inCheck;
  }

  isKingInCheck(color) {
    const kingPos = this.findKing(color);
    if (!kingPos) return false;
    const opponentColor = color === 'white' ? 'black' : 'white';

    // Check if any opponent piece can attack the king
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.gameState.board[row][col];
        if (piece && piece.color === opponentColor) {
          const move = {
            from: {
              row,
              col
            },
            to: kingPos
          };
          if (piece.type === 'king') {
            // Avoid castling recursion: only adjacent squares threaten
            const dx = Math.abs(kingPos.col - col);
            const dy = Math.abs(kingPos.row - row);
            if (dx <= 1 && dy <= 1 && (dx || dy)) return true;
          } else if (this.isValidPieceMove(move, piece)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  findKing(color) {
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.gameState.board[row][col];
        if (piece && piece.type === 'king' && piece.color === color) {
          return {
            row,
            col
          };
        }
      }
    }
    return null;
  }

  // --- Move history ---

  addMoveToHistory(move) {
    const moveList = document.getElementById('move-list');
    if (!moveList || !move) return;
    const moveItem = document.createElement('div');
    moveItem.className = 'move-item';
    moveItem.textContent = this.formatMove(move);
    moveList.appendChild(moveItem);
    moveList.scrollTop = moveList.scrollHeight;
  }

  clearMoveHistory() {
    const moveList = document.getElementById('move-list');
    if (moveList) {
      moveList.innerHTML = '';
    }
  }

  renderMoveHistory() {
    this.clearMoveHistory();
    const history = this.gameState && Array.isArray(this.gameState.moveHistory) ? this.gameState.moveHistory : [];
    history.forEach(move => this.addMoveToHistory(move));
  }

  formatMove(move) {
    if (!move || !move.from || !move.to) return '';
    let pieceType = move.piece || null;
    if (!pieceType && this.gameState && this.gameState.board) {
      const pieceAtDest = this.gameState.board[move.to.row][move.to.col];
      if (pieceAtDest) pieceType = pieceAtDest.type;
    }
    if (!pieceType) return this.formatSimpleMove(move);

    // Castling
    if (pieceType === 'king' && Math.abs(move.to.col - move.from.col) === 2) {
      return move.to.col > move.from.col ? 'O-O' : 'O-O-O';
    }
    const pieceSymbols = {
      pawn: '',
      knight: 'N',
      bishop: 'B',
      rook: 'R',
      queen: 'Q',
      king: 'K'
    };
    const pieceSymbol = pieceSymbols[pieceType] !== undefined ? pieceSymbols[pieceType] : '';
    const toSquare = String.fromCharCode(97 + move.to.col) + (8 - move.to.row);
    const isCapture = !!move.captured || pieceType === 'pawn' && move.from.col !== move.to.col;
    const captureSymbol = isCapture ? 'x' : '';

    // For pawn captures, include the file
    const fromFile = pieceType === 'pawn' && isCapture ? String.fromCharCode(97 + move.from.col) : '';
    const promotionSymbol = move.promotion ? `=${move.promotion.toUpperCase()[0]}` : '';
    return `${pieceSymbol}${fromFile}${captureSymbol}${toSquare}${promotionSymbol}`;
  }

  formatSimpleMove(move) {
    const fromSquare = String.fromCharCode(97 + move.from.col) + (8 - move.from.row);
    const toSquare = String.fromCharCode(97 + move.to.col) + (8 - move.to.row);
    return `${fromSquare}-${toSquare}`;
  }

  // --- Status / connection ---

  updateGameStatus() {
    const turnIndicator = document.getElementById('turn-indicator');
    const checkIndicator = document.getElementById('check-indicator');
    if (this.gameState) {
      turnIndicator.textContent = `Turn: ${this.gameState.currentTurn}`;
      if (this.gameState.inCheck) {
        checkIndicator.classList.remove('hidden');
      } else {
        checkIndicator.classList.add('hidden');
      }
    }
  }

  updateConnectionStatus(status) {
    const indicator = document.getElementById('connection-indicator');
    const text = document.querySelector('.indicator-text');
    indicator.className = `connection-indicator ${status}`;
    text.textContent = status.charAt(0).toUpperCase() + status.slice(1);
  }

  resignGame() {
    if (confirm('Are you sure you want to resign?')) {
      if (this.isPracticeMode) {
        this.clearGameSession(); // Clear session for practice mode too
        this.showMainMenu();
      } else {
        // The session is cleared when the server's game-end arrives, so the
        // end screen still knows our colour ("You resigned.")
        if (this.socket) this.socket.emit('resign', {
          gameId: this.currentGameId
        });
      }
    }
  }

  leaveGame() {
    if (this.isPracticeMode) {
      if (confirm('Are you sure you want to leave the game?')) {
        // Stop the AI until the game is resumed: an AI-vs-AI game used to
        // keep playing (and pop up its result) behind other screens
        this.aiSuspended = true;
        this.aiRequest = null;
        this.showMainMenu();
      }
      return;
    }
    const message = 'Leave the game? You can resume it from the main menu. ' +
      'If you do not return within 15 minutes, your opponent wins.';
    if (confirm(message)) {
      // Keep the session so the menu offers to resume; the server stops
      // sending this game's events and starts the opponent's clock
      if (this.socket && this.currentGameId) {
        this.socket.emit('leave-game', { gameId: this.currentGameId });
      }
      this.showMainMenu();
    }
  }

  // --- Promotion ---

  showPromotionModal() {
    const modal = document.getElementById('promotion-modal');
    const piece = this.gameState.board[this.pendingPromotionMove.from.row][this.pendingPromotionMove.from.col];

    // Update the promotion pieces to show the correct color
    const promotionPieces = document.querySelectorAll('.promotion-piece');
    const pieces = piece && piece.color === 'black' ? {
      queen: '♛',
      rook: '♜',
      bishop: '♝',
      knight: '♞'
    } : {
      queen: '♕',
      rook: '♖',
      bishop: '♗',
      knight: '♘'
    };
    promotionPieces.forEach(btn => {
      const pieceType = btn.dataset.piece;
      btn.textContent = pieces[pieceType];
    });
    modal.classList.remove('hidden');
    // Move focus into the dialog so the choice can be made by keyboard
    const queen = modal.querySelector('.promotion-piece[data-piece="queen"]');
    if (queen) queen.focus();
  }

  cancelPromotion() {
    document.getElementById('promotion-modal').classList.add('hidden');
    this.pendingPromotionMove = null;
    this.clearSelection();
    this.returnFocusToBoard();
  }

  returnFocusToBoard() {
    const square = this.keyboardCursor && this.boardSquareElement(this.keyboardCursor);
    if (square) square.focus();
  }

  selectPromotion(pieceType) {
    document.getElementById('promotion-modal').classList.add('hidden');
    this.returnFocusToBoard();
    if (!this.pendingPromotionMove) return;
    const {
      from,
      to
    } = this.pendingPromotionMove;
    this.pendingPromotionMove = null;

    // Send/apply the move with the chosen promotion piece; the engine or
    // server produces the resulting state (no manual board mutation here).
    this.makeMove(from, to, pieceType);
  }

  // --- Notifications ---

  showInvalidMoveMessage() {
    // Show temporary message for invalid moves
    const message = document.createElement('div');
    message.style.cssText = `
      position: fixed;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: #ff4444;
      color: white;
      padding: 10px 20px;
      border-radius: 5px;
      z-index: 10000;
      font-weight: bold;
    `;
    message.textContent = this.gameState && this.gameState.inCheck ? 'Must move out of check!' : 'Invalid move!';
    document.body.appendChild(message);
    setTimeout(() => {
      if (document.body.contains(message)) {
        document.body.removeChild(message);
      }
    }, 2000);
  }

  showCheckNotification(color) {
    // Show simple pop-up notification for check
    try {
      const message = document.createElement('div');
      message.style.cssText = `
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        background: #ff9800;
        color: white;
        padding: 15px 25px;
        border-radius: 8px;
        z-index: 10000;
        font-weight: bold;
        font-size: 1.2rem;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
        border: 2px solid #f57c00;
      `;
      message.textContent = `${color.toUpperCase()} IN CHECK!`;
      document.body.appendChild(message);
      setTimeout(() => {
        try {
          if (document.body.contains(message)) {
            document.body.removeChild(message);
          }
        } catch (error) {
          // Silently handle removal errors
          console.warn('Error removing check notification:', error);
        }
      }, 3000);
    } catch (error) {
      // Silently handle DOM errors
      console.warn('Error showing check notification:', error);
    }
  }

  showCheckmateNotification(winner, loser) {
    // Show simple pop-up notification for checkmate
    try {
      const message = document.createElement('div');
      message.style.cssText = `
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        background: #d32f2f;
        color: white;
        padding: 20px 30px;
        border-radius: 10px;
        z-index: 10000;
        font-weight: bold;
        font-size: 1.4rem;
        text-align: center;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
        border: 3px solid #b71c1c;
      `;
      message.innerHTML = `
        <div style="margin-bottom: 10px;">CHECKMATE!</div>
        <div style="font-size: 1rem;">${winner.toUpperCase()} WINS!</div>
      `;
      document.body.appendChild(message);
      setTimeout(() => {
        try {
          if (document.body.contains(message)) {
            document.body.removeChild(message);
          }
        } catch (error) {
          // Silently handle removal errors
          console.warn('Error removing checkmate notification:', error);
        }
      }, 5000);
    } catch (error) {
      // Silently handle DOM errors
      console.warn('Error showing checkmate notification:', error);
    }
  }

  // --- Chat ---

  sendChatMessage() {
    const chatInput = document.getElementById('chat-input');
    const message = chatInput.value.trim();
    if (message && !this.isPracticeMode && this.currentGameId) {
      if (this.socket) this.socket.emit('chat-message', {
        gameId: this.currentGameId,
        message: message
      });

      // Add message immediately to own chat (both views, like incoming ones)
      this.addChatMessage(message, 'You', true);
      this.addMobileChatMessage(message, 'You', true);

      // Clear input
      chatInput.value = '';
    }
  }

  addChatMessage(message, sender, isOwn = false) {
    const chatMessages = document.getElementById('chat-messages');
    const messageElement = document.createElement('div');
    messageElement.className = `chat-message ${isOwn ? 'own-message' : 'other-message'}`;
    const senderElement = document.createElement('span');
    senderElement.className = 'chat-sender';
    senderElement.textContent = sender + ': ';
    const textElement = document.createElement('span');
    textElement.className = 'chat-text';
    textElement.textContent = message;
    messageElement.appendChild(senderElement);
    messageElement.appendChild(textElement);
    chatMessages.appendChild(messageElement);

    // Scroll to bottom
    chatMessages.scrollTop = chatMessages.scrollHeight;

    // Limit to 50 messages
    while (chatMessages.children.length > 50) {
      chatMessages.removeChild(chatMessages.firstChild);
    }
  }

  clearChat() {
    const chatMessages = document.getElementById('chat-messages');
    chatMessages.innerHTML = '';
  }

  // Mobile chat functions
  toggleMobileChat() {
    const overlay = document.getElementById('mobile-chat-overlay');
    overlay.classList.toggle('show');

    // Sync messages when opening
    if (overlay.classList.contains('show')) {
      this.syncMobileChatMessages();
    }
  }

  closeMobileChat() {
    const overlay = document.getElementById('mobile-chat-overlay');
    overlay.classList.remove('show');
  }

  sendMobileChatMessage() {
    const input = document.getElementById('mobile-chat-input');
    const message = input.value.trim();
    if (message && !this.isPracticeMode && this.currentGameId) {
      if (this.socket) this.socket.emit('chat-message', {
        gameId: this.currentGameId,
        message: message
      });

      // Add to both views: reopening the overlay re-copies the desktop list
      this.addChatMessage(message, 'You', true);
      this.addMobileChatMessage(message, 'You', true);
      input.value = '';
    }
  }

  addMobileChatMessage(message, sender, isOwn = false) {
    const chatMessages = document.getElementById('mobile-chat-messages');
    const messageDiv = document.createElement('div');
    messageDiv.className = `chat-message ${isOwn ? 'own-message' : 'other-message'}`;
    const senderEl = document.createElement('div');
    senderEl.className = 'chat-sender';
    senderEl.textContent = sender;
    const textEl = document.createElement('div');
    textEl.className = 'chat-text';
    textEl.textContent = message;
    messageDiv.appendChild(senderEl);
    messageDiv.appendChild(textEl);
    chatMessages.appendChild(messageDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;

    // Limit to 50 messages
    while (chatMessages.children.length > 50) {
      chatMessages.removeChild(chatMessages.firstChild);
    }
  }

  syncMobileChatMessages() {
    const desktopMessages = document.getElementById('chat-messages');
    const mobileMessages = document.getElementById('mobile-chat-messages');

    // Clear mobile messages
    mobileMessages.innerHTML = '';

    // Copy messages from desktop chat
    Array.from(desktopMessages.children).forEach(message => {
      const clone = message.cloneNode(true);
      mobileMessages.appendChild(clone);
    });

    // Scroll to bottom
    mobileMessages.scrollTop = mobileMessages.scrollHeight;
  }

  // Fullscreen functionality
  toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.log('Error attempting to enable fullscreen:', err);
      });
    } else {
      document.exitFullscreen();
    }
  }

  updateMobileChatVisibility() {
    const toggleBtn = document.getElementById('mobile-chat-toggle');

    // Show mobile chat toggle for multiplayer games only
    if (!this.isPracticeMode && this.currentGameId) {
      toggleBtn.classList.remove('hidden');
    } else {
      toggleBtn.classList.add('hidden');
      this.closeMobileChat();
    }
  }

  // --- Debugging ---

  debugDumpGameState() {
    if (!this.gameState || !this.gameState.board) {
      console.log('No game state available');
      alert('No game state available');
      return;
    }
    const pieceSymbols = {
      'king': {
        'white': '♔',
        'black': '♚'
      },
      'queen': {
        'white': '♕',
        'black': '♛'
      },
      'rook': {
        'white': '♖',
        'black': '♜'
      },
      'bishop': {
        'white': '♗',
        'black': '♝'
      },
      'knight': {
        'white': '♘',
        'black': '♞'
      },
      'pawn': {
        'white': '♙',
        'black': '♟'
      }
    };
    const moveHistory = Array.isArray(this.gameState.moveHistory) ? this.gameState.moveHistory : [];
    const validMoves = Array.isArray(this.validMoves) ? this.validMoves : [];
    let markdown = '## Current Game State\n\n';
    markdown += `**Turn:** ${this.gameState.currentTurn}\n`;
    markdown += `**Status:** ${this.gameState.status || this.gameState.gameStatus || 'unknown'}\n`;
    markdown += `**Player Color:** ${this.playerColor}\n`;
    markdown += `**Practice Mode:** ${this.isPracticeMode ? this.practiceMode : 'false'}\n`;
    markdown += `**Selected Square:** ${this.selectedSquare ? `${String.fromCharCode(97 + this.selectedSquare.col)}${8 - this.selectedSquare.row}` : 'none'}\n`;
    markdown += `**Valid Moves:** ${validMoves.length}\n`;
    markdown += `**In Check:** ${!!this.gameState.inCheck}\n\n`;
    markdown += '| | a | b | c | d | e | f | g | h |\n';
    markdown += '|---|---|---|---|---|---|---|---|---|\n';
    for (let row = 0; row < 8; row++) {
      let rowStr = `| **${8 - row}** |`;
      for (let col = 0; col < 8; col++) {
        const piece = this.gameState.board[row][col];
        if (piece) {
          const symbol = pieceSymbols[piece.type]?.[piece.color] || '?';
          rowStr += ` ${symbol} |`;
        } else {
          rowStr += '   |';
        }
      }
      markdown += rowStr + '\n';
    }
    markdown += '\n**Move History:** ' + moveHistory.length + ' moves\n';
    if (moveHistory.length > 0) {
      const lastMove = moveHistory[moveHistory.length - 1];
      markdown += `**Last Move:** ${this.formatMove(lastMove)}\n`;
    }
    console.log(markdown);

    // Copy to clipboard
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(markdown).then(() => {
        alert('Game state copied to clipboard!\n\nAlso check the browser console for the full output.');
      }).catch(() => {
        // Fallback: show in alert (truncated)
        const shortMarkdown = markdown.substring(0, 500) + (markdown.length > 500 ? '...\n\n[Full output in console]' : '');
        alert('Game state (check console for full version):\n\n' + shortMarkdown);
      });
    } else {
      alert('Game state dumped to the browser console.');
    }
  }
}

// public/index.html bootstraps the app with `typeof WebChessClient === 'function'`
// followed by `new WebChessClient()`. As a top-level class declaration in a classic
// script, WebChessClient lives in the global *lexical* scope and is reachable from
// that inline script, but it is never a property of the global object -- which is why
// nothing inside this file appears to reference it. Publish it explicitly so the
// contract with index.html is visible in the code instead of implicit in the parser's
// scoping rules. This is purely additive: the lexical binding index.html already
// resolves is untouched. globalThis (not window) mirrors src/shared/browser-entry.js
// so the file stays loadable outside the main thread.
globalThis.WebChessClient = WebChessClient;
