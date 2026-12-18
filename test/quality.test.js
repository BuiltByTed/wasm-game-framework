'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createQualityController } = require('../dist/wasm-game-framework.js');

function clock(t, overrides = {}) {
  const pending = new Map();
  const samples = [], changes = [];
  let serial = 0;
  global.requestAnimationFrame = fn => { pending.set(serial, fn); return serial++; };
  global.cancelAnimationFrame = id => pending.delete(id);
  global.document = { hidden: false };
  t.after(() => {
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
    delete global.document;
  });
  let completed;
  const controller = createQualityController({
    profiles: ['fine', 'fast'], targetFps: 60, sampleCount: 30, cooldown: 1000,
    getFrameCount: () => completed, enabled: true, onSample: s => samples.push(s.fps),
    apply: (name, info) => changes.push([name, info.reason]), ...overrides
  });
  function tick(ts, count) {
    completed = count;
    assert.equal(pending.size, 1);
    const [id, fn] = pending.entries().next().value;
    pending.delete(id);
    fn(ts);
  }
  controller.start();
  return { controller, tick, pending, samples, changes };
}

test('120 Hz display shows a slow 30 FPS engine, then faster batched frames', t => {
  const { controller, tick, samples, changes } = clock(t);
  controller.start();
  for (let i = 0; i <= 120; i++) tick(i * 1000 / 120, Math.floor(i / 4));
  assert.deepEqual(samples, [30, 30]);
  assert.deepEqual(changes, [['fast', 'performance']]);
  for (let i = 1; i <= 30; i++) tick(1000 + i * 1000 / 30, 30 + 3 * i);
  assert.deepEqual(samples, [30, 30, 90, 90]);
  assert.deepEqual(changes.at(-1), ['fine', 'headroom']);
});

test('a native counter can use the same paint timestamp as the sampling window', t => {
  const timestamps = [];
  const { tick, samples } = clock(t, { getFrameCount(now) {
    timestamps.push(now);
    return timestamps.length * 15;
  } });
  tick(0); tick(250.25); tick(500);
  assert.deepEqual(timestamps, [0, 250.25, 500]);
  assert.deepEqual(samples, [60]);
});

test('no bogus frames from reset, loading, background time, restart or target change', t => {
  const { controller, tick, samples } = clock(t);
  tick(0, 100); tick(500, 2); tick(750, null); tick(1000, NaN); tick(1250, -1);
  tick(1750, 12); document.hidden = true; tick(2300, 15); document.hidden = false;
  tick(2500, 16); tick(6000, 24);
  controller.stop(); controller.start(); tick(6500, 28);
  controller.setTargetFps(30); tick(7000, 42); tick(7500, 42);
  assert.deepEqual(samples, []);
  tick(8000, 42);
  assert.deepEqual(samples, [0]);
});

test('stopping within a sample cancels the next scheduled tick and quality change', t => {
  const { controller, tick, pending, changes } = clock(t, { onSample: () => controller.stop() });
  tick(510, 10); tick(1010, 11);
  assert.equal(pending.size, 0);
  assert.deepEqual(changes, []);
});

test('adapters without a native source still measure browser cadence', t => {
  const { tick, samples } = clock(t, { getFrameCount: undefined });
  for (let i = 0; i <= 30; i++) tick(i * 20);
  assert.deepEqual(samples, [50]);
});

test('a capped engine can recover quality after three stable measurement windows', t => {
  const { tick, changes } = clock(t);
  tick(0, 0); tick(500, 15); tick(1000, 30);
  tick(1500, 60); tick(2000, 90); tick(2500, 117);
  tick(3000, 147); tick(3500, 177);
  assert.deepEqual(changes, [['fast', 'performance']]);
  tick(4000, 207);
  assert.deepEqual(changes.at(-1), ['fine', 'headroom']);
});

test('a capped browser-only signal cannot establish native headroom', t => {
  const { tick, changes } = clock(t, { getFrameCount: undefined, initialIndex: 1 });
  for (let i = 0; i <= 150; i++) tick(i * 1000 / 60);
  assert.deepEqual(changes, []);
});
