/**
 * Content-versioned client URLs. The old deployment/nginx.conf told browsers
 * to keep every .js and .css file for a year, so returning players must be
 * sent to new URLs whenever the client files change.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const { VERSIONED_FILES, computeAssetVersion, versionAssetUrls } = require('../src/server/clientAssets');
const { createClient } = require('./helpers/clientHarness');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const readPublic = file => fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');

// Script and stylesheet URLs on a page (the inline data: favicon aside)
const assetUrls = html => [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)]
  .map(match => match[1])
  .filter(url => !url.startsWith('data:'));

describe('versioned client asset URLs', () => {
  describe('the page', () => {
    let app;
    let server;
    let io;

    beforeAll(() => {
      jest.resetModules();
      ({ app, server, io } = require('../src/server/index.js'));
    });

    afterAll(done => {
      io.close(() => done());
    });

    test.each(['/', '/index.html'])('%s gives every script and stylesheet the current content version', async route => {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/html/);
      expect(res.headers['cache-control']).toContain('no-store');

      const expected = computeAssetVersion(PUBLIC_DIR, [require('socket.io/package.json').version]);
      expect(assetUrls(res.text)).toEqual([
        `styles.css?v=${expected}`,
        `/socket.io/socket.io.js?v=${expected}`,
        `shared.bundle.js?v=${expected}`,
        `script.js?v=${expected}`,
        `bootstrap.js?v=${expected}`
      ]);
    });

    test('the versioned URLs serve the current files', async () => {
      const page = await request(app).get('/');
      const local = assetUrls(page.text).filter(url => !url.startsWith('/socket.io/'));
      expect(local).toHaveLength(4);
      for (const url of local) {
        const res = await request(app).get(`/${url}`);
        expect(res.status).toBe(200);
        expect(res.text).toBe(readPublic(url.split('?')[0]));
      }
    });

    test('the Socket.IO client is served at its versioned URL', async () => {
      const page = await request(app).get('/');
      const url = assetUrls(page.text).find(u => u.startsWith('/socket.io/'));
      const res = await request(server).get(url);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/javascript/);
    });
  });

  describe('computeAssetVersion', () => {
    let dir;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchess-assets-'));
      VERSIONED_FILES.forEach(file => fs.writeFileSync(path.join(dir, file), `// ${file}\n`));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test.each(VERSIONED_FILES)('changes when %s changes', file => {
      const before = computeAssetVersion(dir);
      fs.appendFileSync(path.join(dir, file), '// changed\n');
      expect(computeAssetVersion(dir)).not.toBe(before);
    });

    test('is stable while nothing changes, and follows the Socket.IO version', () => {
      expect(computeAssetVersion(dir)).toMatch(/^[0-9a-f]{12}$/);
      expect(computeAssetVersion(dir)).toBe(computeAssetVersion(dir));
      expect(computeAssetVersion(dir, ['4.8.4'])).not.toBe(computeAssetVersion(dir, ['4.8.5']));
    });
  });

  test('only same-origin script and stylesheet URLs are versioned', () => {
    const html = '<a href="#main">skip</a><link rel="icon" href="data:image/svg+xml,<svg/>">' +
      '<img src="logo.png"><script src="a.js"></script><link rel="stylesheet" href="/b.css">';
    expect(versionAssetUrls(html, 'abc')).toBe('<a href="#main">skip</a><link rel="icon" href="data:image/svg+xml,<svg/>">' +
      '<img src="logo.png"><script src="a.js?v=abc"></script><link rel="stylesheet" href="/b.css?v=abc">');
  });

  describe('the AI worker', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test.each([
      ['?v=0123456789ab', 'aiWorker.js?v=0123456789ab'],
      ['', 'aiWorker.js']
    ])('a page whose script.js was loaded with "%s" starts %s', (query, expected) => {
      const harness = createClient({ scriptQuery: query });
      try {
        harness.document.getElementById('whitePlayerType').value = 'human';
        const black = harness.document.getElementById('blackPlayerType');
        black.value = [...black.options].map(o => o.value).find(v => v.startsWith('ai-'));
        harness.client.startPracticeGame();
        expect(harness.workers.map(w => w.url)).toEqual([expected]);
      } finally {
        harness.close();
      }
    });

    test('the worker loads shared.bundle.js with its own version query', () => {
      const imported = [];
      const context = { console, location: { search: '?v=0123456789ab' }, postMessage: () => {} };
      context.self = context;
      context.globalThis = context;
      context.importScripts = url => {
        imported.push(url);
        vm.runInContext(readPublic('shared.bundle.js'), context);
      };
      vm.createContext(context);
      vm.runInContext(readPublic('aiWorker.js'), context);
      expect(imported).toEqual(['/shared.bundle.js?v=0123456789ab']);
    });
  });
});
