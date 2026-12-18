'use strict';

// Serialized into the scoped game worker by server/pwa.js. Never fetch a
// cached document, login, status, upload, server action or unknown path.
function createInstallReader(scope, release, createOwnerReader, patchSourceAdapter, patchFramework) {
  let pack;
  async function openPack(active) {
    if (pack?.token === active.token) return pack.file;
    if (!/^[0-9a-f-]{36}$/.test(active.token)) return;
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('wasm-install-' + active.token);
    const file = await handle.getFile();
    if (file.size !== active.ownerBytes) return;
    pack = { token: active.token, file };
    return file;
  }
  const allowed = new Set(release.assets);
  const authorizations = new Map();
  const pieceSize = 4 * 1024 * 1024;
  let opening;

  function database() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const op = indexedDB.open('wasm-game-install-v1', 1);
      op.onupgradeneeded = () => {
        for (const name of ['active', 'staging', 'files', 'chunks']) op.result.createObjectStore(name);
      };
      op.onsuccess = () => {
        op.result.onversionchange = () => { op.result.close(); opening = null; };
        resolve(op.result);
      };
      op.onerror = () => { opening = null; reject(op.error); };
    });
    return opening;
  }

  function read(db, store, key) {
    return new Promise((resolve, reject) => {
      const result = db.transaction(store).objectStore(store).get(key);
      result.onsuccess = () => resolve(result.result);
      result.onerror = () => reject(result.error);
    });
  }

  // The online game still owns authorization. Never make a cached download
  // available to a request from a different client, login or game variant.
  async function authorized(clientId) {
    const now = Date.now();
    const previous = authorizations.get(clientId);
    if (clientId && previous && previous.expires > now) return previous.value;
    const value = fetch(scope + 'auth/status', {
      cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error'
    }).then(async response => {
      if (!response.ok || response.redirected) return false;
      const status = await response.json();
      return status.required === false && status.authenticated === true;
    });
    if (clientId) {
      for (const [id, row] of authorizations) if (row.expires <= now) authorizations.delete(id);
      authorizations.set(clientId, { expires: now + 30000, value });
    }
    return value;
  }

  function classify(url) {
    if (!url.pathname.startsWith(scope)) return;
    const name = url.pathname.slice(scope.length);
    const args = url.searchParams;
    if (allowed.has(name) && (!url.search || /^\?v=[a-zA-Z0-9_.-]+$/.test(url.search))) {
      return { path: name, data: false };
    }
    if (/^game-data\/(?:files\/[a-z0-9._-]+|media\/entries\/[a-f0-9]{32}\/files\/[a-z0-9._-]+)$/.test(name)) {
      // The planner stores one canonical key per game. Bootstrap requests
      // no query only for a game with no variants in either pinned manifest.
      const suffix = '?variant=' + release.variant;
      const single = release.singlePolicy === true && (!url.search ||
        (release.requestVariant && url.search === '?variant=' + release.requestVariant));
      if (url.search === suffix || single)
        return { path: name + suffix, data: true };
      return;
    }
    if (scope === '/wolfet/' && /^(?:etmain|legacy)\/[a-z0-9_.-]+\.pk3$/.test(name) &&
        (!url.search || /^\?v=[a-zA-Z0-9_.-]+$/.test(url.search))) return { path: name, data: true };
    if (!release.source || !name.startsWith('owner/')) return;
    const seen = new Set();
    for (const [key] of args) {
      if (!['b64', 'range', 'rev', 'retry'].includes(key) || seen.has(key)) return;
      seen.add(key);
    }
    if ((args.has('retry') && !/^[12]$/.test(args.get('retry'))) ||
        (args.has('rev') && !/^[0-9a-f]{64}$/.test(args.get('rev')))) return;
    const path = name + (args.has('rev') ? '?rev=' + args.get('rev') : '');
    if (!args.has('b64') && !args.has('range')) return { path, data: true };
    if (args.get('b64') !== '1' || !/^\d+-\d+$/.test(args.get('range'))) return;
    return { path, data: true, base64: args.get('range') };
  }

  function bounds(range, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || !(match[1] || match[2])) return;
    const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const last = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (first > last || first >= size || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return;
    return { first, last };
  }

  async function serve(event, key) {
    const db = await database();
    const active = await read(db, 'active', scope);
    if (!active || active.revision !== release.revision) return;
    const file = await read(db, 'files', [active.token, key.path]);
    if (!file || file.data !== key.data) return;
    if (key.data && !await authorized(event.clientId)) return;
    const range = event.request.headers.get('range');
    if ((range && key.base64) || event.request.headers.has('if-range')) return;
    const size = file.size;
    const span = (range || key.base64) ? bounds(range || 'bytes=' + key.base64, size) : { first: 0, last: size - 1 };
    if (!span) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    const length = span.last - span.first + 1;
    const headers = new Headers(file.headers);
    headers.set('Content-Length', String(length));
    headers.set('Accept-Ranges', 'bytes');
    headers.set('X-Wasm-Install', 'hit');
    if (range) headers.set('Content-Range', 'bytes ' + span.first + '-' + span.last + '/' + size);
    let position = span.first;
    function part(index) { return read(db, 'chunks', [active.token, key.path, index]); }
    let packed;
    if (file.offset !== undefined) {
      if (!release.source || !key.path.startsWith('owner/') || file.offset < 0 || !Number.isSafeInteger(file.offset)) return;
      const disk = await openPack(active);
      if (!disk || file.offset + size > disk.size) return;
      packed = disk.slice(file.offset + span.first, file.offset + span.first + length);
    }
    let chunk = !packed && length ? await part(Math.floor(position / pieceSize)) : null;
    if (!packed && length && !chunk) return;
    const body = packed || new ReadableStream({
      async pull(controller) {
        if (position > span.last) return controller.close();
        const bytes = chunk || await part(Math.floor(position / pieceSize));
        if (!bytes) return controller.error(new Error('Installed file is incomplete.'));
        const offset = position % pieceSize;
        const n = Math.min(bytes.length - offset, span.last - position + 1);
        if (!(n > 0)) return controller.error(new Error('Invalid installed file length.'));
        controller.enqueue(bytes.subarray(offset, offset + n));
        position += n;
        chunk = null;
      }
    });
    const adapter = release.source && key.path === 'game-adapter.js';
    const framework = release.framework && key.path === 'shared-shell/wasm-game-framework.js';
    if ((adapter || framework) && !range) {
      // This compatibility transform only applies to the release's own
      // verified scripts and never to network responses or other scopes.
      const bytes = await new Response(body).arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      if (hex !== (framework ? release.framework : release.adapter)) return;
      const original = new TextDecoder().decode(bytes);
      const source = framework ? patchFramework(original) : release.legacy ? patchSourceAdapter(original) : original;
      const prelude = framework ? '' : 'globalThis.WasmGameInstall = (' + createOwnerReader.toString() + ')(' +
        JSON.stringify(scope) + ',' + JSON.stringify(release.revision) + ');\n';
      headers.delete('Content-Length');
      headers.delete('ETag');
      return new Response(prelude + source, { headers });
    }
    if (key.base64) {
      if (length > 1048576) return;
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      let input = '';
      for (let i = 0; i < bytes.length; i += 8192) input += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const encoded = btoa(input);
      headers.set('Content-Length', String(encoded.length));
      headers.set('Content-Type', 'text/plain; charset=us-ascii');
      headers.delete('ETag');
      return new Response(encoded, { headers });
    }
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  self.addEventListener('message', event => {
    if (event.data?.type === 'wasm-install-version' && event.ports[0]) {
      event.ports[0].postMessage({ scope, revision: release.revision });
    }
  });
  return function lookup(event, url) {
    if (url.pathname === scope || url.pathname === scope + 'auth/logout') authorizations.clear();
    if (event.request.headers.has('Authorization') || event.request.mode === 'navigate') return;
    const key = classify(url);
    if (!key || (key.data && event.request.credentials === 'omit')) return;
    // A damaged/missing database can never brick a direct game visit.
    return serve(event, key).catch(() => undefined);
  };
}

module.exports = { createInstallReader };
