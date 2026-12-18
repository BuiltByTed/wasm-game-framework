'use strict';

// Embedded in a verified Source adapter by the scoped installation worker.
// Chrome bypasses service workers for synchronous main-thread XHR. Keep a
// disk-backed File and only the directory in memory, even for 8 GiB installs.
function createOwnerReader(scope, revision) {
  let index;
  let file;
  function request(op) {
    return new Promise((resolve, reject) => {
      op.onsuccess = () => resolve(op.result);
      op.onerror = () => reject(op.error);
    });
  }
  async function openOwnerPack() {
    index = file = null;
    let db;
    try {
      if (!location.pathname.startsWith(scope)) return null;
      const response = await fetch(scope + 'auth/status', { cache: 'no-store', mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) return null;
      const status = await response.json();
      if (status.required !== false || status.authenticated !== true) return null;
      db = await request(indexedDB.open('wasm-game-install-v1', 1));
      const active = await request(db.transaction('active').objectStore('active').get(scope));
      if (!active || active.revision !== revision || !active.ownerBytes || !/^[0-9a-f-]{36}$/.test(active.token)) return null;
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle('wasm-install-' + active.token);
      const blob = await handle.getFile();
      if (blob.size !== active.ownerBytes) return null;
      const range = IDBKeyRange.bound([active.token], [active.token, []], false, true);
      const records = await request(db.transaction('files').objectStore('files').getAll(range));
      const entries = new Map();
      for (const row of records) {
        if (row.offset === undefined) continue;
        if (!Number.isSafeInteger(row.offset) || row.offset < 0 || !Number.isSafeInteger(row.size) ||
            row.size < 0 || row.offset + row.size > blob.size || !row.path.startsWith('owner/')) return null;
        entries.set(scope + row.path, { offset: row.offset, size: row.size });
      }
      if (entries.size !== active.ownerCount) return null;
      index = entries;
      file = blob;
      return entries.size;
    } catch (_) { return null; }
    finally { db?.close(); }
  }
  function readOwnerRange(path, first, last) {
    if (!file || !index || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 0 || last < first || last - first >= 1048576) return null;
    let objectUrl;
    try {
      const url = new URL(path, location.href);
      if (url.origin !== location.origin || url.hash) return null;
      const row = index.get(url.pathname + url.search);
      if (!row || last >= row.size) return null;
      // An ASCII sentinel prevents BOM sniffing from treating binary data as
      // UTF-8/UTF-16. x-user-defined preserves every low byte in responseText.
      const slice = file.slice(row.offset + first, row.offset + last + 1);
      objectUrl = URL.createObjectURL(new Blob(['X', slice], { type: 'text/plain; charset=x-user-defined' }));
      const xhr = new XMLHttpRequest();
      xhr.open('GET', objectUrl, false);
      xhr.overrideMimeType('text/plain; charset=x-user-defined');
      xhr.send();
      const text = xhr.responseText;
      if (xhr.status !== 200 || text[0] !== 'X' || text.length !== last - first + 2) return null;
      const result = new Uint8Array(last - first + 1);
      for (let i = 0; i < result.length; ++i) result[i] = text.charCodeAt(i + 1) & 255;
      return result;
    } catch (_) { return null; }
    finally { if (objectUrl) URL.revokeObjectURL(objectUrl); }
  }
  return Object.freeze({ openOwnerPack, readOwnerRange });
}

module.exports = { createOwnerReader };
