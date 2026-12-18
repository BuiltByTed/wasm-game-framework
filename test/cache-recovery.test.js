'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { createDataCache } = require('../dist/wasm-game-framework.js');

// Separate request and transaction events so a successful request can still
// lose its write at commit time, as happens with IndexedDB quota failures.
function fixture(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  });
  const opens = [];
  const transactions = [];
  const indexedDB = {
    open() {
      const request = {};
      opens.push(request);
      return request;
    }
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB });
  function connect(open, stale = false) {
    const db = {
      closed: false,
      close() { this.closed = true; },
      transaction(name, mode) {
        assert.equal(name, 'files');
        if (this.closed || stale) throw new DOMException('connection closed', 'InvalidStateError');
        const request = {};
        const tx = { request, mode, objectStore: () => ({
          get: () => request, put: () => request, clear: () => request, delete: () => request
        }) };
        transactions.push(tx);
        return tx;
      }
    };
    open.result = db;
    open.onsuccess();
    return db;
  }
  return { cache: createDataCache({ namespace: 'cache-recovery' }), opens, transactions, connect };
}

test('quota failure rejects once without a stray request rejection', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const quota = new DOMException('storage full', 'QuotaExceededError');
  const failed = assert.rejects(cache.put('pak', 'sample'), error => error === quota);
  connect(opens[0]);
  await tick();
  const [tx] = transactions;
  tx.request.error = quota;
  tx.request.onerror();
  // A bubbling request error can reach tx.onerror before tx.error is set.
  tx.onerror();
  tx.error = quota;
  tx.onabort();
  await failed;
  await tick();
  assert.equal(transactions.length, 1);
});

test('a write waits for commit and can fail after request success', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const first = cache.put('pak', 'sample');
  connect(opens[0]);
  await tick();
  const [tx] = transactions;
  tx.request.onsuccess?.();
  let resolved = false;
  const result = first.then(() => { resolved = true; });
  await tick();
  assert.equal(resolved, false);
  tx.error = new Error('commit failed');
  tx.onabort();
  await assert.rejects(result, /commit failed/);
  const second = cache.put('pak', 'retry');
  await tick();
  transactions[1].request.onsuccess?.();
  transactions[1].oncomplete();
  assert.equal(await (await second).file.text(), 'retry');
  assert.equal(opens.length, 1, 'an aborted write need not close the connection');
});

test('validated data stays playable when over quota and a later cache hit skips loading', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const blob = new Blob(['ready']);
  const warnings = t.mock.method(console, 'warn', () => {});
  const pending = cache.getOrLoad({ key: 'pak', load: () => blob, validate: file => assert.equal(file, blob) });
  connect(opens[0]);
  await tick();
  const [read] = transactions;
  assert.equal(read.mode, 'readonly');
  read.request.onsuccess?.();
  read.oncomplete();
  await tick();
  const write = transactions[1];
  assert.equal(write.mode, 'readwrite');
  const quota = new DOMException('storage full', 'QuotaExceededError');
  write.request.error = quota;
  write.request.onerror();
  write.onabort();
  const fallback = await pending;
  assert.equal(fallback.file, blob);
  assert.equal(fallback.cached, false);
  assert.equal(fallback.storedAt, 0);
  assert.equal(warnings.mock.calls[0].arguments[1], quota);

  const cached = cache.getOrLoad({ key: 'pak', load: () => assert.fail('unexpected reload') });
  await tick();
  const hit = transactions[2];
  hit.request.result = { key: 'pak', version: '1', blob, metadata: { verified: true } };
  hit.request.onsuccess?.();
  hit.oncomplete();
  const restored = await cached;
  assert.equal(restored.cached, true);
  assert.equal(restored.metadata.verified, true);
  assert.equal(await restored.file.text(), 'ready');
});

test('concurrent calls share a failed open and subsequent calls can retry', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const failed = Promise.all([cache.get('pak'), cache.get('wad')].map(p => assert.rejects(p, /open failed/)));
  assert.equal(opens.length, 1);
  opens[0].error = new Error('open failed');
  opens[0].onerror();
  await failed;
  const retry = cache.get('pak');
  assert.equal(opens.length, 2);
  connect(opens[1]);
  await tick();
  transactions[0].request.onsuccess?.();
  transactions[0].oncomplete();
  assert.equal(await retry, null);
});

test('late blocked opens are closed and cannot invalidate a newer connection', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const blocked = assert.rejects(cache.clear(), /blocked/);
  opens[0].onblocked();
  await blocked;
  const retry = cache.remove('pak');
  assert.equal(opens.length, 2);
  const current = connect(opens[1]);
  const late = connect(opens[0]);
  assert.equal(late.closed, true);
  assert.equal(current.closed, false);
  await tick();
  transactions[0].request.onsuccess?.();
  transactions[0].oncomplete();
  await retry;
  current.onversionchange();
  assert.equal(current.closed, true);
  const next = cache.clear();
  const replacement = connect(opens[2]);
  await tick();
  transactions[1].request.onsuccess?.();
  transactions[1].oncomplete();
  await next;
  replacement.onclose();
  const last = cache.clear();
  connect(opens[3]);
  await tick();
  transactions[2].request.onsuccess?.();
  transactions[2].oncomplete();
  await last;
});

test('a closing connection retries only before a transaction starts, and only once', async t => {
  const { cache, opens, transactions, connect } = fixture(t);
  const failed = assert.rejects(cache.put('pak', 'sample'), { name: 'InvalidStateError' });
  connect(opens[0], true);
  await tick();
  assert.equal(opens.length, 2);
  connect(opens[1], true);
  await failed;
  assert.equal(opens.length, 2);
  assert.equal(transactions.length, 0);
});
