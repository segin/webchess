/**
 * Content-versioned URLs for the browser client's files.
 *
 * Releases of deployment/nginx.conf before the fix for unversioned caching
 * told browsers to keep every .js and .css file for a year
 * ("Cache-Control: public, immutable"), and that also covered
 * /socket.io/socket.io.js. Changing the headers cannot reach copies a browser
 * already holds, so returning players would keep running old client code next
 * to a new page. index.html itself is never cached, so it gives each file a
 * URL that changes with the content (`script.js?v=<version>`): a browser
 * holding an old copy under the old URL fetches the new one.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * The files whose contents make up the version. aiWorker.js is not named in
 * index.html: script.js starts it with the same query string, and the worker
 * loads shared.bundle.js with it too, so one version covers all of them.
 */
const VERSIONED_FILES = Object.freeze([
  'styles.css',
  'shared.bundle.js',
  'script.js',
  'bootstrap.js',
  'aiWorker.js'
]);

/**
 * The same-origin script and stylesheet references in index.html:
 * `src="script.js"`, `href="styles.css"`, `src="/socket.io/socket.io.js"`.
 * Fragment links, data: URLs and anything already carrying a query are left alone.
 */
const LOCAL_ASSET_REFERENCE = /\b(src|href)="(\/?[\w./-]+\.(?:js|css))"/g;

/**
 * Hash the client files (and anything else that changes what the browser
 * runs, such as the Socket.IO version) into a short version string.
 * @param {string} publicDir - directory holding the client files
 * @param {string[]} [extra] - further inputs, e.g. the socket.io version
 * @returns {string} 12 hex characters
 */
function computeAssetVersion(publicDir, extra = []) {
  const hash = crypto.createHash('sha256');
  for (const file of VERSIONED_FILES) {
    hash.update(`${file}\0`);
    hash.update(fs.readFileSync(path.join(publicDir, file)));
    hash.update('\0');
  }
  for (const value of extra) hash.update(`${value}\0`);
  return hash.digest('hex').slice(0, 12);
}

/**
 * Add `?v=<version>` to every same-origin script and stylesheet URL in a page.
 * @param {string} html
 * @param {string} version
 * @returns {string}
 */
function versionAssetUrls(html, version) {
  return html.replace(LOCAL_ASSET_REFERENCE,
    (match, attribute, url) => `${attribute}="${url}?v=${version}"`);
}

/**
 * Load index.html with versioned asset URLs.
 * @param {string} publicDir
 * @param {string[]} [extra] - further version inputs (see computeAssetVersion)
 * @returns {{ version: string, html: string }}
 */
function buildIndexPage(publicDir, extra = []) {
  const version = computeAssetVersion(publicDir, extra);
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  return { version, html: versionAssetUrls(html, version) };
}

module.exports = { VERSIONED_FILES, computeAssetVersion, versionAssetUrls, buildIndexPage };
