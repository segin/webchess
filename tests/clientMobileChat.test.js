/**
 * Mobile chat overlay, run against the real public/ files (including
 * styles.css) in jsdom.
 */
const fs = require('fs');
const path = require('path');
const { createClient } = require('./helpers/clientHarness');

const STYLES = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');

describe('mobile chat', () => {
  let harness;
  let client;
  let document;

  beforeEach(() => {
    harness = createClient();
    ({ client, document } = harness);
    const style = document.createElement('style');
    style.textContent = STYLES;
    document.head.appendChild(style);
    harness.socket.serverEmit('game-joined', { gameId: 'AAAAAA', color: 'black' });
    harness.socket.serverEmit('game-start', { gameId: 'AAAAAA', gameState: new harness.window.ChessGame().getGameState() });
  });

  afterEach(() => harness.close());

  const overlay = () => document.getElementById('mobile-chat-overlay');
  const mobileText = () => document.getElementById('mobile-chat-messages').textContent;

  test('opening the overlay makes it displayable', () => {
    // styles.css: .hidden { display: none !important } beats .show. (jsdom's
    // getComputedStyle ignores !important, so check the classes directly.)
    expect(STYLES).toMatch(/\.hidden\s*\{\s*display:\s*none\s*!important;?\s*\}/);
    client.toggleMobileChat();
    expect(overlay().classList.contains('show')).toBe(true);
    expect(overlay().classList.contains('hidden')).toBe(false);
  });

  test('a message sent from the overlay survives closing and reopening it', () => {
    client.toggleMobileChat();
    document.getElementById('mobile-chat-input').value = 'hello from my phone';
    client.sendMobileChatMessage();
    expect(harness.socket.sentEvents('chat-message')).toEqual([{ gameId: 'AAAAAA', message: 'hello from my phone' }]);

    client.closeMobileChat();
    client.toggleMobileChat();
    expect(mobileText()).toContain('hello from my phone');
  });

  test('incoming chat is shown exactly as typed and never parsed as HTML', () => {
    const text = "I'm <3 & <img src=x onerror=alert(1)>";
    harness.socket.serverEmit('chat-message', { gameId: 'AAAAAA', message: text, sender: 'White', isOwn: false });
    const list = document.getElementById('chat-messages');
    expect(list.querySelector('.chat-text').textContent).toBe(text);
    expect(list.querySelector('img')).toBeNull();
  });

  test('a message sent from the desktop input also appears in the overlay', () => {
    document.getElementById('chat-input').value = 'hello from my laptop';
    client.sendChatMessage();
    client.toggleMobileChat();
    expect(mobileText()).toContain('hello from my laptop');
  });
});
