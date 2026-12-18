'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const { createServiceWorkerSource, createSiteServiceWorkerSource } = require('../server/pwa');

const origin = 'https://games.invalid';
const legacy = { version: '0.9.6' };
const cacheName = source => JSON.parse(source.match(/const CACHE = (.*);/)[1]);
const shell = source => JSON.parse(source.match(/const SHELL = (.*);/)[1]);

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// Run the generated worker in isolation. The mocked Cache Storage deliberately
// has no global match(). Only the current revision may be opened for reads.
function simulate(source) {
  const listeners = {};
  const state = {
    buckets: new Map(), network: async () => { throw new Error('offline'); },
    fetches: [], installed: false, claimed: false
  };
  const caches = {
    async open(name) {
      if (state.disabled) throw new Error('storage unavailable');
      if (!state.buckets.has(name)) state.buckets.set(name, new Map());
      const storage = state.buckets.get(name);
      return {
        async match(key) { return storage.get(key)?.clone(); },
        async put(key, response) {
          if (state.beforePut) await state.beforePut(key);
          if (state.quota) throw new Error('quota exceeded');
          storage.set(key, response);
        }
      };
    },
    async keys() { return Array.from(state.buckets.keys()); },
    async delete(key) { return state.buckets.delete(key); }
  };
  const self = {
    location: { origin },
    addEventListener(type, listener) { listeners[type] = listener; },
    skipWaiting() { state.installed = true; },
    clients: { claim() { state.claimed = true; } }
  };
  vm.runInNewContext(source, { self, caches, URL, Response, crypto: webcrypto,
    fetch(input, options) {
      assert.equal(options.cache, 'no-store');
      const url = new URL(input.url || input, origin);
      state.fetches.push(url.pathname + url.search);
      return state.network(url.pathname + url.search);
    }
  });
  state.fire = (type, resource, init) => {
    const pending = [];
    let response;
    listeners[type]({
      request: resource && new Request(new URL(resource, origin), init),
      waitUntil(promise) { pending.push(promise); },
      respondWith(promise) { response = promise; }
    });
    return { response, done: Promise.all(pending), tracked: pending.length };
  };
  state.read = async key => (await state.buckets.get(cacheName(source))?.get(key)?.clone().text());
  return state;
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pwa-shell-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const opts = { ...legacy, siteRoot: path.join(root, 'site'), shellRoot: path.join(root, 'shell'), basePath: '/games/' };
  await fs.mkdir(opts.shellRoot);
  await fs.mkdir(path.join(opts.siteRoot, 'adapters'), { recursive: true });
  const files = {
    'shell/index.html': '<head></head>',
    'shell/wasm-game-framework.css': 'css1',
    'shell/wasm-game-framework.js': 'fwk1',
    'shell/wasm-game-bootstrap.js': 'boot1',
    'site/wasm-game.json': JSON.stringify({ title: 'Test1', variants: {
      a: { adapter: '/adapters/master.js?v=3' }, b: { adapter: '/games/adapters/master.js?v=3' },
      c: { adapter: '/adapters/other.js' }, d: {}, e: { adapter: 'https://cdn.invalid/external.js' }
    } }),
    'site/game-adapter.js': 'default1',
    'site/adapters/master.js': 'master1',
    'site/adapters/other.js': 'other1'
  };
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(root, name), bytes);
  return { root, opts, files };
}

test('custom hosts remain compatible and can provide an explicit release revision', () => {
  assert.equal(cacheName(createServiceWorkerSource(legacy)), 'wasm-game-shell-0.9.6:%2F');
  const opts = { ...legacy, basePath: '/wolfet', revision: 'r12' };
  assert.equal(cacheName(createServiceWorkerSource(opts)), 'wasm-game-shell-0.9.6-r12:%2Fwolfet%2F');
  assert.throws(() => createServiceWorkerSource({}), /requires a version/);
});

test('a site revision covers deployed bytes, adapter aliases and settings independent of mtime', async t => {
  const { root, opts, files } = await fixture(t);
  const initial = await createSiteServiceWorkerSource(opts);
  assert.match(cacheName(initial), /^wasm-game-shell-0\.9\.6-[a-f0-9]{64}:%2Fgames%2F$/);
  assert.deepEqual(shell(initial).slice(5), [
    '/games/adapters/master.js?v=3', '/games/adapters/other.js', '/games/game-adapter.js'
  ]);
  for (const [name, bytes] of Object.entries(files)) {
    const filename = path.join(root, name);
    const stat = await fs.stat(filename);
    await fs.writeFile(filename, bytes.replace('1', '2').replace('<head>', '<HEAD>'));
    await fs.utimes(filename, stat.atime, stat.mtime);
    assert.notEqual(cacheName(await createSiteServiceWorkerSource(opts)), cacheName(initial), name);
    await fs.writeFile(filename, bytes);
  }
  await fs.writeFile(path.join(opts.siteRoot, 'engine.wasm'), 'unrelated');
  assert.equal(await createSiteServiceWorkerSource(opts), initial);
  const a = await createSiteServiceWorkerSource({ ...opts, variant: 'a' });
  const b = await createSiteServiceWorkerSource({ ...opts, variant: 'b' });
  assert.deepEqual(shell(a).slice(5), ['/games/adapters/master.js?v=3']);
  assert.notEqual(cacheName(a), cacheName(b));
  assert.notEqual(cacheName(a), cacheName(await createSiteServiceWorkerSource({ ...opts, variant: 'a', media: 'a'.repeat(32) })));
});

test('activation and fallback are restricted to the exact scope and revision', async () => {
  const source = createServiceWorkerSource({ ...legacy, basePath: '/doom', revision: 'new' });
  const host = simulate(source);
  const key = '/doom/game-adapter.js';
  const stale = 'wasm-game-shell-0.9.5:%2Fdoom%2F';
  const other = ['wasm-game-shell-0.9.6', 'wasm-game-shell-0.9.6:%2Fdoom2%2F', 'desktop:%2Fdoom%2F'];
  for (const name of [...other, stale]) host.buckets.set(name, new Map([[key, new Response('wrong')]]));
  await host.fire('activate').done;
  assert.equal(host.claimed, true);
  assert.deepEqual([...host.buckets.keys()], other);
  assert.equal((await host.fire('fetch', key).response).type, 'error');
  host.network = async () => new Response('current');
  await host.fire('fetch', key).done;
  host.network = async () => { throw new Error('offline'); };
  assert.equal(await (await host.fire('fetch', key).response).text(), 'current');
});

test('installation pins only verified bytes and a later rollout cannot pollute an older worker', async t => {
  const { opts, files } = await fixture(t);
  const source = await createSiteServiceWorkerSource(opts);
  const host = simulate(source);
  host.network = async key => {
    if (key === '/games/') return new Response('<head>\n  <base href="/games/"></head>');
    const file = key.replace('/games/shared-shell/', 'shell/').replace('/games/', 'site/').split('?')[0];
    return new Response(files[file]);
  };
  await host.fire('install').done;
  assert.equal(host.installed, true);
  assert.deepEqual(host.fetches, shell(source));
  const key = '/games/adapters/master.js?v=3';
  assert.equal(await host.read(key), 'master1');
  assert.equal(await host.read('/games/'), '<head>\n  <base href="/games/"></head>');
  host.network = async () => new Response('master2');
  const online = host.fire('fetch', key);
  assert.equal(await (await online.response).text(), 'master2');
  await online.done;
  assert.equal(await host.read(key), 'master1');
  host.network = async () => { throw new Error('offline'); };
  const cached = host.fire('fetch', '/games/?game=b&media=example');
  assert.equal(await (await cached.response).text(), await host.read('/games/'));
  assert.equal(host.fire('fetch', '/games/adapters/master.js?v=4').response, undefined);
});

test('out-of-order fetches and slow puts cannot overwrite a newer response or delay the network', async () => {
  const host = simulate(createServiceWorkerSource(legacy));
  const key = '/game-adapter.js';
  const older = deferred();
  host.network = () => older.promise;
  const first = host.fire('fetch', key);
  host.network = async () => new Response('second');
  const second = host.fire('fetch', key);
  await second.done;
  older.resolve(new Response('first'));
  await first.done;
  assert.equal(await host.read(key), 'second');
  const started = deferred(), release = deferred();
  host.beforePut = () => { started.resolve(); return release.promise; };
  host.network = async () => new Response('third');
  const third = host.fire('fetch', key);
  await started.promise;
  assert.equal(third.tracked, 1);
  assert.equal(await (await third.response).text(), 'third');
  host.network = async () => new Response('fourth');
  const fourth = host.fire('fetch', key);
  assert.equal(await (await fourth.response).text(), 'fourth');
  release.resolve();
  await Promise.all([third.done, fourth.done]);
  assert.equal(await host.read(key), 'fourth');
});

test('only complete public shell GETs enter the cache and cache failures do not block the network', async () => {
  const host = simulate(createServiceWorkerSource(legacy));
  const key = '/game-adapter.js';
  for (const other of ['/game-data/files/test', '/engine.wasm', '/auth/status', '/app.webmanifest',
    '/wasm-game-config.js', '/service-worker.js', 'https://other.invalid/game-adapter.js']) {
    assert.equal(host.fire('fetch', other).response, undefined);
  }
  for (const init of [{ method: 'HEAD' }, { method: 'POST' }, { headers: { Range: 'bytes=0-2' } }]) {
    assert.equal(host.fire('fetch', key, init).response, undefined);
  }
  host.network = async () => new Response('good');
  await host.fire('fetch', key).done;
  for (const init of [{ status: 206 }, { status: 404 }, { headers: { 'Cache-Control': 'no-store' } }]) {
    host.network = async () => new Response('uncacheable', init);
    const online = host.fire('fetch', key);
    assert.equal(await (await online.response).text(), 'uncacheable');
    await online.done;
    assert.equal(await host.read(key), 'good');
  }
  for (const failure of ['quota', 'disabled']) {
    host[failure] = true;
    host.network = async () => new Response('online');
    const online = host.fire('fetch', key);
    assert.equal(await (await online.response).text(), 'online');
    await online.done;
    assert.equal(await host.read(key), 'good');
  }
  host.network = async () => { throw new Error('offline'); };
  assert.equal((await host.fire('fetch', key).response).type, 'error');
});
