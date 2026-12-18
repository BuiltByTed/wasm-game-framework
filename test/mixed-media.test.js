'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createContainerDataClient } = require('../dist/wasm-game-framework.js');

// Model the two independent checks returned by static-server's deploymentStatus.
// Like a console with a firmware prerequisite, both stages must pass to play.
function fixture(t, { media = true } = {}) {
  const fields = {
    '[data-shell-provisioning]': {},
    '[data-shell-data-ready]': {},
    '[data-shell-setup-token-field]': {}
  };
  const document = {
    documentElement: { dataset: {} },
    querySelectorAll: selector => [fields[selector]]
  };
  const installed = { firmware: false, extra: false };
  const entries = [];
  const uploads = [];
  const discId = 'a'.repeat(32);
  let statusChecks = 0;
  const location = new URL('https://fixture.invalid/');
  const window = { dispatchEvent() {} };
  const localStorage = { getItem() { return null; }, setItem() {} };
  for (const [key, value] of Object.entries({ document, location, window, localStorage })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get('variant'), 'console');
    if (url.pathname === '/game-data/status') {
      statusChecks++;
      const fixed = {
        configured: true, ready: installed.firmware, setupTokenRequired: true,
        files: [
          { key: 'firmware', name: 'firmware.bin', names: ['firmware.bin', 'bios.bin'], valid: installed.firmware },
          { key: 'extra', name: 'extra.bin', required: false, valid: installed.extra }
        ]
      };
      if (!media) return Response.json(fixed);
      const mediaLibrary = { namespace: 'mixed', configured: true, minimumEntries: 1, ready: entries.length > 0, entries };
      return Response.json({ ...fixed, fixedReady: fixed.ready, ready: fixed.ready && mediaLibrary.ready, mediaLibrary });
    }
    assert.equal(options.headers.authorization, 'Bearer fixture');
    if (url.pathname.startsWith('/game-data/setup/')) {
      const key = url.pathname.split('/').pop();
      uploads.push(key);
      const value = await options.body.text();
      if (value === 'reject') return Response.json({ error: 'Rejected upload' }, { status: 422 });
      installed[key] = value === 'valid';
      return Response.json({ ok: true });
    }
    if (url.pathname === '/game-data/media/uploads') {
      return Response.json({ id: discId, files: [{ id: 'file-0', name: 'disc.bin' }] });
    }
    if (url.pathname === '/game-data/media/uploads/' + discId + '/files/file-0') {
      uploads.push('disc');
      if (await options.body.text() !== 'valid') return Response.json({ error: 'Bad disc' }, { status: 422 });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/game-data/media/uploads/' + discId + '/commit') {
      const entry = { id: discId, label: 'Disc' };
      entries.push(entry);
      return Response.json(entry);
    }
    if (options.method === 'DELETE') {
      uploads.push('abort');
      return Response.json({ ok: true });
    }
    assert.fail('Unexpected request to ' + url.pathname);
  });
  const client = createContainerDataClient({ variant: 'console', token: { value: 'fixture' } });
  async function checkGate(fixedReady, ready) {
    const state = await client.applyGate();
    assert.equal(fields['[data-shell-provisioning]'].hidden, fixedReady);
    assert.equal(fields['[data-shell-data-ready]'].hidden, !ready);
    assert.equal(document.documentElement.dataset.shellDataReady, String(ready));
    assert.equal(state.ready, ready);
    return state;
  }
  return { client, uploads, checkGate, checks: () => statusChecks };
}

const firmware = (value = 'valid') => [new File([value], 'bios.bin')];
const disc = (value = 'valid') => [new File([value], 'disc.bin')];

test('fixed upload succeeds while the launcher still waits for media', async t => {
  const { client, uploads, checkGate, checks } = fixture(t);
  await checkGate(false, false);
  const pending = await client.provision(firmware(), { includeOptional: true });
  assert.equal(pending.fixedReady, true);
  assert.equal(pending.ready, false);
  await checkGate(true, false);
  await assert.rejects(client.load({ load() { assert.fail('too early'); } }), { code: 'CONTAINER_DATA_REQUIRED' });
  const before = checks();
  await client.provision([]);
  assert.equal(checks() - before, 1, 'an already installed fixed set needs only the initial status check');
  await client.provision([new File(['valid'], 'extra.bin')], { includeOptional: true });
  await assert.rejects(client.media.upload(disc('reject')), /Bad disc/);
  await checkGate(true, false);
  const { entry } = await client.media.upload(disc());
  assert.equal((await checkGate(true, true)).mediaLibrary.selectedId, entry.id);
  assert.deepEqual(uploads, ['firmware', 'extra', 'disc', 'abort', 'disc']);
});

test('installing media first leaves firmware retryable after rejection', async t => {
  const { client, uploads, checkGate } = fixture(t);
  const { entry } = await client.media.upload(disc());
  await checkGate(false, false);
  await assert.rejects(client.provision(firmware('reject')), /Rejected upload/);
  await assert.rejects(client.provision(firmware('invalid')), /rejected one or more required/);
  await checkGate(false, false);
  await client.provision(firmware());
  assert.equal((await checkGate(true, true)).mediaLibrary.selectedId, entry.id);
  assert.deepEqual(uploads, ['disc', 'firmware', 'firmware', 'firmware']);
});

test('fixed-only deployments do not need a fixedReady field', async t => {
  const { client, checkGate } = fixture(t, { media: false });
  await checkGate(false, false);
  await assert.rejects(client.provision([]), /Select firmware.bin/);
  await client.provision(firmware());
  await checkGate(true, true);
});

test('an unselected suite reports the missing game before inspecting files', async t => {
  const { client } = fixture(t);
  globalThis.fetch.mock.mockImplementationOnce(async () => Response.json({
    configured: true, variantRequired: true, ready: false, variants: ['other']
  }));
  await assert.rejects(client.provision(firmware()), /Select a game/);
});
