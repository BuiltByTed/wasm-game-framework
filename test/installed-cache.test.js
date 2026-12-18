'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDataCache } = require('../dist/wasm-game-framework');

test('memory-only owner caches validate and share in-flight data without touching persistent records', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => original ? Object.defineProperty(globalThis, 'indexedDB', original) : delete globalThis.indexedDB);
  const config = { namespace: 'install-fixture', version: 'one' };
  Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true });
  const before = createDataCache(config);
  await before.put('asset', new Blob(['other game session']));
  let reads = 0;
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get() { reads++; throw Error('unexpected database'); } });
  const options = { ...config, memoryOnly: true };
  const cache = createDataCache(options);
  assert.equal(await cache.get('asset'), null);
  let loads = 0;
  const load = () => cache.getOrLoad({
    key: 'asset', load: () => { loads++; return new File(['installed'], 'asset.dat'); },
    validate: async file => { assert.equal(await file.text(), 'installed'); }
  });
  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(first.file.name, 'asset.dat');
  assert.equal(second.file.size, 9);
  assert.equal((await load()).cached, true);
  assert.equal(loads, 1);
  assert.equal(await createDataCache(options).get('asset'), null);
  assert.deepEqual(await cache.persist(), { persisted: false, estimate: null });
  await cache.remove('asset');
  await assert.rejects(cache.getOrLoad({ key: 'asset', load: () => new Blob(['bad']),
    validate: () => { throw Error('invalid asset'); } }), /invalid asset/);
  assert.equal(await cache.get('asset'), null);
  await cache.clear();
  assert.equal(reads, 0);
  assert.equal(await (await before.get('asset')).file.text(), 'other game session');
  await before.clear();
});
