'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createHash, webcrypto } = require('node:crypto');
const { createLibraryWorkerSource } = require('../server/pwa');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const origin = 'https://fixture.invalid';
const scope = '/fixture/';
const data = Buffer.from('abcdefghij');
const framework = 'shared-shell/wasm-game-framework.js';
const item = { path: scope, variant: 'variant', revision: sha('release'), source: true,
  files: ['runtime.wasm', framework, 'game-adapter.js'].map(name => [name, data.length, sha(data)]) };

function fixture(singlePolicy = false, requestVariant) {
  const listeners = {};
  const state = { revision: item.revision, access: true, requests: [], bytes: data };
  const metadata = { data: false, size: data.length, headers: { 'content-type': 'application/octet-stream' } };
  const files = new Map(item.files.map(([name]) => [name, metadata]));
  files.set('game-data/files/main?variant=variant', { ...metadata, data: true });
  files.set('game-data/media/entries/' + 'a'.repeat(32) + '/files/file-0?variant=variant', { ...metadata, data: true });
  files.set('owner/test.bin', { ...metadata, data: true });
  const value = (store, key) => {
    if (store === 'active' && key === scope) return { revision: state.revision, token: 'token' };
    if (key[0] !== 'token') return;
    if (store === 'files') return files.get(key[1]);
    if (store === 'chunks' && key[2] === 0 && state.bytes) return Uint8Array.from(state.bytes);
  };
  function success(result) {
    const op = { result };
    queueMicrotask(() => op.onsuccess());
    return op;
  }
  const db = { transaction: name => ({ objectStore: () => ({ get: key => success(value(name, key)) }) }) };
  const source = createLibraryWorkerSource([{ ...item, singlePolicy, requestVariant }], {
    frameworkHashes: [sha(data)], patchFramework: function (body) { return body + '-framework'; },
    sourceAdapterHashes: [sha(data)], patchSourceAdapter: function (body) { return body + '-source'; }
  });
  vm.runInNewContext(source, {
    self: { registration: { scope: origin + scope }, location: { origin },
      addEventListener: (name, fn) => { listeners[name] = fn; } },
    indexedDB: { open() { return success(db); } },
    crypto: webcrypto, URL, TextDecoder, Uint8Array, Response, ReadableStream, Headers, btoa,
    caches: { async open() { throw Error('disabled'); } },
    async fetch(input) {
      if (input === scope + 'auth/status') return Response.json({ required: !state.access, authenticated: state.access });
      state.requests.push(input.url);
      return new Response('network');
    }
  });
  const get = async (name, options) => {
    let response;
    const waits = [];
    listeners.fetch({
      request: new Request(new URL(name, origin + scope), options), clientId: 'client',
      waitUntil: p => waits.push(p), respondWith: p => { response = p; }
    });
    await Promise.all(waits);
    return response;
  };
  return { get, state };
}

test('generated worker serves only matched versions, direct variant keys and valid ranges', async () => {
  const { get, state } = fixture();
  assert.equal(await (await get('runtime.wasm?v=2')).text(), data.toString());
  assert.equal(await (await get('game-data/files/main?variant=variant')).text(), data.toString());
  assert.equal(await get('game-data/files/main?variant=other'), undefined);
  for (const [range, expected] of [['bytes=0-3', 'abcd'], ['bytes=5-', 'fghij'], ['bytes=-2', 'ij'], ['bytes=9-13', 'j']]) {
    const response = await get('owner/test.bin', { headers: { Range: range } });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), expected);
  }
  assert.equal((await get('runtime.wasm', { headers: { Range: 'bytes=10-11' } })).status, 416);
  assert.equal(await (await get('owner/test.bin?b64=1&range=1-3')).text(), btoa('bcd'));
  assert.deepEqual(state.requests, []);
  state.revision = sha('new');
  assert.equal(await (await get('runtime.wasm')).text(), 'network');
});

test('authorized scope excludes all dynamic requests and never reuses a restricted data response', async () => {
  const { get, state } = fixture();
  for (const name of ['/api/admin', '/fixture-other/runtime.wasm', 'auth/status', 'status', 'wake', 'ws',
    'game-data/status', 'game-data/setup/main', 'owner-index', 'owner/test.bin?token=secret', 'runtime.wasm?api=admin',
    'https://other.invalid/fixture/runtime.wasm']) assert.equal(await get(name), undefined, name);
  assert.equal(await get('runtime.wasm', { method: 'POST' }), undefined);
  assert.equal(await get('runtime.wasm', { headers: { Authorization: 'test' } }), undefined);
  assert.equal(await get('owner/test.bin', { credentials: 'omit' }), undefined);
  state.access = false;
  assert.equal(await (await get('owner/test.bin')).text(), 'network');
  assert.equal(await (await get('game-data/files/main?variant=variant')).text(), 'network');
});

test('runtime transforms require matching content digests and exact script paths', async () => {
  const { get, state } = fixture();
  assert.equal(await (await get(framework)).text(), 'abcdefghij-framework');
  assert.match(await (await get('game-adapter.js')).text(), /abcdefghij-source$/);
  assert.equal(await (await get('runtime.wasm')).text(), 'abcdefghij');
  state.bytes = Buffer.from('corruption');
  assert.equal(await (await get(framework)).text(), 'network');
  assert.equal(await (await get('game-adapter.js')).text(), 'network');
});

test('invalid or ambiguous library registrations fail when generating the worker', () => {
  assert.throws(() => createLibraryWorkerSource([item, item]), /scope/);
  for (const path of ['/', '/fixture', '/fixture/../', 'https://remote/'])
    assert.throws(() => createLibraryWorkerSource([{ ...item, path }]), /scope/);
  for (const path of ['../unknown.js', 'owner/index.json', 'private/main.js', 'auth/login.js', 'service-worker.js'])
    assert.throws(() => createLibraryWorkerSource([{ ...item, files: [[path, 1, sha('x')]] }]), /Non-public/);
});

test('only unambiguous single policies resolve queryless game data and media to their named install', async () => {
  for (const singlePolicy of [true, false]) {
    const { get, state } = fixture(singlePolicy);
    for (const name of ['game-data/files/main', 'game-data/media/entries/' + 'a'.repeat(32) + '/files/file-0']) {
      assert.equal(await (await get(name + '?variant=variant')).text(), data.toString());
      if (singlePolicy) {
        const result = await get(name);
        assert.equal(result.headers.get('X-Wasm-Install'), 'hit');
        assert.equal(await result.text(), data.toString());
        const slice = await get(name, { headers: { Range: 'bytes=1-3' } });
        assert.equal(await slice.text(), 'bcd');
      } else assert.equal(await get(name), undefined);
      for (const suffix of ['?variant=', '?variant=other', '?variant=variant&variant=other',
        '?variant=variant&token=x', '?variant=default', '?v=1']) {
        assert.equal(await get(name + suffix), undefined);
      }
    }
    assert.deepEqual(state.requests, []);
  }
});

test('an explicit single-policy manifest ID maps exact reads to the canonical installation', async () => {
  const { get, state } = fixture(true, 'variant-wasm');
  const name = 'game-data/files/main?variant=variant-wasm';
  const response = await get(name, { headers: { Range: 'bytes=3-6' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('X-Wasm-Install'), 'hit');
  assert.equal(await response.text(), 'defg');
  assert.equal(await get(name + '&variant=variant'), undefined);
  assert.equal(await get(name + '&token=x'), undefined);
  assert.equal(await get(name + '2'), undefined);
  assert.equal(await fixture(true).get(name), undefined);
  assert.deepEqual(state.requests, []);
  assert.throws(() => fixture(false, 'variant-wasm'), /single verified policy/);
  assert.throws(() => fixture(true, 'variant&token=x'), /single verified policy/);
});
