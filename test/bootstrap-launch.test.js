'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../dist/wasm-game-bootstrap.js'), 'utf8');
const start = source.indexOf('  let starting = false;');
const end = source.indexOf('\n  initialize().catch', start);
assert.ok(start > 0 && end > start);

test('failed launches return to a usable launcher without losing the submit gesture', async () => {
  let submit;
  const launcher = { hidden: false };
  const play = { disabled: true };
  const form = { addEventListener(type, callback) { assert.equal(type, 'submit'); submit = callback; } };
  const calls = [];
  let finish;
  const engine = {
    start() {
      calls.push('start');
      if (calls.length === 1) throw new Error('sync');
      if (calls.length === 2) return Promise.reject(new Error('async'));
      return new Promise(resolve => { finish = resolve; });
    }
  };
  const errors = [];
  const warnings = [];
  const sandbox = {
    elements: { launcher, play, form }, initialized: true, config: { title: 'Test' },
    adapter: engine, context() {}, log() {}, setLoading() {},
    setStatus(message, failed) { if (failed) errors.push(message); },
    document: { documentElement: { requestFullscreen() { throw new Error('unavailable'); } } },
    console: { warn(message) { warnings.push(message); } },
    shell: {
      preferences: { save: () => ({ fullscreen: true }) },
      showLoading() { launcher.hidden = true; },
      showLauncher() { launcher.hidden = false; }
    }
  };
  vm.runInNewContext(source.slice(start, end), sandbox);
  const event = { preventDefault() {} };
  await submit(event);
  assert.equal(calls.length, 0);
  play.disabled = false;
  for (const failure of ['sync', 'async']) {
    await submit(event);
    assert.equal(errors.at(-1), failure);
    assert.equal(launcher.hidden, false);
  }
  const launch = submit(event);
  assert.equal(calls.length, 3, 'start must run before yielding to a promise');
  assert.equal(warnings.length, 3, 'a fullscreen exception must allow windowed launch');
  launcher.hidden = false;
  await submit(event);
  assert.equal(calls.length, 3, 'block reentry while pending');
  launcher.hidden = true;
  finish();
  await launch;
  await submit(event);
  assert.equal(calls.length, 3, 'ignore stray submits during gameplay');
});

test('a disabled fullscreen policy wins over a saved true while Play stays synchronous', async () => {
  let submit;
  const calls = [];
  const sandbox = {
    elements: {
      launcher: { hidden: false }, play: { disabled: false },
      form: { addEventListener(type, callback) { assert.equal(type, 'submit'); submit = callback; } }
    },
    initialized: true, config: { title: 'Test', fullscreen: false },
    adapter: { start() { calls.push('start'); } }, context() {}, log() {}, setLoading() {}, setStatus() {},
    document: { documentElement: { requestFullscreen() { calls.push('fullscreen'); } } },
    shell: {
      preferences: { save: () => ({ fullscreen: true }) },
      showLoading() {}, showLauncher() {}
    }
  };
  vm.runInNewContext(source.slice(start, end), sandbox);
  const pending = submit({ preventDefault() {} });
  assert.deepEqual(calls, ['start']);
  await pending;
  sandbox.config.fullscreen = true;
  await submit({ preventDefault() {} });
  assert.deepEqual(calls, ['start', 'fullscreen', 'start']);
});
