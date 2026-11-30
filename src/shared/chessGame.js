const GameStateManager = require('./gameState');
const ChessErrorHandler = require('./errorHandler');
const MoveGenerator = require('./moveGenerator');
const {
  PIECE_VALUES,
  PAWN_PST,
  KNIGHT_PST,
  BISHOP_PST,
  ROOK_PST,
  QUEEN_PST,
  KING_MIDGAME_PST
} = require('./evaluationConstants');

// Optimization: Pre-calculated move offsets to avoid allocation in hot loops
const KNIGHT_MOVES = [
  [-2, -1], [-2, 1], [-1, -2], [-1, 2],
  [1, -2], [1, 2], [2, -1], [2, 1]
];
const ORTHOGONAL_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const DIAGONAL_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
const KING_MOVES = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1], [1, 0], [1, 1]
];

class ChessGame {
  constructor(options = {}) {
    this.currentTurn = 'white';
    this.boardScore = 0;
    this.gameStatus = 'active';
    this.winner = null;
    this.moveHistory = [];
    this.castlingRights = {
      white: { kingside: true, queenside: true },
      black: { kingside: true, queenside: true }
    };
    this.enPassantTarget = null;
    this.halfMoveClock = 0;
    this.fullMoveNumber = 1;
    this.inCheck = false; // Track check status
    this.checkDetails = null; // Store detailed check information
    this.debugMode = false;

    // Initialize game state manager
    this.stateManager = new GameStateManager();

    // Initialize error handler
    this.errorHandler = new ChessErrorHandler();

    // Initialize move generator
    this.moveGenerator = new MoveGenerator(this);

    // Enhanced game state tracking with metadata
    this.gameMetadata = this.stateManager.gameMetadata;
    this.positionHistory = this.stateManager.positionHistory;

    // Game state consistency tracking
    this.stateVersion = this.stateManager.stateVersion;
    this.lastValidatedState = null;

    if (options.isClone) {
      // For cloned games, skip expensive initialization since state will be overwritten
      this.board = [];
    } else {
      // Normal initialization
      this.board = this.initializeBoard();

      // Position history for threefold repetition detection
      // Only needed for fresh games, cloned games will have history copied or rebuilt
      this.positionHistory.push(this.stateManager.getFENPosition(
        this.board, this.currentTurn, this.castlingRights, this.enPassantTarget
      ));
    }
  }

  initializeBoard() {
    const board = Array(8).fill(null).map(() => Array(8).fill(null));
    this.boardScore = 0;

    // Pawns
    for (let i = 0; i < 8; i++) {
      board[1][i] = { type: 'pawn', color: 'black' };
      board[6][i] = { type: 'pawn', color: 'white' };
    }

    // Rooks
    board[0][0] = { type: 'rook', color: 'black' };
    board[0][7] = { type: 'rook', color: 'black' };
    board[7][0] = { type: 'rook', color: 'white' };
    board[7][7] = { type: 'rook', color: 'white' };

    // Knights
    board[0][1] = { type: 'knight', color: 'black' };
    board[0][6] = { type: 'knight', color: 'black' };
    board[7][1] = { type: 'knight', color: 'white' };
    board[7][6] = { type: 'knight', color: 'white' };

    // Bishops
    board[0][2] = { type: 'bishop', color: 'black' };
    board[0][5] = { type: 'bishop', color: 'black' };
    board[7][2] = { type: 'bishop', color: 'white' };
    board[7][5] = { type: 'bishop', color: 'white' };

    // Queens
    board[0][3] = { type: 'queen', color: 'black' };
    board[7][3] = { type: 'queen', color: 'white' };

    // Kings
    board[0][4] = { type: 'king', color: 'black' };
    board[7][4] = { type: 'king', color: 'white' };

    // Initialize piece locations cache and calculate initial score
    this._rebuildPieceLocations(board);

    return board;
  }

  _getPieceValue(piece, row, col) {
    if (!piece) return 0;

    // Material value
    const material = PIECE_VALUES[piece.type];

    // Position value
    let pst;
    switch (piece.type) {
        case 'pawn': pst = PAWN_PST; break;
        case 'knight': pst = KNIGHT_PST; break;
        case 'bishop': pst = BISHOP_PST; break;
        case 'rook': pst = ROOK_PST; break;
        case 'queen': pst = QUEEN_PST; break;
        case 'king': pst = KING_MIDGAME_PST; break;
        default: return 0;
    }

    const tableRow = piece.color === 'white' ? 7 - row : row;
    const positional = pst[tableRow][col];

    const total = material + positional;
    return piece.color === 'white' ? total : -total;
  }

  /**
   * Rebuild the piece locations cache from the board state
   * @param {Array} board - The board to scan (defaults to current board)
   */
  _rebuildPieceLocations(board = this.board) {
    this.pieceLocations = {
      white: [],
      black: []
    };
    this.kingLocations = {
      white: null,
      black: null
    };
    this.boardScore = 0;

    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = board[row][col];
        if (piece) {
          this.pieceLocations[piece.color].push({ row, col });
          if (piece.type === 'king') {
            this.kingLocations[piece.color] = { row, col };
          }
          this.boardScore += this._getPieceValue(piece, row, col);
        }
      }
    }
  }

  /**
   * Update piece location in cache
   * @param {string} color - Piece color
   * @param {Object} from - Old location
   * @param {Object} to - New location
   */
  _updatePieceLocation(color, from, to) {
    const locations = this.pieceLocations[color];
    const index = locations.findIndex(loc => loc.row === from.row && loc.col === from.col);

    if (index !== -1) {
      locations[index] = { row: to.row, col: to.col };
    } else {
      // Should not happen if cache is consistent
      locations.push({ row: to.row, col: to.col });
    }
  }

  /**
   * Remove piece location from cache
   * @param {string} color - Piece color
   * @param {Object} location - Location to remove
   */
  _removePieceLocation(color, location) {
    const locations = this.pieceLocations[color];
    const index = locations.findIndex(loc => loc.row === location.row && loc.col === location.col);

    if (index !== -1) {
      locations.splice(index, 1);
    }
  }

  makeMove(moveOrFrom, toParam, promotionParam, options = {}) {
    try {
      // Handle both calling patterns:
      // 1. makeMove({ from: {...}, to: {...}, promotion: '...' })
      // 2. makeMove({ row: 6, col: 4 }, { row: 4, col: 4 }, 'queen')
      // 3. makeMove(move, null, null, { silent: true }) for AI operations
      let move;
      if (toParam !== undefined && toParam !== null) {
        // Called with separate parameters
        move = {
          from: moveOrFrom,
          to: toParam,
          promotion: promotionParam
        };
      } else {
        // Called with single move object
        move = moveOrFrom;
      }

      // Enhanced validation with detailed error reporting
      if (!options.skipValidation) {
        const validation = this.validateMove(move);
        if (!validation.success) {
          // Return the full validation error structure from error handler
          return validation;
        }
      }

      const { from, to, promotion } = move;
      const piece = this.board[from.row][from.col];

      // Even without full validation (AI search, internal callers), refuse
      // a move that cannot be applied before anything is mutated: the turn
      // check further down used to throw after the board had changed,
      // leaving a half-applied move with no history entry to undo.
      if (options.skipValidation) {
        if (!piece) {
          return this.errorHandler.createError('NO_PIECE', 'No piece at source square');
        }
        if (piece.color !== this.currentTurn) {
          return this.errorHandler.createError('WRONG_TURN', 'Not your turn');
        }
      }

      // Store original piece for game state update
      const originalPiece = { ...piece };

      // Capture pre-move state for undo functionality
      const preMoveState = {
        castlingRights: {
          white: { ...this.castlingRights.white },
          black: { ...this.castlingRights.black }
        },
        enPassantTarget: this.enPassantTarget ? { ...this.enPassantTarget } : null,
        halfMoveClock: this.halfMoveClock,
        fullMoveNumber: this.fullMoveNumber,
        inCheck: this.inCheck,
        checkDetails: this.checkDetails,
        gameStatus: this.gameStatus,
        winner: this.winner,
        boardScore: this.boardScore
      };

      // Read the target square BEFORE executing the move (needed for halfMoveClock)
      const targetPiece = this.board[to.row][to.col];

      // Update castling rights BEFORE executing the move (so we can check captured pieces)
      this.updateCastlingRights(from, to, originalPiece);

      // Capture the move number the move is played on (it increments after black's move)
      const moveNumber = this.fullMoveNumber;

      // Execute the move (pass preMoveState to be stored in history)
      const moveData = this.executeMoveOnBoard(from, to, piece, promotion, preMoveState);

      // Update game state (pass original piece since board has changed)
      this.updateGameState(from, to, originalPiece, options.silent, targetPiece);

      // Record the move now that turn and en passant state reflect the
      // post-move position, so the repetition history is accurate.
      this.stateManager.addMoveToHistory(
        this.moveHistory,
        moveData,
        moveNumber,
        this.getGameStateForSnapshot()
      );

      // Check for game end conditions
      if (!options.skipGameEndCheck) {
        this.checkGameEnd();
      }

      // Return success response using error handler
      return this.errorHandler.createSuccess('Move executed successfully', {
        from,
        to,
        piece: originalPiece,
        promotion,
        gameStatus: this.gameStatus,
        currentTurn: this.currentTurn
      });
    } catch (error) {
      // Handle any unexpected errors
      return this.errorHandler.createError('SYSTEM_ERROR',
        'An unexpected error occurred while executing the move',
        [error.message],
        { moveOrFrom, toParam, promotionParam, error: error.stack }
      );
    }
  }

  /**
   * Comprehensive move validation with detailed error reporting
   * @param {Object} move - The move to validate
   * @returns {Object} Validation result with detailed information
   */
  validateMove(move) {
    try {
      // Step 1: Format validation
      const formatValidation = this.validateMoveFormat(move);
      if (formatValidation.success === false || formatValidation.isValid === false) {
        return formatValidation;
      }
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during move validation: ' + error.message
      );
    }

    const { from, to, promotion } = move;

    // Step 2: Game state validation (check before coordinates for priority)
    const gameStateValidation = this.validateGameState();
    if (gameStateValidation.success === false || gameStateValidation.isValid === false) {
      return gameStateValidation;
    }

    // Step 3: Coordinate validation
    const coordinateValidation = this.validateCoordinates(from, to);
    if (coordinateValidation.success === false || coordinateValidation.isValid === false) {
      return coordinateValidation;
    }

    // Step 4: Piece validation
    const pieceValidation = this.validatePieceAtSquare(from);
    if (pieceValidation.success === false || pieceValidation.isValid === false) {
      return pieceValidation;
    }

    const piece = this.board[from.row][from.col];

    // Step 5: Turn validation
    const turnValidation = this.validateTurn(piece);
    if (turnValidation.success === false || turnValidation.isValid === false) {
      return turnValidation;
    }

    const isCastlingAttempt = piece.type === 'king' && Math.abs(to.col - from.col) === 2 && from.row === to.row;

    // Step 6: Movement pattern validation
    if (!isCastlingAttempt) {
      const movementValidation = this.validateMovementPattern(from, to, piece);
      if (movementValidation.success === false || movementValidation.isValid === false) {
        return movementValidation;
      }
    }

    // Step 7: Path validation (except for knights and castling)
    if (piece.type !== 'knight' && !isCastlingAttempt) {
      const pathValidation = this.validatePath(from, to);
      if (pathValidation.success === false || pathValidation.isValid === false) {
        return pathValidation;
      }
    }

    // Step 8: Capture validation (except for castling)
    if (!isCastlingAttempt) {
      const captureValidation = this.validateCapture(from, to, piece);
      if (captureValidation.success === false || captureValidation.isValid === false) {
        return captureValidation;
      }
    }

    // Step 9: Special move validation (pass null for inCheck initially to avoid early call)
    let currentlyInCheck = null;

    // Castling attempt requires check status
    if (isCastlingAttempt) {
      currentlyInCheck = this.isInCheck(piece.color);
    }

    const specialMoveValidation = this.validateSpecialMoves(from, to, piece, promotion, currentlyInCheck);
    if (specialMoveValidation.success === false || specialMoveValidation.isValid === false) {
      return specialMoveValidation;
    }

    // Step 10: Check validation - either resolution (if in check) or constraint (if not in check)
    if (currentlyInCheck === null) {
      currentlyInCheck = this.isInCheck(piece.color);
    }

    if (currentlyInCheck) {
      // When in check, validate that the move resolves the check
      const checkResolutionValidation = this.validateCheckResolution(from, to, piece);
      if (checkResolutionValidation.success === false || checkResolutionValidation.isValid === false) {
        return checkResolutionValidation;
      }
    } else {
      // When not in check, validate that the move doesn't put king in check
      const checkValidation = this.validateCheckConstraints(from, to, piece, currentlyInCheck);
      if (checkValidation.success === false || checkValidation.isValid === false) {
        return checkValidation;
      }
    }

    return {
      success: true,
      isValid: true,
      message: 'Valid move',
      data: {},
      validation: {
        formatValid: true,
        coordinatesValid: true,
        gameStateValid: true,
        pieceValid: true,
        turnValid: true,
        movementValid: true,
        pathValid: piece.type === 'knight' ? true : true,
        captureValid: true,
        specialRulesValid: true,
        checkValid: true
      }
    };
  }

  /**
   * Validate move format and structure
   * @param {Object} move - The move to validate
   * @returns {Object} Validation result
   */
  validateMoveFormat(move) {
    try {
      const errors = [];

      if (!move || typeof move !== 'object') {
        return this.errorHandler.createError(
          'MALFORMED_MOVE',
          'Move must be an object'
        );
      }

      if (!move.from || typeof move.from !== 'object') {
        errors.push('Move must have a valid "from" square object');
      }

      if (!move.to || typeof move.to !== 'object') {
        errors.push('Move must have a valid "to" square object');
      }

      if (move.from && (typeof move.from.row !== 'number' || typeof move.from.col !== 'number' ||
        !Number.isInteger(move.from.row) || !Number.isInteger(move.from.col) ||
        !Number.isFinite(move.from.row) || !Number.isFinite(move.from.col))) {
        return this.errorHandler.createError(
          'INVALID_COORDINATES',
          'From square must have valid integer row and col properties'
        );
      }

      if (move.to && (typeof move.to.row !== 'number' || typeof move.to.col !== 'number' ||
        !Number.isInteger(move.to.row) || !Number.isInteger(move.to.col) ||
        !Number.isFinite(move.to.row) || !Number.isFinite(move.to.col))) {
        return this.errorHandler.createError(
          'INVALID_COORDINATES',
          'To square must have valid integer row and col properties'
        );
      }

      if (move.promotion && typeof move.promotion !== 'string') {
        errors.push('Promotion must be a string if provided');
      }

      const p = move.promotion;
      if (p && p !== 'queen' && p !== 'rook' && p !== 'bishop' && p !== 'knight') {
        errors.push('Promotion must be one of: queen, rook, bishop, knight');
      }

      if (errors.length > 0) {
        return this.errorHandler.createError(
          'INVALID_FORMAT',
          'Move format is incorrect. Check your move structure.'
        );
      }

      return { success: true, isValid: true };
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during move format validation: ' + error.message
      );
    }
  }

  /**
   * Validate coordinate bounds
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @returns {Object} Validation result
   */
  validateCoordinates(from, to) {
    try {
      const errors = [];

      if (!this.isValidSquare(from)) {
        errors.push(`Invalid source coordinates: row ${from.row}, col ${from.col}`);
      }

      if (!this.isValidSquare(to)) {
        errors.push(`Invalid destination coordinates: row ${to.row}, col ${to.col}`);
      }

      if (from.row === to.row && from.col === to.col) {
        errors.push('Source and destination squares cannot be the same');
      }

      if (errors.length > 0) {
        return this.errorHandler.createError(
          'INVALID_COORDINATES',
          'Invalid coordinates'
        );
      }

      return { success: true, isValid: true };
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during coordinate validation: ' + error.message
      );
    }
  }

  /**
   * Validate current game state allows moves
   * @returns {Object} Validation result
   */
  validateGameState() {
    try {
      // 'check' is a continuing state: the player in check must be able to
      // make a move that resolves it. Only terminal states block moves.
      if (this.gameStatus !== 'active' && this.gameStatus !== 'check') {
        return this.errorHandler.createError(
          'GAME_NOT_ACTIVE',
          'Game is not active'
        );
      }

      return { success: true, isValid: true };
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during game state validation: ' + error.message
      );
    }
  }

  /**
   * Validate piece exists at source square
   * @param {Object} from - Source square
   * @returns {Object} Validation result
   */
  validatePieceAtSquare(from) {
    try {
      const piece = this.board[from.row][from.col];

      if (!piece) {
        return this.errorHandler.createError(
          'NO_PIECE',
          'No piece at source square'
        );
      }

      if (!piece.type || !piece.color) {
        return this.errorHandler.createError(
          'INVALID_PIECE',
          'Invalid piece data'
        );
      }

      const validTypes = ['pawn', 'rook', 'knight', 'bishop', 'queen', 'king'];
      const validColors = ['white', 'black'];

      if (!validTypes.includes(piece.type)) {
        return this.errorHandler.createError(
          'INVALID_PIECE_TYPE',
          `Invalid piece type: ${piece.type}`
        );
      }

      if (!validColors.includes(piece.color)) {
        return this.errorHandler.createError(
          'INVALID_PIECE_COLOR',
          `Invalid piece color: ${piece.color}`
        );
      }

      return { success: true, isValid: true };
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during piece validation: ' + error.message
      );
    }
  }

  /**
   * Validate it's the correct player's turn
   * @param {Object} piece - The piece being moved
   * @returns {Object} Validation result
   */
  validateTurn(piece) {
    try {
      if (piece.color !== this.currentTurn) {
        return this.errorHandler.createError(
          'WRONG_TURN',
          'Not your turn'
        );
      }

      return { success: true, isValid: true };
    } catch (error) {
      return this.errorHandler.createError(
        'SYSTEM_ERROR',
        'Error during turn validation: ' + error.message
      );
    }
  }

  /**
   * Validate piece movement pattern
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {Object} Validation result
   */
  validateMovementPattern(from, to, piece) {
    let isValidMovement;

    switch (piece.type) {
      case 'pawn':
        isValidMovement = this.isValidPawnMove(from, to, piece);
        break;
      case 'rook':
        isValidMovement = this.isValidRookMove(from, to);
        break;
      case 'knight':
        isValidMovement = this.isValidKnightMove(from, to);
        break;
      case 'bishop':
        isValidMovement = this.isValidBishopMove(from, to);
        break;
      case 'queen':
        isValidMovement = this.isValidQueenMove(from, to);
        break;
      case 'king':
        isValidMovement = this.isValidKingMove(from, to, piece);
        break;
      default:
        return this.errorHandler.createError(
          'UNKNOWN_PIECE_TYPE',
          'Unknown piece type'
        );
    }

    if (!isValidMovement) {
      return this.errorHandler.createError(
        'INVALID_MOVEMENT',
        'This piece cannot move in that pattern.'
      );
    }

    return { success: true, isValid: true };
  }

  /**
   * Validate path is clear for sliding pieces
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @returns {Object} Validation result
   */
  validatePath(from, to) {
    if (!this.isPathClear(from, to)) {
      return this.errorHandler.createError(
        'PATH_BLOCKED',
        'The path is blocked by other pieces.'
      );
    }

    return { success: true, isValid: true };
  }

  /**
   * Validate capture rules
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {Object} Validation result
   */
  validateCapture(from, to, piece) {
    const target = this.board[to.row][to.col];

    if (target && target.color === piece.color) {
      return this.errorHandler.createError(
        'CAPTURE_OWN_PIECE',
        'You cannot capture your own pieces.'
      );
    }

    return { success: true, isValid: true };
  }

  /**
   * Validate special moves (castling, en passant, promotion)
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @param {string} promotion - Promotion piece type
   * @returns {Object} Validation result
   */
  validateSpecialMoves(from, to, piece, promotion, inCheck = null) {
    // Castling validation
    if (piece.type === 'king' && Math.abs(to.col - from.col) === 2) {
      const castlingValidation = this.validateCastling(from, to, piece.color, inCheck);
      if (castlingValidation.success === false || castlingValidation.isValid === false) {
        return castlingValidation;
      }
    }

    // Pawn promotion validation
    if (piece.type === 'pawn') {
      const promotionRow = piece.color === 'white' ? 0 : 7;

      // Check if pawn is moving to promotion row
      if (to.row === promotionRow) {
        if (promotion) {
          // Validate promotion piece type
          const validPromotions = ['queen', 'rook', 'bishop', 'knight'];
          if (!validPromotions.includes(promotion)) {
            return this.errorHandler.createError(
              'INVALID_PROMOTION',
              'Invalid pawn promotion piece selected.'
            );
          }
        }
        // If no promotion specified, it will default to queen in executeMoveOnBoard
      }

      // Validate en passant capture
      if (this.enPassantTarget &&
        to.row === this.enPassantTarget.row &&
        to.col === this.enPassantTarget.col) {
        // Ensure the move is a valid diagonal capture pattern
        const rowDiff = to.row - from.row;
        const colDiff = Math.abs(to.col - from.col);
        const direction = piece.color === 'white' ? -1 : 1;

        if (rowDiff !== direction || colDiff !== 1) {
          return this.errorHandler.createError(
            'INVALID_EN_PASSANT',
            'En passant capture is not valid here.'
          );
        }
        const capturedPawnRow = from.row;
        const capturedPawnCol = to.col;
        const capturedPawn = this.board[capturedPawnRow][capturedPawnCol];

        if (!capturedPawn ||
          capturedPawn.type !== 'pawn' ||
          capturedPawn.color === piece.color) {
          return this.errorHandler.createError(
            'INVALID_EN_PASSANT_TARGET',
            'Invalid en passant target',
            ['No valid enemy pawn to capture via en passant'],
            { specialRulesValid: false }
          );
        }
      }
    }

    return { success: true, isValid: true };
  }

  /**
   * Enhanced check constraint validation with comprehensive self-check prevention
   * Validates that moves don't put own king in check and handles pinned pieces correctly
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {Object} Validation result
   */
  validateCheckConstraints(from, to, piece, inCheck = null) {
    // When king is already in check, skip all check constraint validation
    // since check resolution validation handles this case
    const currentlyInCheck = inCheck !== null ? inCheck : this.isInCheck(piece.color);
    if (currentlyInCheck) {
      return { success: true, isValid: true };
    }

    // Check if the piece is pinned
    const pinInfo = this.isPiecePinned(from, piece.color);

    if (pinInfo.isPinned) {
      // Check if the pinned piece move is valid
      if (!this.isPinnedPieceMoveValid(from, to, pinInfo)) {
        return this.errorHandler.createError(
          'PINNED_PIECE_INVALID_MOVE',
          'Pinned piece cannot move without exposing king'
        );
      }
    }

    // General check constraint validation - check if move would put king in check
    if (this.wouldBeInCheck && this.wouldBeInCheck(from, to, piece.color)) {
      return this.errorHandler.createError(
        'KING_IN_CHECK',
        'This move would put your king in check.'
      );
    }

    return { success: true, isValid: true };
  }

  /**
   * Extract promotion information from a move for validation purposes
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {string|null} Promotion piece type or null
   */
  extractPromotionFromMove(from, to, piece) {
    if (piece.type === 'pawn') {
      const promotionRow = piece.color === 'white' ? 0 : 7;
      if (to.row === promotionRow) {
        // For validation purposes, assume queen promotion if not specified
        // The actual promotion will be handled in the move execution
        return 'queen';
      }
    }
    return null;
  }

  /**
   * Validate that a move resolves check through blocking, capturing, or king movement
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {Object} Validation result
   */
  validateCheckResolution(from, to, piece) {
    if (!this.checkDetails) {
      return this.errorHandler.createSuccess('No check to resolve', {}, { checkValid: true }); // No check to resolve
    }

    const { isDoubleCheck } = this.checkDetails;

    // In double check, only king moves are allowed
    if (isDoubleCheck && piece.type !== 'king') {
      return this.errorHandler.createError(
        'DOUBLE_CHECK_KING_ONLY',
        'Only king can move in double check',
        ['In double check, only the king can move'],
        { checkValid: false }
      );
    }

    // The authoritative test: simulate the move and verify the king is no
    // longer in check. This correctly handles pinned pieces (a pinned piece
    // may not capture or block if doing so exposes the king to a different
    // attacker), en passant evasions (the captured pawn leaves a different
    // square than the capture destination), and king moves in double check.
    if (this.wouldBeInCheck(from, to, piece.color)) {
      return this.errorHandler.createError(
        'CHECK_NOT_RESOLVED',
        'Move does not resolve check',
        ['This move does not resolve the check by capturing, blocking, or moving the king'],
        { checkValid: false }
      );
    }

    return this.errorHandler.createSuccess('Check resolution is valid', {}, { checkValid: true });
  }

  /**
   * Determine how a move resolves check (capture, block, or king move)
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @param {Object} attacker - The attacking piece details
   * @returns {string} Type of check resolution
   */
  getCheckResolutionType(from, to, piece, attacker) {
    const kingPos = this.findKing(piece.color);

    // Any resolution must actually leave the king safe (this also catches
    // pinned pieces whose capture/block would expose the king).
    if (this.wouldBeInCheck(from, to, piece.color)) {
      return 'invalid';
    }

    if (piece.type === 'king') {
      return 'king_move';
    }

    // Capture attacking piece
    if (to.row === attacker.position.row && to.col === attacker.position.col) {
      return 'capture_attacker';
    }

    // En passant capture of a checking pawn: the capturing pawn lands behind
    // the attacker rather than on its square.
    if (piece.type === 'pawn' && this.enPassantTarget &&
      to.row === this.enPassantTarget.row && to.col === this.enPassantTarget.col &&
      attacker.piece.type === 'pawn' &&
      attacker.position.row === from.row && attacker.position.col === to.col) {
      return 'capture_attacker';
    }

    // Block attack (only possible for sliding pieces: rook, bishop, queen)
    if (['rook', 'bishop', 'queen'].includes(attacker.piece.type)) {
      if (this.isBlockingSquare(to, attacker.position, kingPos)) {
        return 'block_attack';
      }
    }

    return 'invalid';
  }

  isValidMove(from, to, piece) {
    return this.moveGenerator.isValidMove(from, to, piece);
  }

  isPathClear(from, to) {
    return this.moveGenerator.isPathClear(from, to);
  }

  isBlockingSquare(blockSquare, attackerPos, kingPos) {
    return this.moveGenerator.isBlockingSquare(blockSquare, attackerPos, kingPos);
  }
  isValidSquare(pos) {
    return this.moveGenerator.isValidSquare(pos);
  }

  isValidBishopMove(from, to) {
    return this.moveGenerator.isValidBishopMove(from, to, this.board[from.row][from.col]);
  }

  isValidQueenMove(from, to) {
    return this.moveGenerator.isValidQueenMove(from, to, this.board[from.row][from.col]);
  }

  isValidKingMove(from, to, piece) {
    return this.moveGenerator.isValidKingMove(from, to, piece);
  }

  isValidRookMove(from, to) {
    return this.moveGenerator.isValidRookMove(from, to);
  }

  isValidKnightMove(from, to) {
    return this.moveGenerator.isValidKnightMove(from, to);
  }

  isValidPawnMove(from, to, piece) {
    return this.moveGenerator.isValidPawnMove(from, to, piece);
  }


  /**
   * Comprehensive FIDE-compliant castling validation
   * Validates all castling requirements including rights, path clearing, and check constraints
   * @param {Object} from - King's source square
   * @param {Object} to - King's destination square
   * @param {string} color - Color of the king attempting to castle
   * @returns {boolean} True if castling is valid
   */
  canCastle(from, to, color, inCheck = null) {
    // Validate basic parameters
    if (!this.isValidSquare(from) || !this.isValidSquare(to) || !color) {
      return false;
    }

    const row = color === 'white' ? 7 : 0;
    const kingside = to.col > from.col;

    // Validate king is on correct starting square
    if (from.row !== row || from.col !== 4) {
      return false;
    }

    // Validate king destination is correct for castling
    const expectedKingDestination = kingside ? 6 : 2;
    if (to.row !== row || to.col !== expectedKingDestination) {
      return false;
    }

    // Check castling rights - king and rook must not have moved
    if (!this.castlingRights[color][kingside ? 'kingside' : 'queenside']) {
      return false;
    }

    // Verify rook is still in correct position
    const rookCol = kingside ? 7 : 0;
    const rook = this.board[row][rookCol];
    if (!rook || rook.type !== 'rook' || rook.color !== color) {
      return false;
    }

    // Check if king is currently in check (cannot castle while in check)
    const currentlyInCheck = inCheck !== null ? inCheck : this.isInCheck(color);
    if (currentlyInCheck) {
      return false;
    }

    // Check if path between king and rook is clear
    const step = kingside ? 1 : -1;
    const pathStart = from.col + step;
    const pathEnd = rookCol;

    for (let col = pathStart; col !== pathEnd; col += step) {
      if (this.board[row][col]) {
        return false; // Path is blocked
      }
    }

    // Check if king passes through or ends up in check
    // King must not pass through check or end up in check
    const squaresToCheck = kingside ? [5, 6] : [2, 3]; // Squares king passes through/ends on

    for (const col of squaresToCheck) {
      if (this.isSquareUnderAttack(row, col, color)) {
        return false; // King would pass through or end up in check
      }
    }

    return true;
  }

  /**
   * Enhanced castling validation with detailed error reporting
   * Provides specific reasons why castling is invalid
   * @param {Object} from - King's source square
   * @param {Object} to - King's destination square
   * @param {string} color - Color of the king attempting to castle
   * @returns {Object} Detailed validation result
   */
  validateCastling(from, to, color, inCheck = null) {
    const errors = [];

    // Validate basic parameters
    if (!this.isValidSquare(from) || !this.isValidSquare(to) || !color) {
      return this.errorHandler.createError(
        'INVALID_CASTLING',
        'Invalid castling parameters',
        ['Invalid coordinates or color for castling']
      );
    }

    const row = color === 'white' ? 7 : 0;
    const kingside = to.col > from.col;
    const castlingSide = kingside ? 'kingside' : 'queenside';

    // Validate king is on correct starting square
    if (from.row !== row || from.col !== 4) {
      errors.push(`King must be on starting square (row ${row}, col 4) to castle`);
    }

    // Validate king destination is correct for castling
    const expectedKingDestination = kingside ? 6 : 2;
    if (to.row !== row || to.col !== expectedKingDestination) {
      errors.push(`Invalid king destination for ${castlingSide} castling`);
    }

    // Check castling rights
    if (!this.castlingRights[color][castlingSide]) {
      if (castlingSide === 'kingside') {
        errors.push('Kingside castling rights lost (king or kingside rook has moved)');
      } else {
        errors.push('Queenside castling rights lost (king or queenside rook has moved)');
      }
    }

    // Verify rook is still in correct position
    const rookCol = kingside ? 7 : 0;
    const rook = this.board[row][rookCol];
    if (!rook || rook.type !== 'rook' || rook.color !== color) {
      errors.push(`${castlingSide} rook is missing or has been moved`);
    }

    // Check if king is currently in check
    const currentlyInCheck = inCheck !== null ? inCheck : this.isInCheck(color);
    if (currentlyInCheck) {
      errors.push('Cannot castle while in check');
    }

    // Check if path between king and rook is clear
    const step = kingside ? 1 : -1;
    const pathStart = from.col + step;
    const pathEnd = rookCol;

    for (let col = pathStart; col !== pathEnd; col += step) {
      if (this.board[row][col]) {
        errors.push(`Path blocked by piece at row ${row}, col ${col}`);
        break; // Only report first blocking piece
      }
    }

    // Check if king passes through or ends up in check
    const squaresToCheck = kingside ? [5, 6] : [2, 3];

    for (const col of squaresToCheck) {
      if (this.isSquareUnderAttack(row, col, color)) {
        if (col === to.col) {
          errors.push(`King would be in check at destination square (row ${row}, col ${col})`);
        } else {
          errors.push(`King would pass through check at square (row ${row}, col ${col})`);
        }
      }
    }

    if (errors.length > 0) {
      return this.errorHandler.createError(
        'INVALID_CASTLING',
        `Invalid ${castlingSide} castling: ${errors[0]}`,
        errors
      );
    }

    return this.errorHandler.createSuccess(`Valid ${castlingSide} castling`);
  }

  /**
   * Execute the move on the board
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @param {string} promotion - Promotion piece type (for pawn promotion)
   */
  executeMoveOnBoard(from, to, piece, promotion, preMoveState = null) {
    // Score update: Remove moving piece from source
    this.boardScore -= this._getPieceValue(piece, from.row, from.col);

    const target = this.board[to.row][to.col];
    let capturedPiece = target;
    let isEnPassant = false;
    let isCastling = false;

    // Handle en passant capture
    if (piece.type === 'pawn' && this.enPassantTarget &&
      to.row === this.enPassantTarget.row && to.col === this.enPassantTarget.col) {
      // Remove the captured pawn (which is on the same row as the moving pawn)
      const capturedPawnRow = from.row;
      const capturedPawnCol = to.col;
      capturedPiece = this.board[capturedPawnRow][capturedPawnCol];

      // Update cache for captured pawn
      if (capturedPiece) {
        // Score update: Remove captured pawn (En Passant)
        this.boardScore -= this._getPieceValue(capturedPiece, capturedPawnRow, capturedPawnCol);
        this._removePieceLocation(capturedPiece.color, { row: capturedPawnRow, col: capturedPawnCol });
      }

      this.board[capturedPawnRow][capturedPawnCol] = null;
      isEnPassant = true;
    }
    // Score update: Remove captured piece (Standard)
    else if (capturedPiece) {
      this.boardScore -= this._getPieceValue(capturedPiece, to.row, to.col);
    }

    // Handle castling
    if (piece.type === 'king' && Math.abs(to.col - from.col) === 2) {
      const rookFromCol = to.col > from.col ? 7 : 0;
      const rookToCol = to.col > from.col ? 5 : 3;
      const rook = this.board[from.row][rookFromCol];

      // Update cache for rook move
      if (rook) {
        // Score update: Move rook
        this.boardScore -= this._getPieceValue(rook, from.row, rookFromCol);
        this.boardScore += this._getPieceValue(rook, from.row, rookToCol);

        this._updatePieceLocation(rook.color, { row: from.row, col: rookFromCol }, { row: from.row, col: rookToCol });
      }

      this.board[from.row][rookToCol] = rook;
      this.board[from.row][rookFromCol] = null;
      isCastling = true;
    }

    // Update piece locations cache for the moving piece
    this._updatePieceLocation(piece.color, from, to);
    if (piece.type === 'king') {
      this.kingLocations[piece.color] = { row: to.row, col: to.col };
    }

    // Update cache for standard capture
    if (capturedPiece && !isEnPassant) {
       this._removePieceLocation(capturedPiece.color, to);
       // Update king cache if king was captured (should not happen in standard chess)
       if (capturedPiece.type === 'king') {
         this.kingLocations[capturedPiece.color] = null;
       }
    }

    // Execute the basic move
    this.board[to.row][to.col] = piece;
    this.board[from.row][from.col] = null;

    // Handle pawn promotion
    let promotionPiece = null;
    let finalPiece = piece;

    if (piece.type === 'pawn') {
      const promotionRow = piece.color === 'white' ? 0 : 7;
      if (to.row === promotionRow) {
        // Default to queen if no promotion specified
        promotionPiece = promotion || 'queen';

        // Validate promotion piece (should already be validated, but double-check)
        const validPromotions = ['queen', 'rook', 'bishop', 'knight'];
        if (!validPromotions.includes(promotionPiece)) {
          promotionPiece = 'queen'; // Fallback to queen
        }

        finalPiece = {
          type: promotionPiece,
          color: piece.color
        };

        // Replace pawn with promoted piece
        this.board[to.row][to.col] = finalPiece;
      }
    }

    // Score update: Add moving piece at destination (using final piece type/value)
    this.boardScore += this._getPieceValue(finalPiece, to.row, to.col);

    // Record move in history with enhanced tracking. The history entry is
    // added by makeMove AFTER updateGameState runs, so the recorded
    // position carries the correct side-to-move and en passant target
    // (required for accurate threefold repetition detection).
    return {
      from: { row: from.row, col: from.col },
      to: { row: to.row, col: to.col },
      piece: piece.type,
      color: piece.color,
      captured: capturedPiece ? capturedPiece.type : null,
      promotion: promotionPiece,
      castling: isCastling ? (to.col > from.col ? 'kingside' : 'queenside') : null,
      enPassant: isEnPassant,
      timestamp: Date.now(),
      preMoveState
    };
  }

  /**
   * Comprehensive castling rights management system
   * Updates castling rights when king or rooks move, or when rooks are captured
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece that moved
   */
  /**
   * Enhanced castling rights management system with comprehensive tracking
   * Updates castling rights automatically when king or rooks move or are captured
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece that moved
   */
  updateCastlingRights(from, to, piece) {
    // Store original rights for comparison
    // Optimized: Only store if needed for debugging, and use shallow copy instead of expensive JSON serialization
    let originalRights = null;
    if (this.debugMode) {
      originalRights = {
        white: { ...this.castlingRights.white },
        black: { ...this.castlingRights.black }
      };
    }

    // Check if a rook was captured BEFORE the move (affects opponent's castling rights)
    const capturedPiece = this.board[to.row][to.col];
    if (capturedPiece && capturedPiece.type === 'rook') {
      this.updateCastlingRightsForCapturedRook(to, capturedPiece);
    }

    // If king moves, lose all castling rights for that color
    if (piece.type === 'king') {
      this.updateCastlingRightsForKingMove(piece.color);
      return;
    }

    // If rook moves from starting position, lose castling rights for that side
    if (piece.type === 'rook') {
      this.updateCastlingRightsForRookMove(from, piece);
    }

    // Track castling rights changes for debugging and validation
    if (this.debugMode) {
      this.trackCastlingRightsChanges(originalRights, this.castlingRights, { from, to, piece });
    }
  }

  /**
   * Update castling rights when a rook is captured
   * @param {Object} captureSquare - Square where rook was captured
   * @param {Object} capturedRook - The captured rook piece
   */
  updateCastlingRightsForCapturedRook(captureSquare, capturedRook) {
    const capturedColor = capturedRook.color;
    const rookStartingRow = capturedColor === 'white' ? 7 : 0;

    // Only lose castling rights if rook was captured on its starting square
    if (captureSquare.row === rookStartingRow) {
      if (captureSquare.col === 0) {
        // Queenside rook captured
        this.castlingRights[capturedColor].queenside = false;
      } else if (captureSquare.col === 7) {
        // Kingside rook captured
        this.castlingRights[capturedColor].kingside = false;
      }
    }
  }

  /**
   * Update castling rights when king moves
   * @param {string} color - Color of the king that moved
   */
  updateCastlingRightsForKingMove(color) {
    // King moving loses all castling rights for that color
    this.castlingRights[color].kingside = false;
    this.castlingRights[color].queenside = false;
  }

  /**
   * Update castling rights when rook moves
   * @param {Object} from - Source square of rook move
   * @param {Object} rook - The rook piece that moved
   */
  updateCastlingRightsForRookMove(from, rook) {
    const startingRow = rook.color === 'white' ? 7 : 0;

    // Only lose castling rights if rook is moving FROM its starting position
    if (from.row === startingRow) {
      if (from.col === 0) {
        // Queenside rook moved from starting position
        this.castlingRights[rook.color].queenside = false;
      } else if (from.col === 7) {
        // Kingside rook moved from starting position
        this.castlingRights[rook.color].kingside = false;
      }
    }
  }

  /**
   * Track castling rights changes for debugging and validation
   * @param {Object} originalRights - Rights before the move
   * @param {Object} newRights - Rights after the move
   * @param {Object} moveInfo - Information about the move
   */
  trackCastlingRightsChanges(originalRights, newRights, moveInfo) {
    // Castling rights logging removed in production
  }

  /**
   * Validate castling rights for both kingside and queenside castling
   * @param {string} color - Color to validate castling rights for
   * @param {string} side - 'kingside' or 'queenside'
   * @returns {Object} Validation result with detailed information
   */
  validateCastlingRightsForSide(color, side) {
    if (!['kingside', 'queenside'].includes(side)) {
      return this.errorHandler.createError(
        'INVALID_CASTLING',
        'Invalid castling side',
        [`Side must be 'kingside' or 'queenside', got: ${side}`]
      );
    }

    if (!['white', 'black'].includes(color)) {
      return this.errorHandler.createError(
        'INVALID_COLOR',
        'Invalid color',
        [`Color must be 'white' or 'black', got: ${color}`]
      );
    }

    const hasRights = this.castlingRights[color][side];
    const errors = [];

    if (!hasRights) {
      errors.push(`${color} has lost ${side} castling rights`);
    }

    // Validate that king and rook are in correct positions
    const row = color === 'white' ? 7 : 0;
    const king = this.board[row][4];

    if (!king || king.type !== 'king' || king.color !== color) {
      errors.push(`${color} king is not on starting square`);
    }

    const rookCol = side === 'kingside' ? 7 : 0;
    const rook = this.board[row][rookCol];

    if (!rook || rook.type !== 'rook' || rook.color !== color) {
      errors.push(`${color} ${side} rook is not on starting square`);
    }

    if (errors.length === 0) {
      return this.errorHandler.createSuccess(
        `${color} ${side} castling rights are valid`,
        {
          hasRights: hasRights,
          kingInPosition: king && king.type === 'king' && king.color === color,
          rookInPosition: rook && rook.type === 'rook' && rook.color === color
        }
      );
    } else {
      return this.errorHandler.createError(
        'INVALID_CASTLING',
        `${color} ${side} castling rights validation failed`,
        errors,
        {
          hasRights: hasRights,
          kingInPosition: king && king.type === 'king' && king.color === color,
          rookInPosition: rook && rook.type === 'rook' && rook.color === color
        }
      );
    }
  }

  /**
   * Get comprehensive castling rights status for both colors
   * @returns {Object} Complete castling rights information
   */
  getCastlingRightsStatus() {
    return {
      white: {
        kingside: {
          hasRights: this.castlingRights.white.kingside,
          validation: this.validateCastlingRightsForSide('white', 'kingside')
        },
        queenside: {
          hasRights: this.castlingRights.white.queenside,
          validation: this.validateCastlingRightsForSide('white', 'queenside')
        }
      },
      black: {
        kingside: {
          hasRights: this.castlingRights.black.kingside,
          validation: this.validateCastlingRightsForSide('black', 'kingside')
        },
        queenside: {
          hasRights: this.castlingRights.black.queenside,
          validation: this.validateCastlingRightsForSide('black', 'queenside')
        }
      }
    };
  }

  /**
   * Get current game state for snapshot purposes
   * @returns {Object} Game state snapshot
   */
  /**
   * Get current game state for snapshot purposes with proper serialization
   * @returns {Object} Game state snapshot with castling rights persistence
   */
  getGameStateForSnapshot() {
    return {
      board: this.board,
      pieceCount: this.pieceLocations.white.length + this.pieceLocations.black.length,
      currentTurn: this.currentTurn,
      gameStatus: this.gameStatus,
      winner: this.winner,
      inCheck: this.inCheck,
      checkDetails: this.checkDetails,
      castlingRights: this.serializeCastlingRights(),
      enPassantTarget: this.enPassantTarget,
      repetitionEnPassantTarget: this._enPassantTargetForRepetition(),
      halfMoveClock: this.halfMoveClock,
      fullMoveNumber: this.fullMoveNumber,
      moveHistory: this.moveHistory
    };
  }

  /**
   * The en passant square as it counts for position identity (threefold
   * repetition): the target only when the side to move can legally capture
   * en passant, otherwise null. A double push with no pawn able to reply
   * en passant does not create a different position.
   * @returns {{row:number,col:number}|null}
   * @private
   */
  _enPassantTargetForRepetition() {
    const ep = this.enPassantTarget;
    if (!ep) return null;
    const color = this.currentTurn;
    // Capturing pawns stand beside the double-pushed pawn
    const pawnRow = color === 'white' ? ep.row + 1 : ep.row - 1;
    if (pawnRow < 0 || pawnRow > 7) return null;
    for (const col of [ep.col - 1, ep.col + 1]) {
      if (col < 0 || col > 7) continue;
      const piece = this.board[pawnRow][col];
      if (piece && piece.type === 'pawn' && piece.color === color &&
          this._isGeneratedMoveLegal({ row: pawnRow, col }, { row: ep.row, col: ep.col }, piece, null)) {
        return ep;
      }
    }
    return null;
  }

  /**
   * Serialize castling rights with proper structure for persistence
   * @returns {Object} Serialized castling rights
   */
  serializeCastlingRights() {
    return {
      white: {
        kingside: Boolean(this.castlingRights.white.kingside),
        queenside: Boolean(this.castlingRights.white.queenside)
      },
      black: {
        kingside: Boolean(this.castlingRights.black.kingside),
        queenside: Boolean(this.castlingRights.black.queenside)
      }
    };
  }

  /**
   * Enhanced game state update after a move with comprehensive tracking
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece that moved
   */
  updateGameState(from, to, piece, silent = false, capturedPiece = null) {
    // Validate turn sequence before updating - piece.color should match current turn
    if (this.currentTurn !== piece.color) {
      throw new Error(`Turn sequence validation failed: expected ${piece.color}, but it's ${this.currentTurn}'s turn`);
    }

    // Update en passant target
    if (piece.type === 'pawn' && Math.abs(to.row - from.row) === 2) {
      // Check if pawn moved two squares from starting position
      const startingRow = piece.color === 'white' ? 6 : 1;
      if (from.row === startingRow) {
        // Pawn moved two squares from starting position, set en passant target
        this.enPassantTarget = {
          row: from.row + (to.row - from.row) / 2,
          col: from.col
        };
      } else {
        // Pawn moved two squares but not from starting position, clear target
        this.enPassantTarget = null;
      }
    } else {
      // Clear en passant target after any other move
      this.enPassantTarget = null;
    }

    // Castling rights are now updated before move execution in makeMove

    // Update half-move clock (for 50-move rule)
    // capturedPiece is the piece that was on the target square BEFORE the move
    if (piece.type === 'pawn' || capturedPiece) {
      this.halfMoveClock = 0; // Reset on pawn move or capture
    } else {
      this.halfMoveClock++;
    }

    // Switch turns (turn ownership was validated at the top of this method)
    this.currentTurn = this.currentTurn === 'white' ? 'black' : 'white';

    // Update full move number (increments after black's move)
    if (this.currentTurn === 'white') {
      this.fullMoveNumber++;
    }

    // Update state version for consistency tracking
    this.stateManager.stateVersion++;
    this.stateVersion = this.stateManager.stateVersion;

    // Validate state consistency after update (skip in silent mode for AI operations)
    if (!silent && this.debugMode) {
      const consistencyCheck = this.stateManager.validateGameStateConsistency(this.getGameStateForSnapshot());
      if (!consistencyCheck.success) {
        // Log warnings but don't throw errors for warnings
        if (consistencyCheck.errors.length > 0) {
          console.warn('Game state consistency errors after move:', consistencyCheck.errors);
        }
        if (consistencyCheck.warnings.length > 0) {
          console.warn('Game state consistency warnings after move:', consistencyCheck.warnings);
        }
      }
    }
  }

  /**
   * Enhanced game end detection with comprehensive check status tracking
   * Updates game status and winner based on check, checkmate, and stalemate conditions
   */
  checkGameEnd() {
    const currentColor = this.currentTurn;

    // Check if current player is in check
    const inCheck = this.isInCheck(currentColor);

    // Update check status in game state
    this.inCheck = inCheck;

    let newStatus;
    let winner = null;

    if (inCheck) {
      // Player is in check - check for checkmate (without calling isInCheck again)
      if (this.isCheckmateGivenCheckStatus(currentColor, inCheck)) {
        newStatus = 'checkmate';
        winner = currentColor === 'white' ? 'black' : 'white';
      } else if (this.halfMoveClock >= 100) {
        // 50-move rule applies even when the position is check (but not mate)
        newStatus = 'draw';
        winner = null;
      } else if (this.stateManager.checkThreefoldRepetition()) {
        newStatus = 'draw';
        winner = null;
      } else if (this.hasInsufficientMaterial()) {
        // A dead position ends the game even when it arises with a check
        // (e.g. Bxd5+ leaving king and bishop against king)
        newStatus = 'draw';
        winner = null;
      } else {
        // If not checkmate, game continues in check status
        newStatus = 'check';
      }
    } else {
      // Player is not in check - check for stalemate (without calling isInCheck again)
      if (this.isStalemateGivenCheckStatus(currentColor, inCheck)) {
        newStatus = 'stalemate';
        winner = null;
      } else if (this.halfMoveClock >= 100) {
        // 50-move rule: 100 half-moves without pawn move or capture
        newStatus = 'draw';
        winner = null;
      } else if (this.stateManager.checkThreefoldRepetition()) {
        // Threefold repetition
        newStatus = 'draw';
        winner = null;
      } else if (this.hasInsufficientMaterial()) {
        // Neither side can possibly deliver checkmate
        newStatus = 'draw';
        winner = null;
      } else {
        // Game continues normally
        newStatus = 'active';
      }
    }

    // Use state manager to update status with validation
    const statusUpdate = this.stateManager.updateGameStatus(this.gameStatus, newStatus, winner);
    if (statusUpdate.success) {
      this.gameStatus = newStatus;
      this.winner = winner;
    } else {
      console.warn('Failed to update game status:', statusUpdate.message);
    }
  }

  /**
   * Detect dead positions where neither side can possibly checkmate:
   * K vs K, K+B vs K, K+N vs K, and K+B vs K+B with all bishops on the
   * same square color.
   * @returns {boolean} True if material is insufficient for mate
   */
  hasInsufficientMaterial() {
    const minorSquareColors = [];

    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.board[row][col];
        if (!piece || piece.type === 'king') {
          continue;
        }
        if (piece.type === 'pawn' || piece.type === 'rook' || piece.type === 'queen') {
          return false; // Mating material present
        }
        // Knight or bishop
        minorSquareColors.push({
          type: piece.type,
          squareColor: (row + col) % 2
        });
        if (minorSquareColors.length > 2) {
          return false;
        }
      }
    }

    if (minorSquareColors.length <= 1) {
      return true; // K vs K, or a single minor piece vs bare king
    }

    // Exactly two minor pieces: only bishops on the same square color is a
    // dead position (two knights or bishop+knight can still mate with help).
    return minorSquareColors.every(p => p.type === 'bishop') &&
      minorSquareColors[0].squareColor === minorSquareColors[1].squareColor;
  }

  /**
   * Enhanced checkmate detection with comprehensive legal move generation
   * Identifies when a king is in check with no legal escape moves
   * @param {string} color - Color to check for checkmate
   * @returns {boolean} True if checkmate
   */
  isCheckmate(color) {
    const inCheck = this.isInCheck(color);
    return this.isCheckmateGivenCheckStatus(color, inCheck);
  }

  /**
   * Enhanced stalemate detection
   * Identifies when a player has no legal moves but is not in check
   * @param {string} color - Color to check for stalemate
   * @returns {boolean} True if stalemate
   */
  isStalemate(color) {
    const inCheck = this.isInCheck(color);
    return this.isStalemateGivenCheckStatus(color, inCheck);
  }

  /**
   * Check for checkmate without calling isInCheck again (to preserve check details)
   * @param {string} color - Color to check for checkmate
   * @param {boolean} inCheck - Whether the color is currently in check
   * @returns {boolean} True if checkmate
   */
  isCheckmateGivenCheckStatus(color, inCheck) {
    return inCheck && !this.hasValidMoves(color, inCheck);
  }

  /**
   * Check for stalemate without calling isInCheck again (to preserve check details)
   * @param {string} color - Color to check for stalemate
   * @param {boolean} inCheck - Whether the color is currently in check
   * @returns {boolean} True if stalemate
   */
  isStalemateGivenCheckStatus(color, inCheck) {
    return !inCheck && !this.hasValidMoves(color, inCheck);
  }

  /**
   * Comprehensive stalemate detection with detailed analysis
   * Provides detailed information about why a position is or isn't stalemate
   * @param {string} color - Color to check for stalemate
   * @returns {Object} Detailed stalemate analysis
   */
  analyzeStalematePosition(color) {
    const inCheck = this.isInCheck(color);
    const legalMoves = this.getAllLegalMoves(color, inCheck);

    return {
      isStalemate: !inCheck && legalMoves.length === 0,
      inCheck: inCheck,
      legalMovesCount: legalMoves.length,
      legalMoves: legalMoves,
      analysis: {
        kingPosition: this.findKing(color),
        kingMoves: this.getKingLegalMoves(color),
        pieceMoves: this.getPieceLegalMoves(color),
        blockedByCheck: inCheck,
        hasEscapeMoves: legalMoves.length > 0
      }
    };
  }

  /**
   * Get all legal moves for a color
   * @param {string} color - Color to get moves for
   * @returns {Array} Array of legal move objects
   */
  getAllLegalMoves(color, inCheck = null, options = {}) {
    const capturesOnly = !!options.capturesOnly;
    // With capturesOnly, also keep quiet promotions (a search "tactical" set)
    const includePromotions = !!options.includePromotions;
    // Notation strings are for display; search callers can skip building them
    const withNotation = options.notation !== false;
    const locations = this.pieceLocations[color];

    // Fallback if cache is missing (should not happen in normal operation)
    if (!locations) {
      return this._getAllLegalMovesFallback(color, inCheck, options);
    }

    const legalMoves = [];
    // Check status is only fetched when a castling attempt needs it
    const state = { inCheck };
    for (const from of locations) {
      const piece = this.board[from.row][from.col];

      // Safety check: verify piece exists and matches color (in case of cache desync)
      if (!piece || piece.color !== color) {
        continue;
      }
      this._addLegalMovesFrom(from, piece, state, legalMoves, capturesOnly, withNotation, includePromotions);
    }

    return legalMoves;
  }

  /**
   * Append the legal moves of the piece on `from` to `out`.
   * @param {{row:number,col:number}} from - Square of the piece
   * @param {Object} piece - The piece
   * @param {{inCheck: (boolean|null)}} state - Shared lazily-computed check status
   * @param {Array} out - Destination list
   * @param {boolean} capturesOnly - Only captures (including en passant)
   * @param {boolean} withNotation - Build each move's notation string
   * @param {boolean} [includePromotions] - With capturesOnly, keep quiet promotions too
   * @private
   */
  _addLegalMovesFrom(from, piece, state, out, capturesOnly, withNotation, includePromotions = false) {
    for (const to of this.generatePossibleMoves(from, piece)) {
      const target = this.board[to.row][to.col];
      if (capturesOnly && !target && !this._isEnPassantCaptureMove(from, to, piece) &&
          !(includePromotions && piece.type === 'pawn' && (to.row === 0 || to.row === 7))) {
        continue;
      }
      if (piece.type === 'king' && Math.abs(to.col - from.col) > 1 && state.inCheck === null) {
        state.inCheck = this.isInCheck(piece.color);
      }
      if (this._isGeneratedMoveLegal(from, to, piece, state.inCheck)) {
        out.push({
          from: from,
          to: to,
          piece: piece.type,
          color: piece.color,
          isCapture: target !== null,
          notation: withNotation ? this.getMoveNotation(from, to, piece) : null
        });
      }
    }
  }

  /**
   * Whether a pawn move onto the en passant target square captures en passant.
   * @private
   */
  _isEnPassantCaptureMove(from, to, piece) {
    const ep = this.enPassantTarget;
    return piece.type === 'pawn' && from.col !== to.col && !!ep &&
      ep.row === to.row && ep.col === to.col;
  }

  /**
   * Optimized validation for moves generated by generatePossibleMoves
   * Skips geometric/occupancy checks that are guaranteed by the generator
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - The piece being moved
   * @returns {boolean} True if the move is legal
   */
  _isGeneratedMoveLegal(from, to, piece, inCheck = null) {
    // 1. Castling specific check
    // generateKingMoves adds castling targets based on position only
    if (piece.type === 'king' && Math.abs(to.col - from.col) > 1) {
      return this.canCastle(from, to, piece.color, inCheck);
    }

    // 2. Check if move puts/leaves king in check
    // We pass 'queen' as default promotion to ensure we don't fail on missing promotion arg
    // for pawn moves to last rank.
    return !this.wouldBeInCheck(from, to, piece.color, piece, 'queen');
  }

  _getAllLegalMovesFallback(color, inCheck = null, options = {}) {
    const capturesOnly = !!options.capturesOnly;
    const includePromotions = !!options.includePromotions;
    const withNotation = options.notation !== false;
    const legalMoves = [];
    const state = { inCheck };

    // Full board scan fallback if cache is missing or corrupted
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.board[row][col];

        // Skip if no piece or wrong color
        if (!piece || piece.color !== color) {
          continue;
        }
        this._addLegalMovesFrom({ row, col }, piece, state, legalMoves, capturesOnly, withNotation, includePromotions);
      }
    }
    return legalMoves;
  }

  /**
   * Get legal moves specifically for the king
   * @param {string} color - Color of the king
   * @returns {Array} Array of legal king moves
   */
  getKingLegalMoves(color) {
    const kingPos = this.findKing(color);
    if (!kingPos) return [];

    const legalMoves = [];
    const directions = [
      [-1, -1], [-1, 0], [-1, 1],
      [0, -1], [0, 1],
      [1, -1], [1, 0], [1, 1]
    ];

    for (const [rowDir, colDir] of directions) {
      const to = {
        row: kingPos.row + rowDir,
        col: kingPos.col + colDir
      };

      if (this.isValidSquare(to)) {
        const move = { from: kingPos, to };
        const validation = this.validateMove(move);

        if (validation.isValid) {
          legalMoves.push({
            from: kingPos,
            to: to,
            piece: 'king',
            color: color,
            isCapture: this.board[to.row][to.col] !== null
          });
        }
      }
    }

    // Check castling moves
    if (!this.isInCheck(color)) {
      // Kingside castling
      const kingsideTo = { row: kingPos.row, col: kingPos.col + 2 };
      const kingsideMove = { from: kingPos, to: kingsideTo };
      if (this.validateMove(kingsideMove).isValid) {
        legalMoves.push({
          from: kingPos,
          to: kingsideTo,
          piece: 'king',
          color: color,
          isCastling: true,
          castlingSide: 'kingside'
        });
      }

      // Queenside castling
      const queensideTo = { row: kingPos.row, col: kingPos.col - 2 };
      const queensideMove = { from: kingPos, to: queensideTo };
      if (this.validateMove(queensideMove).isValid) {
        legalMoves.push({
          from: kingPos,
          to: queensideTo,
          piece: 'king',
          color: color,
          isCastling: true,
          castlingSide: 'queenside'
        });
      }
    }

    return legalMoves;
  }

  /**
   * Get legal moves for all non-king pieces
   * @param {string} color - Color to get moves for
   * @returns {Array} Array of legal moves for non-king pieces
   */
  getPieceLegalMoves(color) {
    const legalMoves = [];
    const locations = this.pieceLocations[color] || [];

    for (const from of locations) {
      const piece = this.board[from.row][from.col];

      // Skip empty squares, opponent pieces, and kings
      // Safety check for empty/wrong color, plus logic requirement to skip kings
      if (!piece || piece.color !== color || piece.type === 'king') {
        continue;
      }

      // Efficiently generate potential moves instead of checking all board squares
      const potentialMoves = this.generatePossibleMoves(from, piece);

      for (const to of potentialMoves) {
        // Optimized validation for generated moves
        if (this._isGeneratedMoveLegal(from, to, piece)) {
          legalMoves.push({
            from: from,
            to: to,
            piece: piece.type,
            color: piece.color,
            isCapture: this.board[to.row][to.col] !== null
          });
        }
      }
    }

    return legalMoves;
  }

  /**
   * Check if a position is a classic stalemate pattern
   * @param {string} color - Color to check
   * @returns {Object} Information about stalemate pattern
   */
  identifyStalematePattern(color) {
    const analysis = this.analyzeStalematePosition(color);

    if (!analysis.isStalemate) {
      return { isClassicPattern: false, pattern: null };
    }

    const kingPos = analysis.analysis.kingPosition;

    // Check for corner stalemate patterns
    if (this.isKingInCorner(kingPos)) {
      return {
        isClassicPattern: true,
        pattern: 'corner_stalemate',
        description: 'King trapped in corner with no escape squares'
      };
    }

    // Check for edge stalemate patterns
    if (this.isKingOnEdge(kingPos)) {
      return {
        isClassicPattern: true,
        pattern: 'edge_stalemate',
        description: 'King trapped on edge with no escape squares'
      };
    }

    // Check for pawn stalemate patterns
    if (this.isPawnStalematePattern(color)) {
      return {
        isClassicPattern: true,
        pattern: 'pawn_stalemate',
        description: 'King blocked by pawns with no legal moves'
      };
    }

    return {
      isClassicPattern: false,
      pattern: 'complex_stalemate',
      description: 'Complex stalemate position with multiple pieces involved'
    };
  }

  /**
   * Check if king is in a corner
   * @param {Object} kingPos - King position
   * @returns {boolean} True if king is in corner
   */
  isKingInCorner(kingPos) {
    if (!kingPos) return false;

    const corners = [
      { row: 0, col: 0 }, // a8
      { row: 0, col: 7 }, // h8
      { row: 7, col: 0 }, // a1
      { row: 7, col: 7 }  // h1
    ];

    return corners.some(corner =>
      corner.row === kingPos.row && corner.col === kingPos.col
    );
  }

  /**
   * Check if king is on an edge
   * @param {Object} kingPos - King position
   * @returns {boolean} True if king is on edge
   */
  isKingOnEdge(kingPos) {
    if (!kingPos) return false;

    return kingPos.row === 0 || kingPos.row === 7 ||
      kingPos.col === 0 || kingPos.col === 7;
  }

  /**
   * Check if position is a pawn stalemate pattern
   * @param {string} color - Color to check
   * @returns {boolean} True if it's a pawn stalemate pattern
   */
  isPawnStalematePattern(color) {
    const kingPos = this.findKing(color);
    if (!kingPos) return false;

    // Count pawns around the king
    let blockingPawns = 0;
    const directions = [
      [-1, -1], [-1, 0], [-1, 1],
      [0, -1], [0, 1],
      [1, -1], [1, 0], [1, 1]
    ];

    for (const [rowDir, colDir] of directions) {
      const checkPos = {
        row: kingPos.row + rowDir,
        col: kingPos.col + colDir
      };

      if (this.isValidSquare(checkPos)) {
        const piece = this.board[checkPos.row][checkPos.col];
        if (piece && piece.type === 'pawn') {
          blockingPawns++;
        }
      }
    }

    return blockingPawns >= 2; // At least 2 pawns involved in blocking
  }



  /**
   * Enhanced draw declaration logic for stalemate
   * Updates game state and provides detailed information
   * @param {string} color - Color that is stalemated
   * @returns {Object} Draw declaration result
   */
  declareStalemateDraw(color) {
    const analysis = this.analyzeStalematePosition(color);

    if (!analysis.isStalemate) {
      return {
        success: false,
        message: 'Position is not stalemate',
        reason: analysis.inCheck ? 'Player is in check' : 'Player has legal moves'
      };
    }

    // Update game state
    this.gameStatus = 'stalemate';
    this.winner = null;

    const pattern = this.identifyStalematePattern(color);

    return {
      success: true,
      message: 'Game drawn by stalemate',
      gameStatus: 'stalemate',
      winner: null,
      analysis: analysis,
      pattern: pattern,
      finalPosition: this.getBoardState()
    };
  }

  /**
   * Get current board state for analysis
   * @returns {Object} Current board state
   */
  getBoardState() {
    const boardCopy = new Array(8);
    for (let i = 0; i < 8; i++) {
      const row = this.board[i];
      const newRow = new Array(8);
      for (let j = 0; j < 8; j++) {
        const piece = row[j];
        if (piece) {
          newRow[j] = { type: piece.type, color: piece.color };
        } else {
          newRow[j] = null;
        }
      }
      boardCopy[i] = newRow;
    }

    return {
      board: boardCopy,
      currentTurn: this.currentTurn,
      gameStatus: this.gameStatus,
      winner: this.winner,
      moveHistory: this.moveHistory.slice(),
      castlingRights: this.serializeCastlingRights(),
      enPassantTarget: this.enPassantTarget ? { row: this.enPassantTarget.row, col: this.enPassantTarget.col } : null
    };
  }

  /**
   * Enhanced legal move generation for checkmate validation
   * Comprehensively checks all possible moves for a color
   * @param {string} color - Color to check for valid moves
   * @returns {boolean} True if the color has any valid moves
   */
  hasValidMoves(color, inCheck = null) {
    // Always rebuild cache to handle tests/external code that modifies board directly
    this._rebuildPieceLocations();

    const locations = this.pieceLocations[color];

    // Fallback if cache is missing (should not happen in normal operation)
    if (!locations) {
      return this._hasValidMovesLegacy(color, inCheck);
    }

    let currentlyInCheck = inCheck;

    for (const from of locations) {
      const piece = this.board[from.row][from.col];

      // Safety check: verify piece exists and matches color (in case of cache desync)
      if (!piece || piece.color !== color) {
        continue;
      }

      // Efficiently generate potential moves
      const potentialMoves = this.generatePossibleMoves(from, piece);

      for (const to of potentialMoves) {
        // Optimized validation for generated moves
        if (piece.type === 'king' && Math.abs(to.col - from.col) > 1 && currentlyInCheck === null) {
          currentlyInCheck = this.isInCheck(color);
        }
        if (this._isGeneratedMoveLegal(from, to, piece, currentlyInCheck)) {
          return true; // Found at least one valid move
        }
      }
    }

    return false; // No valid moves found
  }

  // Legacy implementation for fallback or verification
  _hasValidMovesLegacy(color, inCheck = null) {
    let currentlyInCheck = inCheck;

    // Iterate through all squares to find pieces of the given color
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.board[row][col];

        // Skip empty squares and opponent pieces
        if (!piece || piece.color !== color) {
          continue;
        }

        const from = { row, col };
        // Efficiently generate potential moves instead of checking all board squares
        const potentialMoves = this.generatePossibleMoves(from, piece);

        for (const to of potentialMoves) {
          // Optimized validation for generated moves
          if (piece.type === 'king' && Math.abs(to.col - from.col) > 1 && currentlyInCheck === null) {
            currentlyInCheck = this.isInCheck(color);
          }
          if (this._isGeneratedMoveLegal(from, to, piece, currentlyInCheck)) {
            return true; // Found at least one valid move
          }
        }
      }
    }

    return false; // No valid moves found
  }

  /**
   * Enhanced check detection that identifies when any king is under attack
   * @param {string} color - Color of the king to check
   * @returns {boolean} True if the king is in check
   */
  isInCheck(color) {
    const kingPos = this.findKing(color);
    if (!kingPos) {
      return false; // No king found (shouldn't happen in normal game)
    }

    // Optimization: Quick boolean check first without allocations
    if (!this.isSquareUnderAttack(kingPos.row, kingPos.col, color)) {
      this.checkDetails = null;
      return false;
    }

    // Only perform detailed analysis if we are actually in check
    const attackDetails = this.getAttackDetails(kingPos.row, kingPos.col, color);

    // Store detailed check information for debugging and UI
    if (attackDetails.isUnderAttack) {
      this.checkDetails = {
        kingPosition: kingPos,
        attackingPieces: attackDetails.attackingPieces,
        attackingSquares: attackDetails.attackingSquares,
        isDoubleCheck: attackDetails.attackingPieces.length > 1,
        checkType: this.categorizeCheck(attackDetails.attackingPieces)
      };
    } else {
      this.checkDetails = null;
    }

    return attackDetails.isUnderAttack;
  }

  findKing(color) {
    // Optimized lookup using cache
    if (this.kingLocations && this.kingLocations[color]) {
      const loc = this.kingLocations[color];
      // Verify cache validity (in case board was modified externally/manually)
      if (this.isValidSquare(loc)) {
        const piece = this.board[loc.row][loc.col];
        if (piece && piece.type === 'king' && piece.color === color) {
          return loc;
        }
      }
    }

    // Fallback for safety (e.g. if cache not initialized or stale)
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.board[row][col];
        if (piece && piece.type === 'king' && piece.color === color) {
          // Auto-heal cache
          if (!this.kingLocations) {
            this.kingLocations = { white: null, black: null };
          }
          this.kingLocations[color] = { row, col };
          return { row, col };
        }
      }
    }
    return null;
  }

  /**
   * Get detailed attack information for a square using optimized reverse ray casting
   * Instead of iterating the whole board (O(64)), looks outward from the target square
   * @param {number} row - Row of the square to check
   * @param {number} col - Column of the square to check
   * @param {string} defendingColor - Color of the defending side
   * @returns {Object} Detailed attack information
   */
  getAttackDetails(row, col, defendingColor) {
    const attackingPieces = [];
    const attackingSquares = [];
    const attackingColor = defendingColor === 'white' ? 'black' : 'white';

    // 1. Check Knight attacks
    // Use pre-defined constant to avoid allocation
    for (const [rowOffset, colOffset] of KNIGHT_MOVES) {
      const r = row + rowOffset;
      const c = col + colOffset;
      // Optimization: Inline bounds check to avoid object creation
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const piece = this.board[r][c];
        if (piece && piece.color === attackingColor && piece.type === 'knight') {
          attackingPieces.push({
            piece: piece,
            position: { row: r, col: c },
            attackType: 'knight_attack'
          });
          attackingSquares.push({ row: r, col: c });
        }
      }
    }

    // 2. Check Pawn attacks
    // White pieces are attacked by black pawns from "above" (row-1)
    // Black pieces are attacked by white pawns from "below" (row+1)
    const pawnAttackRow = defendingColor === 'white' ? row - 1 : row + 1;
    if (pawnAttackRow >= 0 && pawnAttackRow < 8) {
      // Check left capture
      const leftCol = col - 1;
      if (leftCol >= 0) {
        const piece = this.board[pawnAttackRow][leftCol];
        if (piece && piece.color === attackingColor && piece.type === 'pawn') {
           attackingPieces.push({
            piece: piece,
            position: { row: pawnAttackRow, col: leftCol },
            attackType: 'diagonal_attack'
          });
          attackingSquares.push({ row: pawnAttackRow, col: leftCol });
        }
      }

      // Check right capture
      const rightCol = col + 1;
      if (rightCol < 8) {
        const piece = this.board[pawnAttackRow][rightCol];
        if (piece && piece.color === attackingColor && piece.type === 'pawn') {
           attackingPieces.push({
            piece: piece,
            position: { row: pawnAttackRow, col: rightCol },
            attackType: 'diagonal_attack'
          });
          attackingSquares.push({ row: pawnAttackRow, col: rightCol });
        }
      }
    }

    // 3. Check Sliding Pieces (Orthogonal: Rook, Queen)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of ORTHOGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;

        // Optimization: Inline bounds check
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const piece = this.board[r][c];
        if (piece) {
          if (piece.color === attackingColor && (piece.type === 'rook' || piece.type === 'queen')) {
             attackingPieces.push({
              piece: piece,
              position: { row: r, col: c },
              attackType: dr === 0 ? 'horizontal_attack' : 'vertical_attack'
            });
            attackingSquares.push({ row: r, col: c });
          }
          break; // Blocked by any piece
        }
      }
    }

    // 4. Check Sliding Pieces (Diagonal: Bishop, Queen)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of DIAGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;

        // Optimization: Inline bounds check
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const piece = this.board[r][c];
        if (piece) {
          if (piece.color === attackingColor && (piece.type === 'bishop' || piece.type === 'queen')) {
             attackingPieces.push({
              piece: piece,
              position: { row: r, col: c },
              attackType: 'diagonal_attack'
            });
            attackingSquares.push({ row: r, col: c });
          }
          break; // Blocked by any piece
        }
      }
    }

    // 5. Check adjacent King (illegal but possible in analysis)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of KING_MOVES) {
        const r = row + dr;
        const c = col + dc;

        // Optimization: Inline bounds check
        if (r >= 0 && r < 8 && c >= 0 && c < 8) {
            const piece = this.board[r][c];
            if (piece && piece.color === attackingColor && piece.type === 'king') {
                 attackingPieces.push({
                    piece: piece,
                    position: { row: r, col: c },
                    attackType: 'adjacent_attack'
                  });
                  attackingSquares.push({ row: r, col: c });
            }
        }
    }

    return {
      isUnderAttack: attackingPieces.length > 0,
      attackingPieces: attackingPieces,
      attackingSquares: attackingSquares,
      attackCount: attackingPieces.length
    };
  }

  /**
   * Categorize the type of check based on attacking pieces
   * @param {Array} attackingPieces - Array of attacking piece details
   * @returns {string} Type of check
   */
  categorizeCheck(attackingPieces) {
    if (attackingPieces.length === 0) {
      return 'none';
    } else if (attackingPieces.length === 1) {
      const piece = attackingPieces[0].piece;
      return `${piece.type}_check`;
    } else {
      return 'double_check';
    }
  }

  /**
   * Get the type of attack a piece is making
   * @param {Object} piece - The attacking piece
   * @param {Object} from - Source square
   * @param {Object} to - Target square
   * @returns {string} Type of attack
   */
  getAttackType(piece, from, to) {
    switch (piece.type) {
      case 'pawn':
        return 'diagonal_attack';
      case 'rook':
        return from.row === to.row ? 'horizontal_attack' : 'vertical_attack';
      case 'bishop':
        return 'diagonal_attack';
      case 'queen':
        if (from.row === to.row || from.col === to.col) {
          return from.row === to.row ? 'horizontal_attack' : 'vertical_attack';
        } else {
          return 'diagonal_attack';
        }
      case 'knight':
        return 'knight_attack';
      case 'king':
        return 'adjacent_attack';
      default:
        return 'unknown_attack';
    }
  }

  /**
   * Enhanced square attack detection for king safety validation
   * Determines if a square is under attack by the opposing color
   * Optimized to use reverse ray-casting (O(1)) instead of board iteration (O(64))
   * @param {number} row - Row of the square to check
   * @param {number} col - Column of the square to check
   * @param {string} defendingColor - Color of the defending side
   * @returns {boolean} True if the square is under attack
   */
  isSquareUnderAttack(row, col, defendingColor) {
    // Optimization: Validate input parameters with inline bounds check
    // Replace this.isValidSquare({ row, col }) with inline check to avoid object allocation
    if (typeof row !== 'number' || typeof col !== 'number' ||
        row < 0 || row > 7 || col < 0 || col > 7 || !defendingColor) {
      return false;
    }

    const attackingColor = defendingColor === 'white' ? 'black' : 'white';

    // 1. Check Knight attacks
    // Use pre-defined constant to avoid allocation
    for (const [rowOffset, colOffset] of KNIGHT_MOVES) {
      const r = row + rowOffset;
      const c = col + colOffset;
      // Manually check bounds for speed optimization
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const piece = this.board[r][c];
        if (piece && piece.color === attackingColor && piece.type === 'knight') {
          return true;
        }
      }
    }

    // 2. Check Pawn attacks
    // White pieces are attacked by black pawns from "above" (row-1)
    // Black pieces are attacked by white pawns from "below" (row+1)
    const pawnAttackRow = defendingColor === 'white' ? row - 1 : row + 1;
    if (pawnAttackRow >= 0 && pawnAttackRow < 8) {
      // Check both diagonals
      // Optimization: Manual inline check for left diagonal
      if (col > 0) {
        const piece = this.board[pawnAttackRow][col - 1];
        if (piece && piece.color === attackingColor && piece.type === 'pawn') {
          return true;
        }
      }
      // Optimization: Manual inline check for right diagonal
      if (col < 7) {
        const piece = this.board[pawnAttackRow][col + 1];
        if (piece && piece.color === attackingColor && piece.type === 'pawn') {
          return true;
        }
      }
    }

    // 3. Check Sliding Pieces (Orthogonal: Rook, Queen)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of ORTHOGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;

        // Bounds check
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const piece = this.board[r][c];
        if (piece) {
          if (piece.color === attackingColor && (piece.type === 'rook' || piece.type === 'queen')) {
            return true;
          }
          break; // Blocked by any piece (friend or foe)
        }
      }
    }

    // 4. Check Sliding Pieces (Diagonal: Bishop, Queen)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of DIAGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;

        // Bounds check
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const piece = this.board[r][c];
        if (piece) {
          if (piece.color === attackingColor && (piece.type === 'bishop' || piece.type === 'queen')) {
            return true;
          }
          break; // Blocked by any piece
        }
      }
    }

    // 5. Check King attacks (adjacent)
    // This is needed for king safety checks (kings cannot stand next to each other)
    // Use pre-defined constant to avoid allocation
    for (const [dr, dc] of KING_MOVES) {
      const r = row + dr;
      const c = col + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const piece = this.board[r][c];
        if (piece && piece.color === attackingColor && piece.type === 'king') {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Check if a piece can attack a specific square (used for king safety)
   * This is similar to isValidMove but without check constraints to avoid recursion
   * @param {Object} from - Source square
   * @param {Object} to - Target square
   * @param {Object} piece - The attacking piece
   * @returns {boolean} True if the piece can attack the square
   */
  canPieceAttackSquare(from, to, piece) {
    // Basic coordinate validation
    if (!this.isValidSquare(from) || !this.isValidSquare(to)) {
      return false;
    }

    // Cannot attack own square
    if (from.row === to.row && from.col === to.col) {
      return false;
    }

    // Check piece-specific movement patterns
    let canAttack;

    switch (piece.type) {
      case 'pawn':
        canAttack = this.canPawnAttackSquare(from, to, piece);
        break;
      case 'rook':
        canAttack = this.isValidRookMove(from, to) && this.isPathClear(from, to);
        break;
      case 'knight':
        canAttack = this.isValidKnightMove(from, to);
        break;
      case 'bishop':
        canAttack = this.isValidBishopMove(from, to) && this.isPathClear(from, to);
        break;
      case 'queen':
        canAttack = this.isValidQueenMove(from, to) && this.isPathClear(from, to);
        break;
      case 'king':
        canAttack = this.canKingAttackSquare(from, to);
        break;
      default:
        canAttack = false;
    }

    return canAttack;
  }

  /**
   * Check if a pawn can attack a specific square
   * @param {Object} from - Source square
   * @param {Object} to - Target square
   * @param {Object} piece - The pawn piece
   * @returns {boolean} True if the pawn can attack the square
   */
  canPawnAttackSquare(from, to, piece) {
    const direction = piece.color === 'white' ? -1 : 1;
    const rowDiff = to.row - from.row;
    const colDiff = Math.abs(to.col - from.col);

    // Pawn attacks diagonally one square forward
    return rowDiff === direction && colDiff === 1;
  }

  /**
   * Check if a king can attack a specific square (for attack detection)
   * @param {Object} from - Source square
   * @param {Object} to - Target square
   * @returns {boolean} True if the king can attack the square
   */
  canKingAttackSquare(from, to) {
    const rowDiff = Math.abs(to.row - from.row);
    const colDiff = Math.abs(to.col - from.col);

    // King attacks one square in any direction
    return rowDiff <= 1 && colDiff <= 1 && !(rowDiff === 0 && colDiff === 0);
  }

  /**
   * Determine if a square is under attack in a hypothetical board state
   * Used by wouldBeInCheck to avoid board cloning or mutation
   * @param {number} row - Row of the square to check
   * @param {number} col - Column of the square to check
   * @param {string} defendingColor - Color of the defending side
   * @param {Object} from - Source square of move
   * @param {Object} to - Destination square of move
   * @param {Object} piece - Piece moving
   * @param {string} promotion - Promotion type (optional)
   * @param {Object} enPassantCaptureSquare - Square of captured pawn (optional)
   * @param {Object} castlingRookMove - Details of rook move if castling (optional)
   * @returns {boolean} True if the square is under attack
   */
  _isSquareUnderAttackVirtual(row, col, defendingColor, from, to, piece, promotion, enPassantCaptureSquare, castlingRookMove) {
    const attackingColor = defendingColor === 'white' ? 'black' : 'white';

    // Helper to get piece at a square in the virtual board
    const getPieceAt = (r, c) => {
      // 1. If square is the destination 'to', it contains the moving piece (or promoted piece)
      if (r === to.row && c === to.col) {
        return promotion ? { type: promotion, color: piece.color } : piece;
      }

      // 2. If square is the source 'from', it is empty (piece moved away)
      if (r === from.row && c === from.col) {
        return null;
      }

      // 3. If square is the en passant capture square, it is empty (captured pawn removed)
      if (enPassantCaptureSquare && r === enPassantCaptureSquare.row && c === enPassantCaptureSquare.col) {
        return null;
      }

      // 4. If castling, handle rook move
      if (castlingRookMove) {
        if (r === castlingRookMove.from.row && c === castlingRookMove.from.col) {
          return null; // Rook moved away
        }
        if (r === castlingRookMove.to.row && c === castlingRookMove.to.col) {
          return castlingRookMove.piece; // Rook moved here
        }
      }

      // 5. Otherwise, return piece from current board
      return this.board[r][c];
    };

    // 1. Check Knight attacks
    for (const [rowOffset, colOffset] of KNIGHT_MOVES) {
      const r = row + rowOffset;
      const c = col + colOffset;
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = getPieceAt(r, c);
        if (p && p.color === attackingColor && p.type === 'knight') {
          return true;
        }
      }
    }

    // 2. Check Pawn attacks
    const pawnAttackRow = defendingColor === 'white' ? row - 1 : row + 1;
    if (pawnAttackRow >= 0 && pawnAttackRow < 8) {
      // Check both diagonals
      if (col > 0) {
        const p = getPieceAt(pawnAttackRow, col - 1);
        if (p && p.color === attackingColor && p.type === 'pawn') {
          return true;
        }
      }
      if (col < 7) {
        const p = getPieceAt(pawnAttackRow, col + 1);
        if (p && p.color === attackingColor && p.type === 'pawn') {
          return true;
        }
      }
    }

    // 3. Check Sliding Pieces (Orthogonal)
    for (const [dr, dc] of ORTHOGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const p = getPieceAt(r, c);
        if (p) {
          if (p.color === attackingColor && (p.type === 'rook' || p.type === 'queen')) {
            return true;
          }
          break; // Blocked
        }
      }
    }

    // 4. Check Sliding Pieces (Diagonal)
    for (const [dr, dc] of DIAGONAL_DIRS) {
      for (let i = 1; i < 8; i++) {
        const r = row + i * dr;
        const c = col + i * dc;
        if (r < 0 || r >= 8 || c < 0 || c >= 8) break;

        const p = getPieceAt(r, c);
        if (p) {
          if (p.color === attackingColor && (p.type === 'bishop' || p.type === 'queen')) {
            return true;
          }
          break; // Blocked
        }
      }
    }

    // 5. Check King attacks (adjacent)
    for (const [dr, dc] of KING_MOVES) {
      const r = row + dr;
      const c = col + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = getPieceAt(r, c);
        if (p && p.color === attackingColor && p.type === 'king') {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Enhanced move legality validation preventing self-check
   * Simulates a move temporarily to test if it would put the player's own king in check
   * Handles special moves like castling and en passant correctly
   * Optimized to use virtual board lookup instead of expensive board cloning/mutation
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {string} color - Color of the player making the move
   * @param {Object} piece - The piece being moved (optional, will be retrieved if not provided)
   * @param {string} promotion - Promotion piece type for pawn promotion (optional)
   * @returns {boolean} True if the move would put own king in check
   */
  wouldBeInCheck(from, to, color, piece = null, promotion = null) {
    // Validate input parameters
    if (!this.isValidSquare(from) || !this.isValidSquare(to) || !color) {
      return true; // Conservative approach - reject invalid inputs
    }

    // Get the piece if not provided
    if (!piece) {
      piece = this.board[from.row][from.col];
      if (!piece) {
        return true; // No piece to move
      }
    }

    // Prepare move details for virtual check
    let enPassantCaptureSquare = null;
    let castlingRookMove = null;

    // Handle en passant capture logic
    if (piece.type === 'pawn' && this.enPassantTarget &&
      to.row === this.enPassantTarget.row && to.col === this.enPassantTarget.col) {
      enPassantCaptureSquare = { row: from.row, col: to.col };
    }

    // Handle castling logic
    if (piece.type === 'king' && Math.abs(to.col - from.col) === 2) {
      const rookFromCol = to.col > from.col ? 7 : 0;
      const rookToCol = to.col > from.col ? 5 : 3;
      const rook = this.board[from.row][rookFromCol];

      if (rook && rook.type === 'rook' && rook.color === color) {
        castlingRookMove = {
          from: { row: from.row, col: rookFromCol },
          to: { row: from.row, col: rookToCol },
          piece: rook
        };
      }
    }

    // Identify King position in virtual board
    let kingPos;
    if (piece.type === 'king') {
      kingPos = to; // King moves to destination
    } else {
      kingPos = this.findKing(color); // King stays put
      // Note: findKing uses cache. Cache is based on current board.
      // Since King didn't move, cache is valid for virtual board too.
    }

    if (!kingPos) return false; // King missing (testing scenario), assume safe

    // Perform virtual check
    return this._isSquareUnderAttackVirtual(kingPos.row, kingPos.col, color,
      from, to, piece, promotion, enPassantCaptureSquare, castlingRookMove
    );
  }

  /**
   * Check if a piece is pinned and cannot move without exposing the king
   * A piece is pinned if it's on the same line (rank, file, or diagonal) between
   * the king and an enemy sliding piece (rook, bishop, or queen)
   * @param {Object} piecePos - Position of the piece to check
   * @param {string} color - Color of the piece
   * @returns {Object} Pin information including whether piece is pinned and pin direction
   */
  isPiecePinned(piecePos, color) {
    if (!this.isValidSquare(piecePos) || !color) {
      return { isPinned: false, pinDirection: null, pinningPiece: null };
    }

    const kingPos = this.findKing(color);
    if (!kingPos) {
      return { isPinned: false, pinDirection: null, pinningPiece: null };
    }

    // Check if piece is on the same line as the king
    const rowDiff = piecePos.row - kingPos.row;
    const colDiff = piecePos.col - kingPos.col;

    // Determine if piece is on a line with the king
    let direction;
    let rowStep;
    let colStep;

    if (rowDiff === 0 && colDiff !== 0) {
      // Same rank (horizontal)
      direction = 'horizontal';
      rowStep = 0;
      colStep = colDiff > 0 ? 1 : -1;
    } else if (colDiff === 0 && rowDiff !== 0) {
      // Same file (vertical)
      direction = 'vertical';
      rowStep = rowDiff > 0 ? 1 : -1;
      colStep = 0;
    } else if (Math.abs(rowDiff) === Math.abs(colDiff) && rowDiff !== 0) {
      // Same diagonal
      direction = 'diagonal';
      rowStep = rowDiff > 0 ? 1 : -1;
      colStep = colDiff > 0 ? 1 : -1;
    } else {
      // Not on any line with the king
      return { isPinned: false, pinDirection: null, pinningPiece: null };
    }

    // Look for a pinning piece beyond the piece in question
    let currentRow = piecePos.row + rowStep;
    let currentCol = piecePos.col + colStep;

    while (this.isValidSquare({ row: currentRow, col: currentCol })) {
      const piece = this.board[currentRow][currentCol];

      if (piece) {
        // Found a piece - check if it's an enemy piece that can pin
        if (piece.color !== color) {
          const canPin = this.canPiecePin(piece, direction);
          if (canPin) {
            // Verify the path between king and piece is clear (except for the potentially pinned piece)
            if (this.isPathClearForPin(kingPos, { row: currentRow, col: currentCol }, piecePos)) {
              return {
                isPinned: true,
                pinDirection: direction,
                pinningPiece: {
                  type: piece.type,
                  color: piece.color,
                  position: { row: currentRow, col: currentCol }
                }
              };
            }
          }
        }
        // Any piece (friendly or enemy) blocks further search
        break;
      }

      currentRow += rowStep;
      currentCol += colStep;
    }

    return { isPinned: false, pinDirection: null, pinningPiece: null };
  }

  /**
   * Check if a piece can create a pin in a given direction
   * @param {Object} piece - The piece to check
   * @param {string} direction - Direction of potential pin ('horizontal', 'vertical', 'diagonal')
   * @returns {boolean} True if piece can pin in that direction
   */
  canPiecePin(piece, direction) {
    switch (piece.type) {
      case 'rook':
        return direction === 'horizontal' || direction === 'vertical';
      case 'bishop':
        return direction === 'diagonal';
      case 'queen':
        return true; // Queen can pin in any direction
      default:
        return false; // Only sliding pieces can create pins
    }
  }

  /**
   * Check if the path between king and pinning piece is clear except for one piece
   * @param {Object} kingPos - Position of the king
   * @param {Object} pinningPos - Position of the pinning piece
   * @param {Object} excludePos - Position to exclude from path check (the potentially pinned piece)
   * @returns {boolean} True if path is clear except for excluded position
   */
  isPathClearForPin(kingPos, pinningPos, excludePos) {
    // If king and pinning piece are the same position, no pin possible
    if (kingPos.row === pinningPos.row && kingPos.col === pinningPos.col) {
      return false;
    }

    const rowStep = pinningPos.row === kingPos.row ? 0 : (pinningPos.row - kingPos.row) / Math.abs(pinningPos.row - kingPos.row);
    const colStep = pinningPos.col === kingPos.col ? 0 : (pinningPos.col - kingPos.col) / Math.abs(pinningPos.col - kingPos.col);

    // Prevent infinite loop
    if (rowStep === 0 && colStep === 0) {
      return false;
    }

    let currentRow = kingPos.row + rowStep;
    let currentCol = kingPos.col + colStep;

    // Add safety counter
    let stepCount = 0;
    const maxSteps = 8;

    while ((currentRow !== pinningPos.row || currentCol !== pinningPos.col) && stepCount < maxSteps) {
      // Skip the excluded position (the potentially pinned piece)
      if (currentRow !== excludePos.row || currentCol !== excludePos.col) {
        if (this.board[currentRow][currentCol]) {
          return false; // Path is blocked by another piece
        }
      }

      currentRow += rowStep;
      currentCol += colStep;
      stepCount++;
    }

    return true;
  }

  /**
   * Validate that a pinned piece move is legal (stays on pin line or captures pinning piece)
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} pinInfo - Pin information from isPiecePinned
   * @returns {boolean} True if the pinned piece move is legal
   */
  isPinnedPieceMoveValid(from, to, pinInfo) {
    if (!pinInfo.isPinned) {
      return true; // Not pinned, any move is valid from pin perspective
    }

    const kingPos = this.findKing(this.board[from.row][from.col].color);
    if (!kingPos) {
      return false;
    }

    // Check if move is capturing the pinning piece
    if (to.row === pinInfo.pinningPiece.position.row && to.col === pinInfo.pinningPiece.position.col) {
      return true; // Capturing the pinning piece is always valid
    }

    // Check if move stays on the pin line
    switch (pinInfo.pinDirection) {
      case 'horizontal':
        // Must stay on same rank and between king and pinning piece
        if (to.row !== kingPos.row) return false;
        const minCol = Math.min(kingPos.col, pinInfo.pinningPiece.position.col);
        const maxCol = Math.max(kingPos.col, pinInfo.pinningPiece.position.col);
        return to.col >= minCol && to.col <= maxCol;

      case 'vertical':
        // Must stay on same file and between king and pinning piece
        if (to.col !== kingPos.col) return false;
        const minRow = Math.min(kingPos.row, pinInfo.pinningPiece.position.row);
        const maxRow = Math.max(kingPos.row, pinInfo.pinningPiece.position.row);
        return to.row >= minRow && to.row <= maxRow;

      case 'diagonal':
        // Must stay on same diagonal and between king and pinning piece
        const kingRowDiff = to.row - kingPos.row;
        const kingColDiff = to.col - kingPos.col;

        // Check if destination is on the same diagonal as king
        if (Math.abs(kingRowDiff) !== Math.abs(kingColDiff)) return false;

        // Check if destination is between king and pinning piece
        const pinRowDiff = pinInfo.pinningPiece.position.row - kingPos.row;
        const pinColDiff = pinInfo.pinningPiece.position.col - kingPos.col;

        // Must be in the same diagonal direction
        const sameRowDirection = (kingRowDiff > 0) === (pinRowDiff > 0) || kingRowDiff === 0;
        const sameColDirection = (kingColDiff > 0) === (pinColDiff > 0) || kingColDiff === 0;

        if (!sameRowDirection || !sameColDirection) return false;

        // Must be within the bounds of the pin line
        const maxRowDist = Math.abs(pinRowDiff);
        const maxColDist = Math.abs(pinColDiff);

        return Math.abs(kingRowDiff) <= maxRowDist && Math.abs(kingColDiff) <= maxColDist;

      default:
        return false;
    }
  }









  /**
   * Get all valid moves for a given color
   * @param {string} color - Color to get moves for ('white' or 'black')
   * @returns {Array} Array of valid move objects
   */
  getAllValidMoves(color) {
    const validMoves = [];

    // Optimization: Use pieceLocations cache if available
    if (this.pieceLocations && this.pieceLocations[color]) {
      const locations = this.pieceLocations[color];

      for (const from of locations) {
        const piece = this.board[from.row][from.col];

        // Safety check: verify piece exists and matches color (in case of cache desync)
        if (!piece || piece.color !== color) {
          continue;
        }

        // Generate all possible moves for this piece
        const possibleMoves = this.generatePossibleMoves(from, piece);

        // Validate each possible move
        for (const to of possibleMoves) {
          const move = { from, to };
          const validation = this.validateMove(move);

          if (validation.isValid) {
            validMoves.push(move);
          }
        }
      }
    } else {
      // Fallback to full board scan if cache is missing
      // Iterate through all squares on the board
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
          const piece = this.board[row][col];

          // Skip if no piece or wrong color
          if (!piece || piece.color !== color) continue;

          const from = { row, col };

          // Generate all possible moves for this piece
          const possibleMoves = this.generatePossibleMoves(from, piece);

          // Validate each possible move
          for (const to of possibleMoves) {
            const move = { from, to };
            const validation = this.validateMove(move);

            if (validation.isValid) {
              validMoves.push(move);
            }
          }
        }
      }
    }

    return validMoves;
  }

  /**
   * Generate all possible moves for a piece (before validation)
   * @param {Object} from - Source square
   * @param {Object} piece - Piece to generate moves for
   * @returns {Array} Array of possible destination squares
   */
  generatePossibleMoves(from, piece) {
    const moves = [];

    switch (piece.type) {
      case 'pawn':
        moves.push(...this.generatePawnMoves(from, piece));
        break;
      case 'rook':
        moves.push(...this.generateRookMoves(from, piece));
        break;
      case 'knight':
        moves.push(...this.generateKnightMoves(from, piece));
        break;
      case 'bishop':
        moves.push(...this.generateBishopMoves(from, piece));
        break;
      case 'queen':
        moves.push(...this.generateQueenMoves(from, piece));
        break;
      case 'king':
        moves.push(...this.generateKingMoves(from, piece));
        break;
    }

    return moves;
  }

  /**
   * Generate possible pawn moves
   * @param {Object} from - Source square
   * @param {Object} piece - Pawn piece
   * @returns {Array} Array of possible moves
   */
  generatePawnMoves(from, piece) {
    const moves = [];
    const direction = piece.color === 'white' ? -1 : 1;
    const startRow = piece.color === 'white' ? 6 : 1;

    // Forward moves
    const oneForward = { row: from.row + direction, col: from.col };
    if (this.isValidSquare(oneForward) && !this.board[oneForward.row][oneForward.col]) {
      moves.push(oneForward);

      // Two squares forward from starting position
      if (from.row === startRow) {
        const twoForward = { row: from.row + 2 * direction, col: from.col };
        if (this.isValidSquare(twoForward) && !this.board[twoForward.row][twoForward.col]) {
          moves.push(twoForward);
        }
      }
    }

    // Diagonal captures
    const captureLeft = { row: from.row + direction, col: from.col - 1 };
    const captureRight = { row: from.row + direction, col: from.col + 1 };

    // Diagonal moves: captures of an enemy piece, or en passant
    for (const capture of [captureLeft, captureRight]) {
      if (!this.isValidSquare(capture)) continue;
      const target = this.board[capture.row][capture.col];
      if (target ? target.color !== piece.color : this._canCaptureEnPassant(from, capture, piece)) {
        moves.push(capture);
      }
    }

    return moves;
  }

  /**
   * Whether the pawn on `from` may capture en passant onto `to`: `to` is
   * the en passant square and the enemy pawn that just double-pushed
   * stands beside it. (Without the second check, pawns of the side not to
   * move "captured" onto the square, e.g. d2-e3 right after 1.e4.)
   * @private
   */
  _canCaptureEnPassant(from, to, piece) {
    const ep = this.enPassantTarget;
    if (!ep || to.row !== ep.row || to.col !== ep.col) return false;
    const victim = this.board[from.row][to.col];
    return !!victim && victim.type === 'pawn' && victim.color !== piece.color;
  }

  /**
   * Generate possible rook moves with ray-casting
   * @param {Object} from - Source square
   * @param {Object} piece - The piece moving
   * @returns {Array} Array of possible moves
   */
  generateRookMoves(from, piece) {
    const moves = [];
    const directions = [[0, 1], [0, -1], [1, 0], [-1, 0]];

    for (const [rowDir, colDir] of directions) {
      for (let i = 1; i < 8; i++) {
        const to = { row: from.row + i * rowDir, col: from.col + i * colDir };
        if (!this.isValidSquare(to)) break;

        const target = this.board[to.row][to.col];
        if (target) {
          if (target.color !== piece.color) {
            moves.push(to); // Capture
          }
          break; // Blocked by piece (friend or foe)
        }

        moves.push(to); // Empty square
      }
    }

    return moves;
  }

  /**
   * Generate possible knight moves
   * @param {Object} from - Source square
   * @param {Object} piece - The piece moving
   * @returns {Array} Array of possible moves
   */
  generateKnightMoves(from, piece) {
    const moves = [];
    for (const [rowOffset, colOffset] of KNIGHT_MOVES) {
      const to = { row: from.row + rowOffset, col: from.col + colOffset };
      if (this.isValidSquare(to)) {
        const target = this.board[to.row][to.col];
        if (!target || target.color !== piece.color) {
          moves.push(to);
        }
      }
    }

    return moves;
  }

  /**
   * Generate possible bishop moves with ray-casting
   * @param {Object} from - Source square
   * @param {Object} piece - The piece moving
   * @returns {Array} Array of possible moves
   */
  generateBishopMoves(from, piece) {
    const moves = [];
    const directions = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

    for (const [rowDir, colDir] of directions) {
      for (let i = 1; i < 8; i++) {
        const to = { row: from.row + i * rowDir, col: from.col + i * colDir };
        if (!this.isValidSquare(to)) break;

        const target = this.board[to.row][to.col];
        if (target) {
          if (target.color !== piece.color) {
            moves.push(to); // Capture
          }
          break; // Blocked by piece
        }

        moves.push(to);
      }
    }

    return moves;
  }

  /**
   * Generate possible queen moves
   * @param {Object} from - Source square
   * @param {Object} piece - The piece moving
   * @returns {Array} Array of possible moves
   */
  generateQueenMoves(from, piece) {
    return [
      ...this.generateRookMoves(from, piece),
      ...this.generateBishopMoves(from, piece)
    ];
  }

  /**
   * Generate possible king moves
   * @param {Object} from - Source square
   * @param {Object} piece - The piece moving
   * @returns {Array} Array of possible moves
   */
  generateKingMoves(from, piece) {
    const moves = [];
    const directions = [
      [-1, -1], [-1, 0], [-1, 1],
      [0, -1], [0, 1],
      [1, -1], [1, 0], [1, 1]
    ];

    for (const [rowDir, colDir] of directions) {
      const to = { row: from.row + rowDir, col: from.col + colDir };
      if (this.isValidSquare(to)) {
        const target = this.board[to.row][to.col];
        if (!target || target.color !== piece.color) {
          moves.push(to);
        }
      }
    }

    // Add castling moves (keyed to the piece's color, not whose turn it is,
    // so off-turn legal-move queries still see castling candidates)
    if (from.row === (piece.color === 'white' ? 7 : 0) && from.col === 4) {
      // Kingside castling
      moves.push({ row: from.row, col: 6 });
      // Queenside castling
      moves.push({ row: from.row, col: 2 });
    }

    return moves;
  }

  /**
   * Validate game state structure
   * @returns {Object} Validation result
   */
  validateGameStateStructure() {
    const errors = [];

    // Check board structure
    if (!Array.isArray(this.board) || this.board.length !== 8) {
      errors.push('Invalid board structure');
    }

    // Check for kings
    let whiteKing = false, blackKing = false;
    if (Array.isArray(this.board)) {
      for (let row = 0; row < 8; row++) {
        if (!Array.isArray(this.board[row]) || this.board[row].length !== 8) {
          errors.push(`Invalid row ${row} structure`);
          continue;
        }

        for (let col = 0; col < 8; col++) {
          const piece = this.board[row][col];
          if (piece) {
            // Validate piece structure
            if (!piece.type || !piece.color) {
              errors.push('Invalid piece: missing type or color');
            } else {
              const validTypes = ['pawn', 'rook', 'knight', 'bishop', 'queen', 'king'];
              const validColors = ['white', 'black'];
              if (!validTypes.includes(piece.type)) {
                errors.push(`Invalid piece type: ${piece.type}`);
              }
              if (!validColors.includes(piece.color)) {
                errors.push(`Invalid piece color: ${piece.color}`);
              }
            }

            // Check for kings
            if (piece.type === 'king') {
              if (piece.color === 'white') whiteKing = true;
              if (piece.color === 'black') blackKing = true;
            }
          }
        }
      }
    }

    if (!whiteKing) errors.push('Missing white king');
    if (!blackKing) errors.push('Missing black king');

    // Determine appropriate error message
    let message = 'Game state is valid';
    if (errors.length > 0) {
      if (errors.some(error => error.includes('Invalid piece'))) {
        message = 'Invalid piece detected';
      } else {
        message = 'Invalid board detected';
      }
    }

    return {
      success: errors.length === 0,
      message: message,
      errors
    };
  }

  /**
   * Parse move notation (basic implementation)
   * @param {string} notation - Move notation
   * @returns {Object} Parsed move result
   */
  parseMoveNotation(notation) {
    return {
      success: false,
      message: 'Invalid move notation'
    };
  }

  /**
   * Recover from corruption
   * @param {Object} validState - Valid state to restore
   * @returns {Object} Recovery result
   */
  recoverFromCorruption(validState) {
    if (validState && validState.board) {
      this.board = validState.board;
      this.currentTurn = validState.currentTurn || 'white';
      this.gameStatus = validState.gameStatus || 'active';

      return {
        success: true,
        message: 'Recovered from corruption'
      };
    }

    return {
      success: false,
      message: 'Cannot recover from corruption'
    };
  }

  /**
   * Validate state integrity
   * @returns {Object} Integrity validation result
   */
  validateStateIntegrity() {
    const errors = [];

    // Check for invalid pieces
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const piece = this.board[row][col];
        if (piece && (!piece.type || !piece.color)) {
          errors.push('Invalid piece detected');
        }
      }
    }

    return {
      success: errors.length === 0,
      message: errors.length === 0 ? 'State integrity is valid' : 'State integrity issues found',
      errors
    };
  }

  /**
   * Validate castling consistency
   * @returns {Object} Validation result
   */
  validateCastlingConsistency() {
    const errors = [];

    // Check if castling rights match board state
    const whiteKing = this.board[7][4];
    const blackKing = this.board[0][4];

    if (!whiteKing || whiteKing.type !== 'king' || whiteKing.color !== 'white') {
      if (this.castlingRights.white.kingside || this.castlingRights.white.queenside) {
        errors.push('Castling rights inconsistent with board state');
      }
    }

    if (!blackKing || blackKing.type !== 'king' || blackKing.color !== 'black') {
      if (this.castlingRights.black.kingside || this.castlingRights.black.queenside) {
        errors.push('Castling rights inconsistent with board state');
      }
    }

    return {
      success: errors.length === 0,
      message: errors.length === 0 ? 'Castling rights are consistent' : 'Castling rights inconsistent with board state',
      errors
    };
  }

  /**
   * Load game from state
   * @param {Object} state - Game state to load
   * @returns {Object} Load result
   */
  loadFromState(state) {
    const errors = [];

    if (!state || typeof state !== 'object') {
      errors.push('Invalid state object');
    } else {
      if (!Array.isArray(state.board)) {
        errors.push('Invalid board in state');
      }
      if (!state.currentTurn) {
        errors.push('Missing current turn in state');
      }
    }

    if (errors.length === 0 && state) {
      try {
        // Copy what we keep, so later moves don't mutate the caller's state
        this.board = state.board.map(row => row.map(piece => (piece ? { ...piece } : null)));
        this.currentTurn = state.currentTurn;
        this.stateManager.currentTurn = state.currentTurn;
        this.gameStatus = state.gameStatus || state.status || 'active';
        this.winner = state.winner || null;
        const rights = state.castlingRights || this.getDefaultCastlingRights();
        this.castlingRights = { white: { ...rights.white }, black: { ...rights.black } };
        this.enPassantTarget = state.enPassantTarget ? { ...state.enPassantTarget } : null;
        this.moveHistory = Array.isArray(state.moveHistory) ? [...state.moveHistory] : [];
        this.halfMoveClock = Number.isInteger(state.halfMoveClock) && state.halfMoveClock >= 0 ? state.halfMoveClock : 0;
        this.fullMoveNumber = Number.isInteger(state.fullMoveNumber) && state.fullMoveNumber >= 1 ? state.fullMoveNumber : 1;

        // Rebuild piece locations cache (and the incremental board score)
        this._rebuildPieceLocations(this.board);

        // Check status follows from the board
        this.inCheck = this.isInCheck(this.currentTurn);
        this.checkDetails = this.inCheck && state.checkDetails ? { ...state.checkDetails } : null;

        // Repetition history: refill in place - the state manager and this
        // game share the array, so it must never be replaced
        const history = this.stateManager.positionHistory;
        history.length = 0;
        if (Array.isArray(state.positionHistory) && state.positionHistory.every(p => typeof p === 'string')) {
          history.push(...state.positionHistory);
        } else {
          history.push(this.stateManager.getPositionKey(this.getGameStateForSnapshot()));
        }

        return {
          success: true,
          message: 'State loaded successfully'
        };
      } catch (error) {
        return {
          success: false,
          message: 'Error loading state: ' + error.message
        };
      }
    }

    return {
      success: false,
      message: 'Invalid state',
      errors
    };
  }

  /**
   * Get a copy of the board
   * @returns {Array} Board copy
   */
  getBoardCopy() {
    const boardCopy = new Array(8);
    for (let i = 0; i < 8; i++) {
      const row = this.board[i];
      const newRow = new Array(8);
      for (let j = 0; j < 8; j++) {
        const piece = row[j];
        if (piece) {
          newRow[j] = { type: piece.type, color: piece.color };
        } else {
          newRow[j] = null;
        }
      }
      boardCopy[i] = newRow;
    }
    return boardCopy;
  }

  /**
   * Get move notation for a move
   * @param {Object} from - Source square
   * @param {Object} to - Destination square
   * @param {Object} piece - Piece being moved
   * @returns {string} Move notation
   */
  getMoveNotation(from, to, piece) {
    const files = 'abcdefgh';
    const fromSquare = files[from.col] + (8 - from.row);
    const toSquare = files[to.col] + (8 - to.row);
    const pieceSymbol = piece.type === 'pawn' ? '' : (piece.type === 'knight' ? 'N' : piece.type[0].toUpperCase());

    return `${pieceSymbol}${fromSquare}-${toSquare}`;
  }

  /**
   * Reset the game to initial state
   */
  resetGame() {
    this.board = this.initializeBoard();
    this.currentTurn = 'white';
    this.gameStatus = 'active';
    this.winner = null;
    this.moveHistory = [];
    this.castlingRights = {
      white: { kingside: true, queenside: true },
      black: { kingside: true, queenside: true }
    };
    this.enPassantTarget = null;
    this.halfMoveClock = 0;
    this.fullMoveNumber = 1;
    this.inCheck = false;
    this.checkDetails = null;

    // Reset state manager
    this.stateManager = new GameStateManager();
    this.gameMetadata = this.stateManager.gameMetadata;
    this.positionHistory = this.stateManager.positionHistory;
    this.positionHistory.push(this.stateManager.getFENPosition(
      this.board, this.currentTurn, this.castlingRights, this.enPassantTarget
    ));
    this.stateVersion = this.stateManager.stateVersion;
    this.lastValidatedState = null;

    // Reset piece locations cache
    this._rebuildPieceLocations(this.board);
  }

  /**
   * Get comprehensive game state with enhanced tracking and metadata
   * @returns {Object} Complete game state information
   */
  /**
   * Undo the last move
   * @param {Object} options - Options for undo operation
   * @returns {Object} Result of undo operation
   */
  undoMove(options = {}) {
    const lastMove = this.moveHistory.pop();

    if (!lastMove) {
      return this.errorHandler.createError(
        'NO_MOVES_TO_UNDO',
        'No moves available to undo'
      );
    }

    try {
      // 1. Revert board state
      const { from, to, piece: pieceType, captured, promotion, preMoveState, castling, enPassant } = lastMove;
      const color = lastMove.color;

      // Move piece back from 'to' to 'from'
      // Handle promotion: if promoted, revert to pawn
      const piece = {
        type: promotion ? 'pawn' : pieceType,
        color: color
      };

      this.board[from.row][from.col] = piece;
      this.board[to.row][to.col] = null; // Clear destination

      // Update cache for moved piece
      this._updatePieceLocation(color, to, from);

      // 2. Restore captured piece
      if (captured) {
        // Handle En Passant capture restoration
        if (enPassant) {
          // In en passant, captured pawn is not at 'to' square, but at [from.row][to.col]
          const capturedPawnRow = from.row;
          const capturedPawnCol = to.col;
          const capturedPawn = { type: 'pawn', color: color === 'white' ? 'black' : 'white' };

          this.board[capturedPawnRow][capturedPawnCol] = capturedPawn;
          this._updatePieceLocation(capturedPawn.color, { row: -1, col: -1 }, { row: capturedPawnRow, col: capturedPawnCol });
        } else {
          // Standard capture: restore at 'to' square
          const capturedPieceObj = { type: captured, color: color === 'white' ? 'black' : 'white' };
          this.board[to.row][to.col] = capturedPieceObj;
          this._updatePieceLocation(capturedPieceObj.color, { row: -1, col: -1 }, to);
        }
      }

      // 3. Revert Castling (move rook back)
      if (castling) {
        const row = from.row;
        // Identify rook positions based on castling side
        const isKingside = castling === 'kingside';
        const rookFromCol = isKingside ? 7 : 0;
        const rookToCol = isKingside ? 5 : 3;

        const rook = this.board[row][rookToCol];
        if (rook) {
          this.board[row][rookFromCol] = rook;
          this.board[row][rookToCol] = null;
          this._updatePieceLocation(rook.color, { row, col: rookToCol }, { row, col: rookFromCol });
        }
      }

      // 4. Restore Game State Variables
      if (preMoveState) {
        this.castlingRights = preMoveState.castlingRights;
        this.enPassantTarget = preMoveState.enPassantTarget;
        this.halfMoveClock = preMoveState.halfMoveClock;
        this.fullMoveNumber = preMoveState.fullMoveNumber;
        this.inCheck = preMoveState.inCheck;
        this.checkDetails = preMoveState.checkDetails;
        this.gameStatus = preMoveState.gameStatus;
        this.winner = preMoveState.winner !== undefined ? preMoveState.winner : null;
        this.boardScore = preMoveState.boardScore;
      } else {
        // Fallback for moves without preMoveState (legacy/migrated)
        // This is a best-effort restoration
        console.warn('Undoing move without preMoveState - state may be inconsistent');
        this.halfMoveClock = Math.max(0, this.halfMoveClock - 1);
        if (color === 'black') this.fullMoveNumber--;
      }

      // 5. Revert Turn
      this.currentTurn = color; // The turn reverts to the player who made the move

      // 6. Restore Position History
      this.positionHistory.pop();
      // stateManager.positionHistory IS this.positionHistory (same reference)

      // Keep move metadata in sync with the shortened history
      if (this.stateManager.gameMetadata.totalMoves > 0) {
        this.stateManager.gameMetadata.totalMoves--;
      }

      // 7. Update Game Status
      // If we restored gameStatus from preMoveState, we don't need to recalculate
      // Otherwise, we force active and recalculate if requested
      if (!preMoveState) {
        // Force status to active so transition validation passes
        if (['checkmate', 'stalemate', 'draw'].includes(this.gameStatus)) {
          this.gameStatus = 'active';
          this.winner = null;
        }

        if (!options.skipGameEndCheck) {
          this.checkGameEnd();
        }
      } else {
        // Clear winner if status is active (just in case)
        if (this.gameStatus === 'active') {
          this.winner = null;
        }
      }

      // Ensure piece cache is clean (safety)
      this._rebuildPieceLocations();

      // Sync state version
      this.stateManager.stateVersion++;
      this.stateVersion = this.stateManager.stateVersion;

      return this.errorHandler.createSuccess('Move undone successfully', {
        currentTurn: this.currentTurn,
        gameStatus: this.gameStatus
      });

    } catch (error) {
      // If undo fails, we might leave the board in corrupt state.
      // In a real system, we'd want a transaction or snapshot restore.
      return this.errorHandler.createError(
        'UNDO_FAILED',
        'Failed to undo move: ' + error.message,
        [error.stack]
      );
    }
  }

  /**
   * Get simplified move history for API compatibility
   * @returns {Array} Simplified move history entries
   */
  getSimplifiedMoveHistory() {
    return this.moveHistory.map(move => ({
      from: move.from,
      to: move.to,
      piece: move.piece,
      color: move.color,
      captured: move.captured,
      promotion: move.promotion
    }));
  }

  getGameState() {
    return {
      // Core game state
      board: this.board,
      currentTurn: this.currentTurn,
      status: this.gameStatus,
      gameStatus: this.gameStatus, // For backward compatibility
      winner: this.winner,
      moveHistory: this.getSimplifiedMoveHistory(),

      // Check and game end information
      inCheck: this.inCheck,
      checkDetails: this.checkDetails,

      // Special move tracking
      castlingRights: this.castlingRights,
      enPassantTarget: this.enPassantTarget,

      // Move counting
      halfMoveClock: this.halfMoveClock,
      fullMoveNumber: this.fullMoveNumber,

      // Enhanced metadata
      gameMetadata: this.stateManager.gameMetadata,
      positionHistory: this.stateManager.positionHistory,
      stateVersion: this.stateManager.stateVersion,

      // Current position - use cached position from history instead of recalculating
      currentPosition: this.stateManager.positionHistory[this.stateManager.positionHistory.length - 1],

      // State validation - only perform expensive consistency check in debug mode
      stateConsistency: this.debugMode
        ? this.stateManager.validateGameStateConsistency(this.getGameStateForSnapshot())
        : {
            success: true,
            errors: [],
            warnings: [],
            stateVersion: this.stateManager.stateVersion,
            validationTimestamp: Date.now(),
            details: { skipped: true }
          }
    };
  }
}

module.exports = ChessGame;