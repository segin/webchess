# Implementation Plan: Code Audit Remediation

Source: full code audit of 2026-11-29 (server, rules engine, AI, browser client,
deployment/CI). Tasks are ordered by fix priority. Each task lands with a
regression test where one is practical, passes `npm test` and `npx eslint .`,
and rebuilds `public/shared.bundle.js` when `src/shared/` changes.

Legend: `[ ]` todo, `[-]` in progress, `[x]` done.

## Phase 1: Critical

- [x] 1. Validate the Socket.IO handshake session token
  - `src/server/index.js:15-17` accepts `auth.token` of any type and echoes it in `session-token` (`:121`)
  - A deeply nested array token overflows the stack in socket.io-parser `hasBinary` and kills the process (reproduced: one 39 KB frame, exit 1)
  - Accept only UUID-format strings; otherwise issue a fresh `crypto.randomUUID()`
  - Test: non-string and nested tokens are replaced, valid UUIDs are kept
  - _Audit: critical, server_

- [x] 2. Broadcast a server-built move instead of the client's object
  - `src/server/index.js:170-179` re-broadcasts the raw client `move` in `move-made`
  - Same stack-overflow crash via a junk field; also lets an opponent spoof move-list entries and pad every broadcast (up to the buffer limit)
  - Build `{from:{row,col}, to:{row,col}, promotion}` from validated input / the engine result
  - Test: extra and nested fields never reach `move-made`
  - _Audit: critical + medium, server_

- [x] 3. Harden Socket.IO transport limits and handler errors
  - `src/server/index.js:9` uses the default 1 MB `maxHttpBufferSize`
  - Set `maxHttpBufferSize` to 8 KB (keeps nesting well under the ~9-12k depth that overflows `hasBinary`); wrap every socket handler so an exception is logged instead of crashing the process
  - Test: an oversized frame is rejected; a throwing handler does not take down the server
  - _Audit: critical/low, server_

- [x] 4. Reuse the issued session token on reconnect
  - `public/script.js:31-40`: on a first visit `io({auth:{token:null}})` is captured and the `session-token` handler never updates `socket.auth`
  - Any reconnect mints a new identity; the player permanently loses their seat
  - Update `this.socket.auth.token` when the token is issued
  - Test: after a reconnect the original token is sent
  - _Audit: critical, client_

## Phase 2: High

- [x] 5. Stop one client from exhausting the global game cap
  - `gameManager.js:293-303` resigning a waiting game frees the slot but keeps the game for 2 h; `index.js:80-95` rate limiter is per socket; chat on ended games refreshes `lastActivity` (`gameManager.js:873`)
  - Delete cancelled (resigned-while-waiting) games immediately; short TTL for ended games; reject chat on non-active games; key action limits by session token, not socket
  - Test: host/resign loop cannot grow `games`; ended games expire; chat on ended game rejected
  - Fresh identities are still free to mint, so per-IP limits (task 35) remain the backstop
  - _Audit: high, server_

- [x] 6. Scope game events to the current game and add a leave event
  - Broadcasts (`move-made`, `game-end`, `chat-message`, `opponent-*`) carry no game ID; client handlers (`public/script.js:151-162,188-198`) apply them to whatever game is current
  - "Leave Game" (`script.js:1336-1343`) never tells the server, so the socket stays in the old room and the opponent is never told
  - Include `gameId` in every game broadcast; client ignores events for other games; add a `leave-game` event that removes the socket from the room
  - Leave keeps the session (menu offers Resume); the server notifies the opponent (`opponent-left`) and starts the 15-minute abandonment clock, cancelled on resume/rejoin
  - Test: events from a left game do not change the current game
  - _Audit: high, client + server_

- [x] 7. Don't let a stale `game-end` kill a new practice or hosted game
  - Host -> Cancel -> Practice: the `resign` reply's `game-end` arrives after practice starts and `clearGameSession()` tears it down (`script.js:369-377,408-411,435-438,158-162`)
  - Resolved by task 6's gameId filter: a `game-end` for any other game is ignored, so no stray popup or teardown
  - Test: a late `game-end` for a previous game leaves the practice game running
  - _Audit: high, client_

- [x] 8. Don't silently resign the saved active game
  - `script.js:369-377,423-433`: Host, Join and Practice resign the saved active game without confirmation; Join resigns before the new ID is validated
  - Confirm before abandoning an active game; on Join, resign only after the new join succeeds
  - Also: typing your own saved game's ID now rejoins it (it used to resign it, then fail to join)
  - Test: a failed join leaves the saved game untouched
  - _Audit: high, client_

- [x] 9. Split the Dependabot auto-merge workflow by privilege
  - `.github/workflows/dependabot-auto.yml:14-36`: job holds `contents: write`, checkout persists the token in `.git/config`, then runs `npm ci` / `npm test` (dependency code)
  - Read-only test job with `persist-credentials: false`; separate merge job (`needs:` test) with write permissions and no checkout
  - Tighten `if:` to the PR author and same-repo head (`github.event.pull_request.user.login`, `head.repo.full_name`)
  - _Audit: high (+ low #13), CI_

- [x] 10. Make the Docker image reachable
  - `Dockerfile` never sets `HOST`; `src/server/index.js:321` defaults to `localhost`, so the container is unreachable while HEALTHCHECK reports healthy
  - Add `ENV HOST=0.0.0.0`; health checks (Dockerfile, compose) probe `127.0.0.1` rather than `localhost`
  - Verified: built the production image, `/health` and the Socket.IO handshake answer through a published port
  - _Audit: high, deployment_

## Phase 3: Medium

- [x] 11. Stop logging session tokens; require server-issued tokens
  - Full tokens are logged on connect/disconnect (`index.js:115,303`) and to the browser console (`script.js:39`)
  - Log a short hash only; issue HMAC-signed tokens so clients cannot pick their own identity
  - _Audit: medium, server + client_

- [x] 12. Make game IDs harder to guess and join
  - 6-hex IDs (24 bits); join errors distinguish not-found / full / not-joinable; join limit is per socket; one identity can take unlimited guest seats (`gameManager.js:67-70,136-185`, `index.js:134-164`)
  - Keep 6 characters (project requirement) but use the full case-insensitive alphanumeric alphabet; single generic join error; per-identity join limits; cap guest seats per identity
  - Per-identity join limits came with task 5 (rate limits keyed by session token); identities are free to mint, so per-IP limits (task 35) are the backstop
  - _Audit: medium, server_

- [x] 13. Bound `playerStats` growth
  - `gameManager.js:1038-1057`: entries are never evicted and keys can be attacker-sized
  - Evict stats for players with no games (or drop the unused feature)
  - _Audit: medium, server_

- [x] 14. Render multiplayer move history from server data
  - `script.js:156,1262-1292` formats the opponent-supplied move: wrong notation (`Ne5` for `Nxe5`, `Qg8=Q` for `hxg8=Q`) and spoofable
  - Resolved by task 2: `move-made` now carries the engine record (correct `piece`/`captured`), which the client formats
  - _Audit: medium, client_

- [x] 15. Stop timed-out AI searches from poisoning the transposition table
  - `chessAI.js:218,374` return +/-Infinity sentinels on timeout; ancestors store them in the TT, which lives for the whole practice game (introduced by #216)
  - Abort the search without writing TT entries once time is up; bound the TT size
  - Test: no non-finite TT scores after a forced timeout
  - _Audit: medium, AI_

- [x] 16. Make hard/expert search deeper than medium
  - Hard and expert complete only depth 3 in middlegames (same as medium) at 20x the time; ~76% of time is full move generation for the mobility term (`chessAI.js:451-457`) and quiescence (`:387`)
  - Captures-only generation in quiescence; cheaper or removed mobility term; re-measure depth reached
  - Result (plain Node, this machine): middlegame hard now completes depth 4 in 1.3 s (was 3 in 5.2 s), expert depth 5 in 4.0 s (was 3 in 5.0 s); perft unchanged
  - _Audit: medium, AI_

- [x] 17. Fix nginx caching of unversioned assets
  - `deployment/nginx.conf:56-64`, `nginx-subdomain.conf:71-79`: `expires 1y` + `immutable` on unhashed JS/CSS (also shadows `/socket.io/`)
  - Use revalidating cache headers; `location ^~ /socket.io/`
  - _Audit: medium, deployment_

- [x] 18. Ship HTTPS in the nginx configs
  - Both configs are HTTP-only; tokens travel in cleartext
  - Add a 443 server block with redirect and HSTS; optional certbot in `setup-nginx.sh`
  - Done as: `setup-nginx.sh` runs `certbot --nginx --redirect --hsts` by default (`-e EMAIL`, opt out with `-k`); templates and installer instructions require the certbot step
  - _Audit: medium, deployment_

- [x] 19. Don't let the service user own its code
  - `install.sh:144` `chown -R webchess`, `webchess.service:30` `ReadWritePaths=/opt/webchess`; the admin later runs `setup-nginx.sh` from there as root
  - Install as `root:root` 0755/0644; drop `ReadWritePaths`
  - _Audit: medium, deployment_

- [x] 20. Fix the release workflow
  - `release.yml:108-150` docker job lacks `needs: create-release`; any `v*` tag publishes
  - `release.yml:40-48` copies docs from moved paths and omits `package-lock.json`
  - Add `needs:`, verify the tag is on main, copy from `docs/`, use `npm ci --omit=dev`
  - _Audit: medium, CI_

- [x] 21. Make CI checks able to fail
  - `health-check.yml:24-44,128-133` only echoes; `ci.yml:91-93` audit has `continue-on-error: true`
  - Probe a real URL from a repo variable (or remove the workflow); drop `continue-on-error`
  - _Audit: medium, CI_

- [x] 22. Fix threefold repetition with a phantom en passant square
  - `gameState.js:82-88` puts the en passant square in the position key even when no en passant capture is legal
  - Include it only when a legal en passant capture exists
  - Test: 1.e4 Nf6 2.Nf3 Ng8 3.Ng1 Nf6 4.Nf3 Ng8 5.Ng1 is a draw
  - _Audit: medium, rules_

- [x] 23. Make chat usable on phones
  - Overlay keeps `hidden` (`display:none !important`) while JS toggles `show` (`index.html:173`, `styles.css:102-104,865`, `script.js:1537-1603`); sent messages are lost on reopen
  - Toggle `hidden`; add sent messages to both lists
  - _Audit: medium, client_

- [x] 24. Stop double-escaping chat
  - Server HTML-escapes (`gameManager.js:420`) and the client renders with `textContent`
  - Remove server-side escaping
  - _Audit: medium, server + client_

- [x] 25. Match AI replies to their requests
  - `script.js:521-575,346-349`: Step / Pause-Resume / Leave-Resume send duplicate requests; extra replies hit the current position
  - Tag requests; one outstanding request per side; drop mismatched replies
  - _Audit: medium, client_

- [x] 26. Stop the AI when leaving a practice game
  - `script.js:1336-1343,616-619`: AI-vs-AI keeps playing in the background; its popups appear on other screens
  - _Audit: medium, client_

- [x] 27. Surface AI worker failures
  - `script.js:485-504,527-538`: no `onerror`; `ERROR` replies and null moves only go to the console
  - _Audit: medium/low, client_

- [x] 28. Handle an invalid session on the game screen
  - `script.js:211-221` only returns to the menu when `awaitingResume` is set; otherwise the board freezes silently
  - _Audit: medium, client_

## Phase 4: Low

- [x] 29. Remove sockets from a deleted game's room (`gameManager.js:392-406`, `index.js`)
- [x] 30. Rate-limit `validate-session` and `get-chat-history`; only notify `opponent-reconnected` on a real reconnect (`index.js:246-300`)
- [x] 31. Emit `game-end` (expired) and unsubscribe sockets when idle games are cleaned up (`gameManager.js:873-895`, `index.js:99-102`)
- [x] 32. Refuse guest rejoin of finished games; report session status in the payload (`gameManager.js:152-159`, `index.js:144-152`)
- [x] 33. Check the Origin of Socket.IO connections (`index.js:9`)
- [x] 34. HTTP hardening: disable `x-powered-by`, tighten CSP (`connect-src 'self'`, move inline scripts out of `index.html` to drop `'unsafe-inline'`), trim `/health` to `{status}` (`index.js:22-30,50-61`)
- [x] 35. Per-IP connection limits (`limit_conn` in the nginx configs)
- [x] 36. Don't generate en passant moves for the side not to move (`chessGame.js:3224-3240`, `moveGenerator.js:76-80`)
- [x] 37. Declare a dead position drawn even when reached with check (`chessGame.js:1588-1603`)
- [x] 38. Make `loadFromState` restore clocks, winner, check state and position history (`chessGame.js:3537-3575`)
- [x] 39. Make `makeMove` atomic: validate turn before mutating the board (`chessGame.js:259,1513`)
- [x] 40. Quiescence search: include en passant captures and promotions; no stand-pat while in check (`chessAI.js:372-422`) — en passant done in task 16
- [x] 41. Make the AI repetition-aware (avoid repeating when ahead)
- [x] 42. Remove AI dead code (`cloneGame`, `getPositionValue`, `positionValues`)
- [x] 43. Keyboard play: arrow-key/Enter board navigation as the help text promises; focusable under-promotion buttons; promotion cancel (`index.html:141-142`)
- [x] 44. Show "You resigned." to the resigning player (clear session in the `game-end` handler) (`script.js:1322-1333,696-700`) — done with task 6
- [x] 45. Resuming a hosted game nobody joined shows the host screen (`script.js:223-242`)
- [x] 46. Report blocked storage / unreachable server: separate storage `try`, `connect_error` handler, "connecting" initial state (`script.js:29-45,173-178`)
- [x] 47. Fix or remove dead error-handler code (`errorHandler.js:518-526,559-563`; unused `showCheckmateNotification`)
- [x] 48. `install.sh`: replace the fixed `/tmp/webchess_config_backup` with `mktemp -d` (`install.sh:10,57-107`)
- [x] 49. `setup-nginx.sh`: remove the new config when `nginx -t` fails; validate `-d`/`-s` input (`setup-nginx.sh:104-127`)
- [x] 50. `install.sh --docker`: start the production compose profile (`install.sh:47-51`)
- [x] 51. `release.yml`: pass `github.ref_name` through `env:` instead of inline `${{ }}` (`release.yml:52-105`) — done with task 20
- [x] 52. systemd unit hardening (`CapabilityBoundingSet=`, `PrivateDevices`, `ProtectKernel*`, `RestrictAddressFamilies`, `SystemCallFilter=@system-service`, ...)
- [x] 53. Pin GitHub Actions to commit SHAs
- [x] 54. Skip the Trivy SARIF upload when the pushed branch no longer exists (Dependabot auto-merge race)
- [x] 55. `pr-validation.yml`: make commit-message validation meaningful; report per-step status in the PR comment (`:44-57`)
- [x] 56. `server_tokens off` in nginx; Docker runtime user in its own group
- [x] 57. CI check that `public/shared.bundle.js` matches a fresh build

## Found during remediation

- [x] 58. Practice AI never moves while it is in check
  - `makeAIMove`, `stepAI` and practice resume only continued when `gameStatus === 'active'`; the engine reports `'check'` for a position in check, so after e.g. 1.e4 f6 2.Qh5+ the computer never replied
  - Treat `'check'` as in progress (`isPracticeGameInProgress()`)
  - _Found: client, while working on tasks 25-27_

- [x] 59. `npm test` exits 0 even when tests fail, so CI's test jobs cannot fail
  - `tests/utils/globalSetup.js` called `ResourceManager.initialize()`, which wraps `setTimeout` to `unref()` every timer - in Jest's main process, where no test timers run. `globalTeardown`'s final sleep was unref'd too, so Node exited with code 0 before Jest set the failure code
  - Proof: on da668a9 (7 failing tests) every `Test (Node ...)` CI job reported success; also affects the Dependabot auto-merge gate (`npm test`)
  - Stop patching timers in the main process; signal handlers exit 130/143 instead of 0
  - _Found: test infrastructure, while working on task 36_

- [x] 60. Get browsers holding year-cached client files onto the current client
  - The old nginx configs sent `expires 1y` + `Cache-Control: public, immutable` for every `.js`/`.css` (and `/socket.io/socket.io.js`, via the regex location). Task 17 fixed the headers, but cannot reach copies browsers already hold: returning players would keep the old `script.js`, `shared.bundle.js`, `aiWorker.js` and `styles.css` (so none of the client fixes) next to a new page. `docs/DEPLOYMENT.md` still told people to configure the year-long cache
  - The server serves `index.html` with content-versioned URLs (`script.js?v=<sha256 prefix>`, `src/server/clientAssets.js`); script.js starts the AI worker with its own query and the worker imports `shared.bundle.js` with it
  - Proof (headless Chrome behind a proxy adding the old nginx headers): after loading the old release, the new release fetched every client file from the network under `?v=` URLs and ran the new code, while a plain `/script.js` request still came back from the year-long cache
  - _Found: side review of task 17_

- [x] 61. Get the deployment fixes onto servers that are already running
  - The systemd unit and nginx config are copied onto a server once. Re-running `install.sh` (its advertised upgrade path) re-copies the unit, but nothing refreshes nginx, so existing servers keep running without the per-IP limits (task 35) and HTTPS (task 18). The docs' "Updating WebChess" steps were broken too: `git pull` in `/opt/webchess` (not a git checkout; root-owned since task 19) and `npm install --production` (runs install scripts)
  - nginx templates carry `webchess-nginx-template: N`; `install.sh` warns about enabled WebChess sites with an older number and prints the `setup-nginx.sh` command (certbot non-interactive reinstalls the existing certificate: checked in certbot 5.10 source)
  - Rewrote the update steps in `docs/DEPLOYMENT.md`, `docs/DEBIAN_INSTALL.md` and `deployment/README.md`; replaced stale copies of the old unit (`ReadWritePaths=/opt/webchess`) and `chown webchess:webchess` advice that would undo task 19; fixed `deployment/README.md`'s HTTPS steps (uncommenting a 443 block that no longer exists)
  - Proof: installer run in node:22-bookworm with an old site, a current site, another app and a dangling link enabled: only the old site is reported; no output without nginx; shellcheck and `nginx -t` pass
  - _Found: side review of the remediation summary_
