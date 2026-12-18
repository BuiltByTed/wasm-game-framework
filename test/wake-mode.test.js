'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWakeClient } = require('../dist/wasm-game-framework.js');

const campaign = { engine: 'quake2', expansion: 'rogue', mode: 'campaign' };
const deathmatch = { ...campaign, mode: 'deathmatch' };
const running = metadata => ({ ...metadata, state: 'running' });
const matchesStatus = (server, requested) => server.mode === requested.mode;

function mockService(t, initial, onWake = running) {
  const posts = [];
  let current = initial;
  t.mock.method(globalThis, 'fetch', async (path, request) => {
    if (request.method === 'POST') {
      assert.equal(path, '/wake');
      const params = JSON.parse(request.body);
      posts.push(params);
      current = onWake(params);
    } else assert.equal(path, '/status');
    return { ok: true, json: async () => current };
  });
  return posts;
}

test('an incompatible running game requires a fresh wake with the chosen mode', async t => {
  const calls = mockService(t, running(campaign));
  const client = createWakeClient({ matchesStatus });
  assert.deepEqual(await client.ensureRunning(deathmatch), running(deathmatch));
  assert.deepEqual(await client.ensureRunning(deathmatch), running(deathmatch));
  assert.deepEqual(calls, [deathmatch]);
});

test('concurrent callers share a matching launch only', async t => {
  const calls = mockService(t, { state: 'sleeping' });
  const client = createWakeClient({ matchesStatus });
  const results = await Promise.all([campaign, campaign, deathmatch].map(mode => client.ensureRunning(mode)));
  assert.deepEqual(calls, [campaign, deathmatch]);
  assert.deepEqual(results, [campaign, campaign, deathmatch].map(running));
});

test('a wake returning the wrong mode never grants admission', async t => {
  mockService(t, running(campaign), () => running(campaign));
  const client = createWakeClient({ matchesStatus, interval: 100, timeout: 100 });
  await assert.rejects(client.ensureRunning(deathmatch), /configuration/);
});

test('clients without a predicate keep the existing running room', async t => {
  const calls = mockService(t, running(campaign));
  assert.deepEqual(await createWakeClient().ensureRunning(deathmatch), running(campaign));
  assert.deepEqual(calls, []);
});
