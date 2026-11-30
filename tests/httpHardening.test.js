/**
 * HTTP response hardening for the Express app.
 */
const fs = require('fs');
const path = require('path');
const request = require('supertest');

describe('HTTP hardening', () => {
  let app;
  let io;

  beforeAll(() => {
    jest.resetModules();
    ({ app, io } = require('../src/server/index.js'));
  });

  afterAll(done => {
    io.close(() => done());
  });

  test('does not advertise the framework', async () => {
    const res = await request(app).get('/');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('the CSP forbids inline scripts and limits connections to the page host', async () => {
    const res = await request(app).get('/').set('Host', 'chess.example.com');
    const csp = res.headers['content-security-policy'];
    const directive = name => (csp.split(';').map(d => d.trim()).find(d => d.startsWith(`${name} `)) || '');
    expect(directive('script-src')).toBe("script-src 'self'");
    expect(directive('connect-src')).toBe("connect-src 'self' ws://chess.example.com wss://chess.example.com");
    expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
  });

  test('a malformed Host header is not reflected into the CSP', async () => {
    const res = await request(app).get('/').set('Host', "evil.example; script-src *");
    expect(res.headers['content-security-policy']).toContain("connect-src 'self';");
    expect(res.headers['content-security-policy']).not.toContain('evil.example');
  });

  test('/health only reports status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  test('index.html has no inline scripts or inline event handlers', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const scripts = html.match(/<script\b[^>]*>/g) || [];
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.filter(tag => !/\bsrc=/.test(tag))).toEqual([]);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  test('the bootstrap script is served', async () => {
    const res = await request(app).get('/bootstrap.js');
    expect(res.status).toBe(200);
    expect(res.text).toContain('new WebChessClient()');
  });
});
