/**
 * The client reports connection problems instead of failing silently.
 * Real public/ files in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

describe('client connectivity reporting', () => {
  let harness;
  const indicator = () => harness.document.getElementById('connection-indicator');
  const indicatorText = () => harness.document.querySelector('.indicator-text').textContent;

  afterEach(() => harness && harness.close());

  test('starts as "Connecting" and follows the connection', () => {
    harness = createClient();
    expect(indicator().classList.contains('connecting')).toBe(true);
    expect(indicatorText()).toBe('Connecting');

    harness.socket.serverEmit('connect');
    expect(indicatorText()).toBe('Connected');

    harness.socket.serverEmit('connect_error', new Error('xhr poll error'));
    expect(indicator().classList.contains('disconnected')).toBe(true);
    expect(indicatorText()).toBe('Disconnected');
  });

  test('blocked storage does not stop multiplayer', () => {
    harness = createClient({ blockStorage: true });
    expect(harness.socket).toBeDefined();
    expect(() => harness.socket.serverEmit('session-token', { token: 'issued-token' })).not.toThrow();
    harness.socket.simulateReconnect();
    expect(harness.socket.lastConnectAuth).toEqual({ token: 'issued-token' });

    harness.client.hostGame();
    expect(harness.socket.sentEvents('host-game')).toHaveLength(1);
  });

  test('a missing Socket.IO client is reported when multiplayer is tried', () => {
    harness = createClient({ noSocketIO: true });
    expect(indicator().classList.contains('disconnected')).toBe(true);

    harness.client.hostGame();
    expect(harness.document.body.textContent).toMatch(/Can't reach the game server/);

    harness.document.getElementById('game-id-input').value = 'ABCDEF';
    expect(() => harness.client.joinGame()).not.toThrow();
  });
});
