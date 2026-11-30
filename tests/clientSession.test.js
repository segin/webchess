/**
 * Browser client session behaviour, run against the real public/ files in jsdom.
 */
const { createClient } = require('./helpers/clientHarness');

const TOKEN_KEY = 'webchess_session_token';
const ISSUED = '0b7f5f8e-3c2a-4d1b-9e6f-1a2b3c4d5e6f';
const STORED = '5d9a2c71-8e4b-4f3a-a1c2-7b6e5d4c3b2a';

describe('session token reuse', () => {
  let harness;

  afterEach(() => harness && harness.close());

  test('a first-time visitor reconnects with the token the server issued', () => {
    harness = createClient();
    const { socket, window } = harness;
    expect(socket.lastConnectAuth).toEqual({ token: null });

    socket.serverEmit('session-token', { token: ISSUED });
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe(ISSUED);

    // A network blip must not cost the player their identity (and seat)
    socket.simulateReconnect();
    expect(socket.lastConnectAuth).toEqual({ token: ISSUED });
  });

  test('a returning visitor connects with the stored token', () => {
    harness = createClient({ storage: { [TOKEN_KEY]: STORED } });
    expect(harness.socket.lastConnectAuth).toEqual({ token: STORED });

    harness.socket.serverEmit('session-token', { token: STORED });
    harness.socket.simulateReconnect();
    expect(harness.socket.lastConnectAuth).toEqual({ token: STORED });
  });

  test('the token is not written to the console', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      harness = createClient();
      harness.socket.serverEmit('session-token', { token: ISSUED });
      const logged = logSpy.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(ISSUED);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('a replacement token from the server is used on the next reconnect', () => {
    harness = createClient({ storage: { [TOKEN_KEY]: STORED } });
    // e.g. the stored token was malformed and the server issued a new one
    harness.socket.serverEmit('session-token', { token: ISSUED });
    harness.socket.simulateReconnect();
    expect(harness.socket.lastConnectAuth).toEqual({ token: ISSUED });
  });
});
