const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const GameManager = require('./gameManager');
const { buildIndexPage } = require('./clientAssets');

const app = express();
const server = http.createServer(app);

// Largest legitimate client message is a 200-character chat line (<1 KB).
// The cap keeps hostile payloads small: oversized frames close the
// connection, and nesting is limited to depths that recursive walkers
// (e.g. socket.io-parser's hasBinary) handle without overflowing.
const MAX_CLIENT_MESSAGE_BYTES = 8 * 1024;

// Browsers attach an Origin header to WebSocket handshakes and cross-origin
// requests. Refuse other websites' pages so they cannot make their visitors'
// browsers connect here. Requests without an Origin (same-origin polling
// GETs, non-browser clients) are allowed: the header cannot be enforced on
// them anyway. Extra origins can be listed in ALLOWED_ORIGINS (comma
// separated, e.g. "https://chess.example.com").
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(origin => origin.trim()).filter(Boolean);

function isAllowedOrigin(origin, host) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false; // e.g. "null" from sandboxed or file:// pages
  }
}

const io = socketIo(server, {
  maxHttpBufferSize: MAX_CLIENT_MESSAGE_BYTES,
  allowRequest: (req, callback) => {
    callback(null, isAllowedOrigin(req.headers.origin, req.headers.host));
  }
});

const gameManager = new GameManager();

// Session tokens are minted by this server: a random UUID plus an HMAC of
// it under a per-process secret, so clients cannot pick their own identity.
// Anything else a client presents is discarded and a fresh token issued (the
// token is echoed back, and a hostile value such as a deeply nested array
// used to crash the process). Games live in memory, so tokens from before a
// restart have nothing left to identify and are simply replaced.
const SESSION_SECRET = crypto.randomBytes(32);
const SESSION_TOKEN_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{22})$/;

function signSessionId(id) {
  // 128 bits of HMAC-SHA256, base64url
  return crypto.createHmac('sha256', SESSION_SECRET).update(id).digest('base64url').slice(0, 22);
}

function issueSessionToken() {
  const id = crypto.randomUUID();
  return `${id}.${signSessionId(id)}`;
}

function isValidSessionToken(token) {
  if (typeof token !== 'string') return false;
  const match = SESSION_TOKEN_RE.exec(token);
  if (!match) return false;
  return crypto.timingSafeEqual(Buffer.from(signSessionId(match[1])), Buffer.from(match[2]));
}

// Tokens are bearer credentials: log only a short, non-reversible tag
function tokenFingerprint(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8);
}

// Session middleware for Socket.IO
io.use((socket, next) => {
  const auth = socket.handshake.auth;
  const token = auth && typeof auth === 'object' ? auth.token : undefined;
  // Reuse a well-formed existing token, otherwise issue a new one
  socket.sessionToken = isValidSessionToken(token) ? token : issueSessionToken();
  next();
});

app.disable('x-powered-by');

// Only the page's own host may be reached by WebSocket. 'self' covers it in
// current browsers; the explicit ws:/wss: entries keep older Safari working.
// The Host header is validated before it is reflected into the policy.
function connectSources(host) {
  if (typeof host !== 'string' || !/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host)) {
    return "'self'";
  }
  return `'self' ws://${host} wss://${host}`;
}

// Baseline security headers (the app may be exposed without the nginx layer)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  // No inline scripts (index.html loads bootstrap.js instead). Styles keep
  // 'unsafe-inline': the client positions notifications with inline styles.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    `connect-src ${connectSources(req.headers.host)}; img-src 'self' data:; ` +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});

const PUBLIC_DIR = path.join(__dirname, '../../public');

// index.html with content-versioned script and stylesheet URLs, so browsers
// still holding copies cached for a year by the old nginx config fetch the
// current files (see clientAssets.js). Built once: a deploy restarts the server.
const indexPage = buildIndexPage(PUBLIC_DIR, [require('socket.io/package.json').version]);

function sendIndexPage(req, res) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.type('html').send(indexPage.html);
}
app.get('/', sendIndexPage);
app.get('/index.html', sendIndexPage);

// Serve static files with cache headers
app.use(express.static(PUBLIC_DIR, {
  index: false, // the page itself is sendIndexPage
  setHeaders: (res, path) => {
    // Set cache headers for different file types
    if (path.endsWith('.html')) {
      // Don't cache HTML files
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (path.endsWith('.css') || path.endsWith('.js')) {
      // Cache CSS and JS files but allow revalidation
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }
}));

// Health check endpoint (kept minimal: internal runtime details such as
// memory usage and environment are not disclosed without auth)
app.get('/health', (req, res) => {
  // Public endpoint: say only whether the server is up. Uptime and game
  // counts told an attacker when a crash had restarted the server.
  const health = {
    status: 'ok'
  };
  
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json(health);
});

// Readiness check endpoint  
app.get('/ready', (req, res) => {
  // Add any readiness checks here (database connections, etc.)
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json({ status: 'ready' });
});

// Rate limiter: max `limit` events per `windowMs` per session identity.
// Keyed by session token rather than socket, so reconnecting does not
// reset the budget.
function createRateLimiter(limit, windowMs) {
  const hits = new Map(); // `${token}:${eventName}` -> recent timestamps
  function checkRate(socket, eventName) {
    const key = `${socket.sessionToken}:${eventName}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  }
  // Forget identities with no events inside the window
  checkRate.prune = () => {
    const now = Date.now();
    for (const [key, timestamps] of hits) {
      if (!timestamps.some(t => now - t < windowMs)) hits.delete(key);
    }
  };
  return checkRate;
}

const moveRateLimit = createRateLimiter(30, 10000);    // 30 moves per 10s
const chatRateLimit = createRateLimiter(10, 5000);     // 10 messages per 5s
const actionRateLimit = createRateLimiter(5, 5000);    // 5 actions per 5s

const rateLimitPruneTimer = setInterval(() => {
  [moveRateLimit, chatRateLimit, actionRateLimit].forEach(limiter => limiter.prune());
}, 60 * 1000);
rateLimitPruneTimer.unref();

// Register a socket event handler that logs exceptions instead of letting
// them escape: an uncaught throw in a handler would crash the whole process
// and drop every in-memory game.
function onEvent(socket, eventName, handler) {
  socket.on(eventName, (...args) => {
    try {
      handler(...args);
    } catch (error) {
      console.error(`Error handling '${eventName}':`, error);
    }
  });
}

// Periodically remove games idle past the inactivity window (finished and
// abandoned-waiting games are otherwise never reclaimed)
const cleanupTimer = setInterval(() => {
  gameManager.cleanupInactiveGames();
}, gameManager.settings.cleanupInterval);
cleanupTimer.unref();

// When a disconnect grace period expires, award the game and tell the
// remaining player instead of silently deleting the game
gameManager.onGameAbandoned = ({ gameId, winner }) => {
  io.to(gameId).emit('game-end', {
    gameId,
    status: 'abandoned',
    winner
  });
  gameManager.cleanupGameChat(gameId);
};

// Unfinished games idle past the inactivity window are removed: tell the
// players instead of leaving them on a board that no longer exists
gameManager.onGameExpired = (gameId) => {
  io.to(gameId).emit('game-end', {
    gameId,
    status: 'expired',
    winner: null
  });
};

// A deleted game's ID may be issued again later: take every connection out
// of its room so none of them hears a future game that reuses the ID
gameManager.onGameDeleted = (gameId) => {
  io.in(gameId).socketsLeave(gameId);
};

io.on('connection', (socket) => {
  console.log('User connected:', tokenFingerprint(socket.sessionToken));

  // Handle player reconnection and connection counting. True when this
  // connection ends a disconnect grace period: the opponent is told once the
  // player is back in the game (validate-session / rejoin).
  socket.data.returningFromDisconnect = gameManager.addConnection(socket.sessionToken);
  socket.data.reconnectNoticeSent = new Set();

  // Tell the opponent only when the player really was gone (disconnected or
  // left via leave-game), and only once per game for this connection
  const announceReturn = (gameId, color) => {
    const wasAway = gameManager.returnToGame(gameId, socket.sessionToken) ||
      socket.data.returningFromDisconnect;
    if (!wasAway || socket.data.reconnectNoticeSent.has(gameId)) return;
    socket.data.reconnectNoticeSent.add(gameId);
    socket.to(gameId).emit('opponent-reconnected', { gameId, color });
  };

  // Send the session token back to the client for persistence
  socket.emit('session-token', { token: socket.sessionToken });

  onEvent(socket, 'host-game', () => {
    if (!actionRateLimit(socket, 'host-game')) return;
    const gameId = gameManager.createGame(socket.sessionToken);
    if (!gameId) {
      socket.emit('host-error', { message: 'Game limit reached. Please finish existing games.' });
      return;
    }
    socket.join(gameId);
    socket.emit('game-created', { gameId });
  });

  onEvent(socket, 'join-game', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!actionRateLimit(socket, 'join-game')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;
    if (!gameId) return;
    const result = gameManager.joinGame(gameId, socket.sessionToken);

    if (result.success) {
      socket.join(gameId);

      if (result.rejoined) {
        // Returning player: resync them without restarting the game
        socket.emit('game-joined', {
          gameId,
          color: result.color,
          gameStatus: gameManager.getGame(gameId).status,
          gameState: gameManager.getGameState(gameId)
        });
        announceReturn(gameId, result.color);
        return;
      }

      socket.emit('game-joined', { gameId, color: result.color });
      socket.to(gameId).emit('opponent-joined', { gameId, color: result.opponentColor });

      io.to(gameId).emit('game-start', {
        gameId,
        gameState: gameManager.getGameState(gameId)
      });
    } else {
      socket.emit('join-error', { message: result.message });
    }
  });

  onEvent(socket, 'make-move', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!moveRateLimit(socket, 'make-move')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;
    const { move } = data;
    if (!gameId || !move) return;
    const result = gameManager.makeMove(gameId, socket.sessionToken, move);

    if (result.success) {
      // Relay the engine's record of the move, never the client's object
      io.to(gameId).emit('move-made', {
        gameId,
        move: result.move,
        gameState: result.gameState,
        nextTurn: result.nextTurn
      });

      if (result.gameState.status !== 'active' && result.gameState.status !== 'check') {
        io.to(gameId).emit('game-end', {
          gameId,
          status: result.gameState.status,
          winner: result.gameState.winner
        });

        // Clean up chat when game ends
        setTimeout(() => {
          gameManager.cleanupGameChat(gameId);
        }, 30000); // Clean up after 30 seconds
      }
    } else {
      socket.emit('move-error', {
        message: result.message,
        errorCode: result.errorCode
      });
    }
  });

  onEvent(socket, 'resign', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!actionRateLimit(socket, 'resign')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;
    if (!gameId) return;
    const result = gameManager.resignGame(gameId, socket.sessionToken);

    if (result.success) {
      io.to(gameId).emit('game-end', {
        gameId,
        status: 'resigned',
        winner: result.winner
      });

      // Clean up chat when game ends
      setTimeout(() => {
        gameManager.cleanupGameChat(gameId);
      }, 30000); // Clean up after 30 seconds
    } else {
      socket.emit('resign-error', { message: result.message });
    }
  });

  // "Leave Game": the player steps away but may resume. Stop sending them
  // this game's events, tell the opponent, and start the same grace period
  // a disconnect gets; resuming in time cancels it.
  onEvent(socket, 'leave-game', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!actionRateLimit(socket, 'leave-game')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;
    if (!gameId) return;
    const result = gameManager.leaveGame(gameId, socket.sessionToken);
    if (!result.success) return;
    socket.leave(gameId);
    if (result.graceStarted) {
      socket.to(gameId).emit('opponent-left', { gameId, color: result.color });
    }
  });

  onEvent(socket, 'chat-message', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!chatRateLimit(socket, 'chat-message')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;
    const { message } = data;

    if (!gameId || !message || typeof message !== 'string') {
      return;
    }

    // Add message using GameManager
    const result = gameManager.addChatMessage(gameId, socket.sessionToken, message);

    if (result.success) {
      // Broadcast to the other player (not back to sender)
      socket.to(gameId).emit('chat-message', {
        gameId,
        message: result.chatMessage.message,
        sender: result.chatMessage.sender,
        isOwn: false,
        timestamp: result.chatMessage.timestamp
      });
    }
  });

  onEvent(socket, 'get-chat-history', (data) => {
    if (!data || typeof data !== 'object') return;
    // Each reply can carry up to 100 messages: don't let it be an amplifier
    if (!actionRateLimit(socket, 'get-chat-history')) return;
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;

    if (!gameId) {
      return;
    }
    
    const result = gameManager.getChatMessages(gameId, socket.sessionToken);
    
    if (result.success) {
      socket.emit('chat-history', {
        gameId: gameId,
        messages: result.messages
      });
    }
  });

  onEvent(socket, 'validate-session', (data) => {
    if (!actionRateLimit(socket, 'validate-session')) return;
    if (!data || typeof data !== 'object') {
      socket.emit('session-validation', { valid: false });
      return;
    }
    const gameId = typeof data.gameId === 'string' ? data.gameId.toUpperCase() : null;

    if (!gameId) {
      socket.emit('session-validation', { valid: false });
      return;
    }

    const game = gameManager.games.get(gameId);
    const isMember = !!(game &&
                    (game.host === socket.sessionToken || game.guest === socket.sessionToken));
    const isValid = isMember && (game.status === 'active' || game.status === 'waiting');

    if (!isValid) {
      // Game status is only disclosed to its participants
      socket.emit('session-validation', { valid: false, gameId });
      return;
    }

    // Re-add the returning socket to the game's room so it receives
    // move/chat/game-end broadcasts again, and resync its state
    socket.join(gameId);
    announceReturn(gameId, game.host === socket.sessionToken ? 'white' : 'black');
    socket.emit('session-validation', {
      valid: true,
      gameId: gameId,
      gameStatus: game.status,
      color: game.host === socket.sessionToken ? 'white' : 'black',
      gameState: gameManager.getGameState(gameId)
    });
  });

  onEvent(socket, 'disconnect', () => {
    console.log('User disconnected:', tokenFingerprint(socket.sessionToken));
    // Notify opponents before the mappings are torn down
    const gameIds = gameManager.findGamesByPlayer(socket.sessionToken);
    const fullyDisconnected = gameManager.removeConnection(socket.sessionToken);
    if (fullyDisconnected) {
      for (const gameId of gameIds) {
        const game = gameManager.getGame(gameId);
        if (game && game.status === 'active') {
          socket.to(gameId).emit('opponent-disconnected', {
            gameId,
            color: game.host === socket.sessionToken ? 'white' : 'black'
          });
        }
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || 'localhost';

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`WebChess server running on ${HOST}:${PORT}`);
  });
}

module.exports = { app, server, io, gameManager };