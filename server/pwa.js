'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { normalizeBasePath, publicPath, publicDocument } = require('./public-path');

// Shared by the generic server and game-owned HTTP hosts. Inputs describe the
// selected game; no process-global deployment state or HTTP server is started.
function createPwaManifest({ selected = {}, locked = true, media = '', url, basePath = '/' }) {
  basePath = normalizeBasePath(basePath);
  const pwa = selected.pwa && typeof selected.pwa === 'object' ? selected.pwa : {};
  const title = String(pwa.name || selected.title || 'WASM Game');
  const shortName = String(pwa.shortName || title).slice(0, 30);
  const selectedKey = String(selected.id || '').toLowerCase();
  const selectedMedia = media || (/^[a-f0-9]{32}$/i.test(String(url.searchParams.get('media') || '')) ?
    String(url.searchParams.get('media')).toLowerCase() : '');
  const startParams = new URLSearchParams();
  if (!locked && selectedKey) startParams.set('game', selectedKey);
  if (selectedMedia) startParams.set('media', selectedMedia);
  const defaultStartUrl = startParams.size ? `/?${startParams}` : '/';
  const startUrl = publicPath(pwa.startUrl || defaultStartUrl, basePath);
  const fallbackIcon = selected.icon ? [{ src: String(selected.icon), sizes: 'any' }] : [];
  const icons = Array.isArray(pwa.icons) && pwa.icons.length ? pwa.icons : fallbackIcon;
  return {
    id: publicPath(pwa.id || startUrl, basePath),
    name: title,
    short_name: shortName,
    description: String(pwa.description || selected.description || ''),
    start_url: startUrl,
    scope: publicPath(pwa.scope || '/', basePath),
    display: String(pwa.display || 'standalone'),
    background_color: String(pwa.backgroundColor || '#000000'),
    theme_color: String(pwa.themeColor || selected.theme?.accent || '#111827'),
    orientation: String(pwa.orientation || 'landscape'),
    icons: icons.map(icon => ({
      src: publicPath(icon.src, basePath),
      sizes: String(icon.sizes || 'any'),
      ...(icon.type ? { type: String(icon.type) } : {}),
      ...(icon.purpose ? { purpose: String(icon.purpose) } : {})
    }))
  };
}

// This function is embedded verbatim in a standalone worker. Keep all runtime
// dependencies inside it. CACHE, SHELL, DIGESTS and SCOPE are emitted below.
function registerShellWorker(installed) {
  const latest = new Map();
  const writes = new Map();

  async function remember(key, network) {
    // Fetches may finish in reverse order. Discard superseded responses and
    // serialize puts already in progress without delaying the page response.
    const token = {};
    latest.set(key, token);
    try {
      const response = await network;
      if (latest.get(key) !== token || response.status !== 200 || response.redirected ||
          response.headers.get('X-Wasm-Install') === 'hit' ||
          /\bno-store\b/i.test(response.headers.get('cache-control') || '')) return;
      if (DIGESTS) {
        // A previous worker can still control a page during rollout. Never put
        // new bytes into that revision's cache, including during installation.
        const bytes = await response.clone().arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
        if (hex !== DIGESTS[key]) return;
      }
      if (latest.get(key) !== token) return;
      const write = (writes.get(key) || Promise.resolve()).then(async () => {
        const cache = await caches.open(CACHE);
        if (latest.get(key) === token) await cache.put(key, response);
      }).catch(() => {});
      writes.set(key, write);
      await write;
      if (writes.get(key) === write) writes.delete(key);
    } catch {
      // Offline, disabled storage and quota errors cannot block online play.
    } finally {
      if (latest.get(key) === token) latest.delete(key);
    }
  }

  self.addEventListener('install', event => {
    event.waitUntil(Promise.all(SHELL.map(key => remember(key, fetch(key, { cache: 'no-store' }))))
      .then(() => self.skipWaiting()));
  });

  self.addEventListener('activate', event => {
    event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key =>
      key.startsWith('wasm-game-shell-') && key.endsWith(SCOPE) && key !== CACHE
    ).map(key => caches.delete(key)))).catch(() => {}).then(() => self.clients.claim()));
  });

  self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.origin !== self.location.origin ||
        event.request.cache === 'only-if-cached') return;
    // A release can opt into a separate installer. It returns undefined for
    // every route outside the current game's versioned package.
    const local = installed?.(event, url);
    if (event.request.headers.has('range')) {
      if (local) event.respondWith(local.then(response => response || fetch(event.request)));
      return;
    }
    // Launcher game/media queries share the same document. Script queries can
    // designate different builds and must match their configured URL exactly.
    const key = url.pathname === SHELL[0] ? url.pathname : url.pathname + url.search;
    if (!SHELL.includes(key)) {
      if (local) event.respondWith(local.then(response => response || fetch(event.request)));
      return;
    }
    const network = local ? local.then(response => response || fetch(event.request, { cache: 'no-store' })) :
      fetch(event.request, { cache: 'no-store' });
    // Clone before handing the response to the page, which can consume its
    // body immediately even while an earlier cache write is still pending.
    event.waitUntil(remember(key, network.then(response => response.clone())));
    event.respondWith(network.catch(async () => {
      try {
        const cache = await caches.open(CACHE);
        return await cache.match(key) || Response.error();
      } catch {
        return Response.error();
      }
    }));
  });
}

const sharedFiles = ['wasm-game-framework.css', 'wasm-game-framework.js', 'wasm-game-bootstrap.js'];
const defaultShell = ['/', ...sharedFiles.map(file => '/shared-shell/' + file), '/wasm-game.json', '/game-adapter.js'];

// Custom hosts can still supply just a version and scope. An optional release
// revision invalidates a custom host's cache even at a fixed framework version.
function createServiceWorkerSource({ version, basePath = '/', revision = '', digests = null }) {
  basePath = normalizeBasePath(basePath);
  if (!version) throw new Error('The framework service worker requires a version.');
  const scopeTag = ':' + encodeURIComponent(basePath);
  const cacheName = 'wasm-game-shell-' + version + (revision ? '-' + encodeURIComponent(revision) : '') + scopeTag;
  const shell = digests ? Object.keys(digests) : defaultShell.map(resource => publicPath(resource, basePath));
  return [
    "'use strict';",
    'const CACHE = ' + JSON.stringify(cacheName) + ';',
    'const SHELL = ' + JSON.stringify(shell) + ';',
    'const DIGESTS = ' + JSON.stringify(digests) + ';',
    'const SCOPE = ' + JSON.stringify(scopeTag) + ';',
    '(' + registerShellWorker.toString() + ')();\n'
  ].join('\n');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readOptional(filename) {
  try {
    return await fs.readFile(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Hash the small, public shell for each worker update check. File sizes,
// timestamps and package versions alone do not uniquely identify bind mounts.
async function createSiteServiceWorkerSource({ version, siteRoot, shellRoot, basePath = '/', variant = 'suite', media = '' }) {
  basePath = normalizeBasePath(basePath);
  const manifest = await readOptional(path.join(siteRoot, 'wasm-game.json'));
  const config = manifest ? JSON.parse(manifest) : {};
  const index = await readOptional(path.join(manifest ? shellRoot : siteRoot, 'index.html'));
  const document = index && manifest ? publicDocument(index.toString(), basePath) : index;
  const files = new Map([[basePath, document]]);
  for (const file of sharedFiles) {
    files.set(publicPath('/shared-shell/' + file, basePath), await readOptional(path.join(shellRoot, file)));
  }
  files.set(publicPath('/wasm-game.json', basePath), manifest);
  const variants = !config.variants ? [config] :
    variant === 'suite' ? Object.values(config.variants) : [config.variants[variant]];
  for (const game of variants) {
    const adapter = game?.adapter || config.adapter || '/game-adapter.js';
    const url = publicPath(adapter, basePath).split('#')[0];
    if (!url.startsWith(basePath) || files.has(url)) continue;
    const relative = url.slice(basePath.length).split('?')[0];
    // Only local public adapter scripts are part of the shell.
    if (!/^(?:[\w.-]+\/)*[\w.-]+\.m?js$/.test(relative) || relative.split('/').includes('..')) continue;
    files.set(url, await readOptional(path.join(siteRoot, relative)));
  }
  const digests = Object.fromEntries(Array.from(files, ([key, bytes]) => [key, bytes === null ? null : sha256(bytes)]));
  const revision = sha256(JSON.stringify([variant, media, digests]));
  return createServiceWorkerSource({ version, basePath, revision, digests });
}

// Serve this at the usual <game>/service-worker.js URL on unified hosts. A
// worker controls exactly one prefix, even when many scopes share this script.
function createLibraryWorkerSource(packages, {
  sourceAdapterHashes = [], patchSourceAdapter, frameworkHashes = [], patchFramework
} = {}) {
  const { createInstallReader } = require('./install-worker');
  const { createOwnerReader } = require('./owner-pack');
  const releases = {};
  for (const row of packages) {
    if (!/^\/[a-z0-9-]+\/$/.test(row.path) || releases[row.path] ||
        !/^[a-f0-9]{64}$/.test(row.revision) || !/^[a-z0-9-]+$/.test(row.variant)) {
      throw Error('Invalid or repeated installed game scope.');
    }
    const assets = row.files.map(([name]) => name);
    if (assets.length !== new Set(assets).size || assets.some(name =>
        !/^(?:[\w-]+\/)*[\w-][\w.-]*\.[\w-]+$/.test(name) ||
        /^(?:auth|api|ws|owner|game-data|private|server)\/|^service-worker\.js$/.test(name))) {
      throw Error('Non-public game installation entry.');
    }
    const adapter = row.files.find(([name]) => name === 'game-adapter.js')?.[2];
    const framework = row.files.find(([name]) => name === 'shared-shell/wasm-game-framework.js')?.[2];
    const replaceFramework = frameworkHashes.includes(framework);
    if (replaceFramework && typeof patchFramework !== 'function') throw Error('Missing installed framework bridge.');
    const legacy = Boolean(row.source && sourceAdapterHashes.includes(adapter));
    if (legacy && typeof patchSourceAdapter !== 'function') throw Error('Missing legacy adapter bridge.');
    if (row.requestVariant !== undefined && (row.singlePolicy !== true ||
        typeof row.requestVariant !== 'string' || !/^[a-z0-9-]+$/.test(row.requestVariant)))
      throw Error('A request variant requires a single verified policy.');
    releases[row.path] = { revision: row.revision, variant: row.variant, source: row.source, legacy,
      ...(row.requestVariant ? { requestVariant: row.requestVariant } : {}),
      ...(row.singlePolicy === true ? { singlePolicy: true } : {}),
      ...(row.source ? { adapter } : {}), ...(replaceFramework ? { framework } : {}), assets };
  }
  return [
    "'use strict';",
    'const PATH = new URL(self.registration.scope).pathname;',
    'const RELEASE = ' + JSON.stringify(releases) + '[PATH];',
    'if (!RELEASE) throw Error("Unknown game scope");',
    'const SHELL = ' + JSON.stringify(defaultShell) + '.map(file => PATH + file.slice(1));',
    'const DIGESTS = null;',
    'const SCOPE = ":" + encodeURIComponent(PATH);',
    'const CACHE = "wasm-game-shell-" + RELEASE.revision + SCOPE;',
    'const reader = (' + createInstallReader.toString() + ')(PATH, RELEASE, ' +
      createOwnerReader.toString() + ', ' + (patchSourceAdapter?.toString() || 'null') +
      ', ' + (patchFramework?.toString() || 'null') + ');',
    '(' + registerShellWorker.toString() + ')(reader);'
  ].join('\n');
}

module.exports = { createPwaManifest, createServiceWorkerSource, createSiteServiceWorkerSource, createLibraryWorkerSource };
