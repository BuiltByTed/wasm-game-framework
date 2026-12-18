'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { createContainerDataClient, createOwnerDataSet } = require('../dist/wasm-game-framework.js');

const contents = 'MEDIA-ok';
const name = 'fixture.bin';
const id = 'b'.repeat(32);
const retryDelays = [250, 750];
const networkError = () => new DOMException('stream interrupted', 'NetworkError');
let namespaceId = 0;

// Use the public client and its real memory cache and validators. Every fixture
// owns a namespace so a previous successful request cannot mask a missing GET.
function fixture(t, kind, transfer, options = {}) {
  const media = kind === 'media';
  const namespace = 'transfer-retry-' + ++namespaceId;
  const file = { id: 'file-0', name, size: contents.length };
  const files = [file, ...(options.siblings || [])];
  const totalSize = files.reduce((sum, item) => sum + item.size, 0);
  const entry = { id, label: 'Transfer', totalSize, fileCount: files.length };
  if (Object.hasOwn(options, 'descriptorSize')) file.size = options.descriptorSize;
  const fixed = { key: 'fixture', name, size: contents.length, valid: true };
  const validator = {
    module: '/data-validator.mjs', export: 'validateMediaFixture', version: 'fixture-v1',
    policy: { primary: name, signature: 'MEDIA' }, maxReadBytes: 16, maxTotalReadBytes: 16
  };
  const globals = {
    location: new URL('https://fixture.invalid/park/'),
    WASM_GAME_BASE_PATH: '/park/',
    indexedDB: undefined,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: {} // Omit optional storage durability so only transfer timers are observed.
  };
  if (options.legacyError) globals.Error = class extends Error {
    constructor(message) { super(message); } // Ignore ES2022 Error options.
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }

  const delays = [], downloads = [], metadata = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    delays.push(ms);
    if (files.length === 1) assert.equal(downloads.length, delays.length, 'delay must precede its next GET');
    assert.ok(delays.length <= 2, 'more than two retry delays');
    // Let siblings finish processing responses before the next retry tick.
    setImmediate(() => { options.onWait?.(); fn(...args); });
    return { unref() {} };
  });
  const detail = '/park/game-data/media/entries/' + id;
  const endpoints = media ? files.map(item => detail + '/files/' + item.id) : ['/park/game-data/files/fixture'];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, globals.location.origin);
    assert.equal(url.searchParams.get('variant'), 'park');
    assert.equal(init.method || 'GET', 'GET');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.credentials, 'same-origin');
    if (url.pathname === '/park/game-data/status') {
      metadata.push('status');
      if (options.statusError) throw options.statusError;
      options.onStatus?.();
      return Response.json({ ready: true, configured: true, files: [fixed],
        mediaLibrary: { configured: true, ready: true, namespace, minimumEntries: 1, entries: [entry],
          limits: { maxBrowserCacheBytes: 512 } }
      });
    }
    if (media && url.pathname === detail) {
      metadata.push('detail');
      if (options.detailError) throw options.detailError;
      return Response.json({ ...entry, primary: name, validator, cacheVersion: '1', files });
    }
    assert.ok(endpoints.includes(url.pathname), 'unexpected file URL ' + url.pathname);
    downloads.push(init);
    assert.ok(downloads.length <= 3, 'unexpected additional file request');
    return transfer(downloads.length, init, url.pathname);
  });

  const client = createContainerDataClient({ variant: 'park' });
  const dataSet = media ? null : createOwnerDataSet({
    namespace, files: [{ ...fixed, magic: 'MEDIA', validate: options.validate }]
  });
  const validationOptions = { loadModule: () => import('./fixtures/data-validator.mjs') };
  const load = request => media ? client.media.load(id, { validationOptions, ...request }) :
    client.load(dataSet, request);
  return { load, downloads, delays, metadata };
}

function response(stage, error, text = contents, length = text.length, encoding) {
  if (stage === 'fetch' && error) throw error;
  const headers = new Headers({ 'content-type': 'application/octet-stream' });
  if (length != null) headers.set('content-length', String(length));
  if (encoding) headers.set('content-encoding', encoding);
  if (stage === 'blob') return {
    ok: true, headers, body: null,
    async blob() {
      if (error) throw error;
      return new Blob([text], { type: headers.get('content-type') });
    }
  };
  if (!error) return new Response(text, { headers });
  return interruptedStream(headers, error, new Uint8Array([0, 1]));
}

function interruptedStream(headers, error, prefix) {
  // The first read completes. An interrupted prefix must never be appended to
  // the next attempt or persisted as if it were a complete file.
  let started = false;
  const reader = {
    async read() {
      if (started) throw error;
      started = true;
      return { done: false, value: prefix };
    },
    async cancel() {},
    releaseLock() {}
  };
  return { ok: true, headers, body: { getReader: () => reader } };
}

for (const kind of ['fixed', 'media']) {
  for (const stage of ['fetch', 'read', 'blob']) {
    test(`${kind} retries TypeError and NetworkError from ${stage} and caches only the completed file`, async t => {
      const errors = [new TypeError('interrupted'), networkError()];
      const { load, downloads, delays, metadata } = fixture(t, kind,
        attempt => response(stage, errors[attempt - 1]));
      const received = [];
      const { signal } = new AbortController();
      const result = await load({ signal, onProgress(step) {
        if (step.phase === (kind === 'media' ? 'downloading-media' : 'downloading')) received.push(step.received);
      } });
      assert.deepEqual(delays, retryDelays);
      assert.equal(downloads.length, 3);
      assert.ok(downloads.every(init => init.signal === signal));
      assert.deepEqual(metadata, kind === 'media' ? ['status', 'detail'] : ['status']);
      if (stage === 'read') assert.deepEqual(received, [2, 2, contents.length]);
      assert.equal(result.entries[0].file.name, name);
      assert.equal(await result.entries[0].file.text(), contents);
      const restored = await load();
      assert.equal(restored.entries[0].cached, true);
      assert.equal(downloads.length, 3);
    });

    test(`${kind} does not retry an AbortError during ${stage}`, async t => {
      const aborted = new DOMException('cancelled', 'AbortError');
      const { load, downloads, delays } = fixture(t, kind, () => response(stage, aborted));
      await assert.rejects(load(), error => error === aborted);
      assert.equal(downloads.length, 1);
      assert.deepEqual(delays, []);
    });
  }

  test(`${kind} propagates the third transport failure without a fourth attempt`, async t => {
    const last = networkError();
    const { load, downloads, delays } = fixture(t, kind, attempt => {
      throw attempt === 3 ? last : new TypeError('failed GET');
    });
    await assert.rejects(load(), error => error === last);
    assert.equal(downloads.length, 3);
    assert.deepEqual(delays, retryDelays);
  });

  test(`${kind} preserves the final exception on engines without Error cause support`, async t => {
    const last = new TypeError('connection lost');
    const { load, downloads, delays } = fixture(t, kind, attempt => {
      throw attempt === 3 ? last : networkError();
    }, { legacyError: true });
    await assert.rejects(load(), error => error === last);
    assert.equal(downloads.length, 3);
    assert.deepEqual(delays, retryDelays);
  });

  test(`${kind} cancellation during backoff prevents any further file GET`, async t => {
    const abort = new AbortController();
    const { load, downloads, delays } = fixture(t, kind, () => { throw networkError(); },
      { onWait: () => abort.abort() });
    await assert.rejects(load({ signal: abort.signal }), { name: 'AbortError' });
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, [250]);
  });

  test(`${kind} reports AbortError for a legacy signal without a reason during backoff`, async t => {
    const abort = new AbortController();
    Object.defineProperty(abort.signal, 'reason', { value: undefined });
    const { load, downloads, delays } = fixture(t, kind, () => { throw networkError(); },
      { onWait: () => abort.abort() });
    await assert.rejects(load({ signal: abort.signal }), { name: 'AbortError' });
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, [250]);
  });

  test(`${kind} does not retry a TypeError after the signal was aborted`, async t => {
    const abort = new AbortController();
    const error = new TypeError('cancelled transfer');
    const { load, downloads, delays } = fixture(t, kind, () => { abort.abort(); throw error; });
    await assert.rejects(load({ signal: abort.signal }), reason => reason === error || reason === abort.signal.reason);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} skips metadata and files when the request is already aborted`, async t => {
    const { load, downloads, delays, metadata } = fixture(t, kind, () => response('fetch'));
    await assert.rejects(load({ signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.deepEqual(metadata, []);
    assert.equal(downloads.length, 0);
    assert.deepEqual(delays, []);
  });

  test(`${kind} abort during status lookup prevents further requests`, async t => {
    const abort = new AbortController();
    const reason = new Error('left the launcher');
    const { load, downloads, delays, metadata } = fixture(t, kind, () => assert.fail(),
      { onStatus: () => abort.abort(reason) });
    await assert.rejects(load({ signal: abort.signal }), error => error === reason);
    assert.deepEqual(metadata, ['status']);
    assert.equal(downloads.length, 0);
    assert.deepEqual(delays, []);
  });

  test(`${kind} stops after an HTTP failure even after an earlier network error`, async t => {
    const { load, downloads, delays } = fixture(t, kind, attempt => {
      if (attempt === 1) throw networkError();
      return new Response('not available', { status: 503 });
    });
    await assert.rejects(load(), /HTTP 503/);
    assert.equal(downloads.length, 2);
    assert.deepEqual(delays, [250]);
  });

  test(`${kind} never retries exceptions thrown by progress callbacks`, async t => {
    const failure = new TypeError('callback failed');
    const { load, downloads, delays } = fixture(t, kind, () => response('read'));
    await assert.rejects(load({ onProgress(step) {
      if (step.phase === (kind === 'media' ? 'downloading-media' : 'downloading')) throw failure;
    } }), error => error === failure);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} cancels and releases a partial stream on abort without another read`, async t => {
    const abort = new AbortController();
    const source = response('read', new TypeError('interrupted'));
    const reader = source.body.getReader();
    const reads = t.mock.method(reader, 'read');
    const cancelled = t.mock.method(reader, 'cancel');
    const released = t.mock.method(reader, 'releaseLock');
    const { load, downloads, delays } = fixture(t, kind, () => source);
    await assert.rejects(load({ signal: abort.signal, onProgress(step) {
      if (step.received) abort.abort();
    } }), { name: 'AbortError' });
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(cancelled.mock.callCount(), 1);
    assert.equal(released.mock.callCount(), 1);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} preserves an explicit null abort reason from the progress callback`, async t => {
    const abort = new AbortController();
    const { load, downloads, delays } = fixture(t, kind, () => response('read', networkError()));
    await assert.rejects(load({ signal: abort.signal, onProgress(step) {
      if (step.received) abort.abort(null);
    } }), reason => reason === null);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} suppresses stale progress when a read completes after cancellation`, async t => {
    const abort = new AbortController();
    const source = response('read', networkError());
    const reader = source.body.getReader();
    const read = reader.read;
    reader.read = async () => {
      abort.abort('cancelled');
      return read();
    };
    const { load, downloads, delays } = fixture(t, kind, () => source);
    const received = [];
    await assert.rejects(load({ signal: abort.signal, onProgress(step) {
      if (step.received) received.push(step.received);
    } }), reason => reason === 'cancelled');
    assert.deepEqual(received, []);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} does not retry an unrelated body failure`, async t => {
    const failure = new RangeError('size limit');
    const { load, downloads, delays } = fixture(t, kind, () => response('blob', failure));
    await assert.rejects(load(), reason => reason === failure);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} rejects invalid signatures without retrying a completed file`, async t => {
    const { load, downloads, delays } = fixture(t, kind, () => response('read', null, 'WRONG-ok'));
    await assert.rejects(load(), /signature/i);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`${kind} does not retry metadata failures`, async t => {
    const error = networkError();
    const { load, downloads, delays, metadata } = fixture(t, kind, () => assert.fail(),
      kind === 'media' ? { detailError: error } : { statusError: error });
    await assert.rejects(load(), reason => reason === error);
    assert.equal(downloads.length, 0);
    assert.deepEqual(metadata, kind === 'media' ? ['status','detail'] : ['status']);
    assert.deepEqual(delays, []);
  });
}

for (const cancelled of ['initiator', 'subscriber', 'neither']) {
  test(`overlapping fixed loads share a GET and cancel independently when ${cancelled} cancels`, async t => {
    const abort = new AbortController();
    const reason = new DOMException('caller stopped', 'AbortError');
    let release;
    const { load, downloads, delays } = fixture(t, 'fixed', async (attempt, init) => {
      if (attempt === 1) await new Promise((resolve, reject) => {
        release = resolve;
        init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
      return response('read');
    });
    const callers = ['initiator', 'subscriber'];
    const first = load(cancelled === 'initiator' ? { signal: abort.signal } : {});
    await tick();
    const second = load(cancelled === 'subscriber' ? { signal: abort.signal } : {});
    const outcomes = Promise.allSettled([first, second]);
    await tick();
    assert.equal(downloads.length, 1, 'second caller should join the pending download');
    if (cancelled !== 'neither') abort.abort(reason);
    release();
    const results = await outcomes;
    for (const [index, result] of results.entries()) {
      if (callers[index] === cancelled) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason, reason);
      } else {
        assert.equal(result.status, 'fulfilled');
        assert.equal(await result.value.entries[0].file.text(), contents);
      }
    }
    assert.equal(downloads.length, cancelled === 'initiator' ? 2 : 1);
    assert.deepEqual(delays, []);
  });
}

test('media retries truncated streams and blob fallbacks against the exact descriptor size', async t => {
  const { load, downloads, delays } = fixture(t, 'media', attempt =>
    response(attempt === 1 ? 'read' : 'blob', null, attempt === 3 ? contents : 'MED'));
  const result = await load();
  assert.equal(await result.entries[0].file.text(), contents);
  assert.deepEqual(delays, retryDelays);
  assert.equal(downloads.length, 3);
});

test('media rejects repeated truncation after three attempts', async t => {
  const { load, downloads, delays } = fixture(t, 'media', () => response('blob', null, 'MEDIA'));
  await assert.rejects(load(), /truncated/i);
  assert.deepEqual(delays, retryDelays);
  assert.equal(downloads.length, 3);
});

test('oversized media does not qualify as truncated', async t => {
  const { load, downloads, delays } = fixture(t, 'media', () => response('read', null, contents + '!'));
  await assert.rejects(load());
  assert.equal(downloads.length, 1);
  assert.deepEqual(delays, []);
});

test('oversized media fails and releases the reader before a subsequent transport fault', async t => {
  const source = interruptedStream(new Headers(), new TypeError('later transport failure'),
    new TextEncoder().encode(contents + '!'));
  const reader = source.body.getReader();
  const reads = t.mock.method(reader, 'read');
  const cancelled = t.mock.method(reader, 'cancel');
  const released = t.mock.method(reader, 'releaseLock');
  const { load, downloads, delays } = fixture(t, 'media', () => source);
  await assert.rejects(load(), /exceed/i);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(cancelled.mock.callCount(), 1);
  assert.equal(released.mock.callCount(), 1);
  assert.equal(downloads.length, 1);
  assert.deepEqual(delays, []);
});

test('fatal media HTTP failure stops a sibling waiting to retry and prevents queued GETs', async t => {
  const siblings = [1, 2].map(index => ({ id: 'file-' + index, name: index + '.bin', size: contents.length }));
  const requested = [];
  const { load, delays } = fixture(t, 'media', (attempt, init, path) => {
    const fileId = path.split('/').pop();
    requested.push(fileId);
    if (fileId === 'file-0') throw networkError();
    return new Response(null, { status: 404 });
  }, { siblings });
  await assert.rejects(load({ concurrency: 2 }), /HTTP 404/);
  assert.deepEqual(requested.sort(), ['file-0', 'file-1']);
  assert.deepEqual(delays, [250]);
});

test('abort during media validation prevents selecting the entry', async t => {
  const abort = new AbortController();
  const { load, downloads, delays } = fixture(t, 'media', () => response('read'));
  const selected = t.mock.method(globalThis.localStorage, 'setItem');
  await assert.rejects(load({ signal: abort.signal, validationOptions: {
    loadModule() {
      abort.abort('validation cancelled');
      return import('./fixtures/data-validator.mjs');
    }
  } }), reason => reason === 'validation cancelled');
  assert.equal(selected.mock.callCount(), 0);
  assert.equal(downloads.length, 1);
  assert.deepEqual(delays, []);
});

test('fixed size mismatch after receiving the advertised five bytes is a validation failure', async t => {
  const { load, downloads, delays } = fixture(t, 'fixed', () => response('read', null, 'MEDIA', 5));
  await assert.rejects(load(), /expected 8/);
  assert.equal(downloads.length, 1);
  assert.deepEqual(delays, []);
});

test('TypeError from the owner validator is not treated as a transport failure', async t => {
  const failure = new TypeError('owner policy failed');
  const { load, downloads, delays } = fixture(t, 'fixed', () => response('read'),
    { validate() { throw failure; } });
  await assert.rejects(load(), error => error === failure);
  assert.equal(downloads.length, 1);
  assert.deepEqual(delays, []);
});

for (const descriptorSize of [undefined, '8', 8.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
  test(`media descriptor with invalid size ${JSON.stringify(descriptorSize)} is not a truncated download`, async t => {
    const { load, downloads, delays } = fixture(t, 'media', () => response('read'), { descriptorSize });
    await assert.rejects(load(), /invalid file size/i);
    assert.equal(downloads.length, 0);
    assert.deepEqual(delays, []);
  });
}

test('fixed unencoded Content-Length shortfalls retry across stream and blob paths', async t => {
  const { load, downloads, delays } = fixture(t, 'fixed', attempt =>
    response(attempt === 1 ? 'read' : 'blob', null, attempt === 3 ? contents : 'MEDIA', 8));
  const result = await load();
  assert.equal(await result.entries[0].file.text(), contents);
  assert.deepEqual(delays, retryDelays);
  assert.equal(downloads.length, 3);
});

test('fixed network errors and unencoded truncation share a three-attempt budget', async t => {
  const { load, downloads, delays } = fixture(t, 'fixed', attempt =>
    response('read', attempt === 1 ? networkError() : null, 'MEDIA', 8));
  await assert.rejects(load(), /truncated/i);
  assert.equal(downloads.length, 3);
  assert.deepEqual(delays, retryDelays);
});

for (const [length, encoding] of [[4, 'br'], [20, 'gzip']]) {
  test(`fixed decoded ${encoding} payload ignores the encoded length of ${length} bytes`, async t => {
    const { load, downloads, delays } = fixture(t, 'fixed', () => response('read', null, contents, length, encoding));
    const result = await load();
    assert.equal(await result.entries[0].file.text(), contents);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });
}

for (const [label, length, encoding] of [['compressed', 8, 'gzip'], ['missing Content-Length', null]]) {
  test(`fixed ${label} responses use file validation without inferring truncation`, async t => {
    const { load, downloads, delays } = fixture(t, 'fixed', () => response('read', null, 'MEDIA', length, encoding));
    await assert.rejects(load(), /expected 8/);
    assert.equal(downloads.length, 1);
    assert.deepEqual(delays, []);
  });

  test(`fixed ${label} transfers still retry body read failures`, async t => {
    const { load, downloads, delays } = fixture(t, 'fixed', attempt =>
      response('read', attempt === 1 ? networkError() : null, contents, length, encoding));
    const result = await load();
    assert.equal(await result.entries[0].file.text(), contents);
    assert.equal(downloads.length, 2);
    assert.deepEqual(delays, [250]);
  });
}
