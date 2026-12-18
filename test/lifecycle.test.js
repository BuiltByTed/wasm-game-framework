'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { IdleServiceSupervisor, parseDuration, environmentOptions } = require('../server/lifecycle.js');

assert.equal(parseDuration('5m'), 300000);
assert.equal(parseDuration('1.5s'), 1500);
assert.deepEqual(environmentOptions({ KEEP_ALIVE: 'true', IDLE_TIMEOUT: '2m' }), {
  keepAlive: true,
  idleMs: 120000
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('a single admitted human cancels idle shutdown, repeated zeros preserve the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const calls = [];
  const supervisor = new IdleServiceSupervisor({
    keepAlive: false,
    idleMs: 20,
    maps: ['one', 'two'],
    random: () => 0.75,
    start: async context => { calls.push(['start', context.map]); return { pid: 1 }; },
    stop: async (_handle, reason) => { calls.push(['stop', reason]); }
  });
  const [first, second] = await Promise.all([supervisor.wake(), supervisor.wake()]);
  assert.equal(first.state, 'running');
  assert.equal(second.map, 'two');
  assert.deepEqual(calls, [['start', 'two']], 'simultaneous browser wake calls share one start');
  supervisor.observeHumans(1);
  t.mock.timers.tick(30);
  assert.equal(supervisor.status().state, 'running', 'a connected human cancels idle shutdown');
  supervisor.observeHumans(0);
  t.mock.timers.tick(19);
  assert.equal(supervisor.observeHumans(0).idleSince, 1030);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await supervisor.pendingStop;
  assert.equal(supervisor.status().state, 'sleeping');
  assert.equal(supervisor.status().map, null);
  assert.deepEqual(calls[1], ['stop', 'idle']);
});

test('zero timeout permits the first join, then stops after the last departure unless kept alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const keepAlive of [false, true]) {
    const supervisor = new IdleServiceSupervisor({
      ...environmentOptions({ KEEP_ALIVE: String(keepAlive), IDLE_TIMEOUT: '0' }),
      start: () => ({}), stop() {}
    });
    await supervisor.wake();
    supervisor.observeHumans(0);
    t.mock.timers.tick(1);
    assert.equal(supervisor.status().state, 'running');
    supervisor.observeHumans(1);
    supervisor.observeHumans(0);
    supervisor.observeHumans(1);
    t.mock.timers.tick(1);
    assert.equal(supervisor.status().state, 'running');
    supervisor.observeHumans(0);
    t.mock.timers.tick(0);
    await supervisor.pendingStop;
    assert.equal(supervisor.status().state, keepAlive ? 'running' : 'sleeping');
    await supervisor.sleep();
  }
});

test('missing or malformed roster samples cannot evict an admitted player or cancel idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const supervisor = new IdleServiceSupervisor({
    idleMs: 10, start: () => ({}), stop() {}
  });
  await supervisor.wake();
  supervisor.observeHumans(1);
  for (const value of [null, undefined, false, [], '', ' ', -1, 0.5, NaN, Symbol('unavailable')]) {
    assert.equal(supervisor.observeHumans(value).humans, 1);
  }
  t.mock.timers.tick(10);
  assert.equal(supervisor.status().state, 'running');
  supervisor.observeHumans(0);
  for (const value of [true, [1], { valueOf: () => 1 }, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(supervisor.observeHumans(value).humans, 0);
  }
  t.mock.timers.tick(10);
  await supervisor.pendingStop;
  assert.equal(supervisor.status().state, 'sleeping');
});

test('a departure during readiness starts the idle deadline, including with a zero timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const idleMs of [0, 20]) {
    const supervisor = new IdleServiceSupervisor({
      idleMs, start: () => ({}), stop() {},
      waitUntilReady() {
        supervisor.observeHumans(1);
        supervisor.observeHumans(0);
        t.mock.timers.tick(5);
        supervisor.observeHumans(0);
      }
    });
    const ready = await supervisor.wake();
    assert.equal(ready.idleSince, ready.startedAt - 5);
    assert.equal(ready.state, 'running');
    t.mock.timers.tick(Math.max(0, idleMs - 5));
    await supervisor.pendingStop;
    assert.equal(supervisor.status().state, 'sleeping');
  }
});

test('simultaneous reconnects during shutdown share exactly one replacement', async () => {
  const exit = deferred();
  const calls = [];
  const supervisor = new IdleServiceSupervisor({
    start() { calls.push('start'); return {}; },
    async stop() { calls.push('stop'); await exit.promise; calls.push('exit'); }
  });
  await supervisor.wake();
  const stop = supervisor.sleep();
  const first = supervisor.wake();
  const second = supervisor.wake();
  assert.deepEqual(calls, ['start', 'stop']);
  exit.resolve();
  await Promise.all([stop, first, second]);
  assert.deepEqual(calls, ['start', 'stop', 'exit', 'start']);
  assert.equal(first, second);
  await supervisor.sleep();
});

test('shutdown cancels a queued reconnect before spawning another child', async () => {
  const exit = deferred();
  let starts = 0;
  const supervisor = new IdleServiceSupervisor({
    start: () => ({ id: ++starts }), stop: () => exit.promise
  });
  await supervisor.wake();
  const stop = supervisor.sleep('idle');
  const reconnect = supervisor.wake();
  const shutdown = supervisor.sleep('shutdown');
  exit.resolve();
  await Promise.all([stop, assert.rejects(reconnect, /cancel/i), shutdown]);
  assert.equal(starts, 1);
  assert.equal(supervisor.status().state, 'sleeping');
});

test('idle intervals longer than the Node timer maximum retain the full deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const supervisor = new IdleServiceSupervisor({
    idleMs: 0x7fffffff + 100, start: () => ({}), stop() {}
  });
  await supervisor.wake();
  t.mock.timers.tick(0x7fffffff);
  t.mock.timers.tick(99);
  assert.equal(supervisor.status().state, 'running');
  t.mock.timers.tick(1);
  await supervisor.pendingStop;
  assert.equal(supervisor.status().state, 'sleeping');
});

test('wake is shared even if a status observer re-enters synchronously', async () => {
  let nested;
  let starts = 0;
  const supervisor = new IdleServiceSupervisor({
    start: () => ({ id: ++starts }), stop() {},
    onStatus(status) {
      if (status.state === 'starting' && !nested) {
        nested = true;
        nested = supervisor.wake();
      }
    }
  });
  const first = supervisor.wake();
  await Promise.all([first, nested]);
  assert.equal(first, nested);
  assert.equal(starts, 1);
  await supervisor.sleep();
});

test('shutdown during startup cleans up the late handle without publishing a running match', async () => {
  const start = deferred();
  const starting = deferred();
  const states = [];
  const stops = [];
  const supervisor = new IdleServiceSupervisor({
    start() { starting.resolve(); return start.promise; },
    onStatus: status => states.push(status.state),
    stop: (handle, reason) => stops.push([handle.id, reason])
  });
  const wake = supervisor.wake();
  await starting.promise;
  const shutdown = supervisor.sleep('shutdown');
  start.resolve({ id: 7 });
  await Promise.all([assert.rejects(wake, /cancel/i), shutdown]);
  assert.equal(supervisor.status().state, 'sleeping');
  assert.ok(!states.includes('running'));
  assert.deepEqual(stops, [[7, 'shutdown']]);
});

test('native spawn failures reject the wake without an uncaught child error', async () => {
  let starts = 0;
  const supervisor = new IdleServiceSupervisor({
    async start() {
      if (++starts === 1) return { child: spawn(__filename + '.missing') };
      return { id: starts };
    },
    stop() {}
  });
  await assert.rejects(supervisor.wake(), error => ['ENOENT', 'ENOTDIR'].includes(error.code));
  assert.equal(supervisor.status().state, 'failed');
  assert.equal(supervisor.handle, null);
  assert.equal((await supervisor.wake()).state, 'running');
  await supervisor.sleep();
});

test('shutdown interrupts a stuck readiness probe and allows a clean restart', async () => {
  const waiting = deferred();
  const ready = deferred();
  const supervisor = new IdleServiceSupervisor({
    start: () => ({}), stop() {},
    waitUntilReady(handle, signal) { waiting.resolve(signal); return ready.promise; }
  });
  const wake = supervisor.wake();
  const signal = await waiting.promise;
  const stop = supervisor.sleep('shutdown');
  assert.equal(signal.aborted, true);
  await Promise.all([assert.rejects(wake, /cancel/i), stop]);
  assert.equal(supervisor.status().state, 'sleeping');
  ready.resolve();
  await supervisor.wake();
  assert.equal(supervisor.status().state, 'running');
  await supervisor.sleep();
});

test('readiness failure cleans up before retry and discards match state', async () => {
  let starts = 0;
  const clean = deferred();
  const stopping = deferred();
  const supervisor = new IdleServiceSupervisor({
    maps: ['one'],
    start: () => ({ id: ++starts }),
    waitUntilReady(handle) {
      if (handle.id === 1) {
        supervisor.observeHumans(3);
        throw Error('Failed to read /private/native.log');
      }
    },
    async stop(handle) { stopping.resolve(handle.id); await clean.promise; }
  });
  const wake = supervisor.wake();
  const rejection = assert.rejects(wake, /native.log/);
  assert.equal(await Promise.race([stopping.promise, rejection]), 1);
  assert.equal(supervisor.wake(), wake);
  clean.resolve();
  await rejection;
  const status = supervisor.status();
  assert.equal(status.state, 'failed');
  assert.equal(status.map, null);
  assert.equal(status.humans, 0);
  assert.doesNotMatch(status.error, /private|native.log/);
  assert.equal(supervisor.handle, null);
  const retry = await supervisor.wake();
  assert.equal(retry.error, null);
  assert.equal(retry.state, 'running');
  assert.equal(starts, 2);
  await supervisor.sleep();
});

test('a failed stop must release the original handle before another start', async () => {
  let starts = 0;
  const stopped = [];
  const supervisor = new IdleServiceSupervisor({
    start: () => ({ id: ++starts }),
    stop(handle) {
      stopped.push(handle.id);
      if (stopped.length < 3) throw Error('still running');
    }
  });
  await supervisor.wake();
  await assert.rejects(supervisor.sleep(), /still running/);
  await assert.rejects(supervisor.wake(), /still running/);
  assert.equal(starts, 1);
  await supervisor.wake();
  assert.deepEqual(stopped, [1, 1, 1]);
  assert.equal(starts, 2);
  await supervisor.sleep();
});

test('child exit interrupts readiness and invalidates a running match, even with KEEP_ALIVE', async () => {
  const children = [];
  const readiness = deferred();
  const ready = deferred();
  const supervisor = new IdleServiceSupervisor({
    maps: ['one'], keepAlive: true,
    start() {
      const child = new EventEmitter();
      children.push(child);
      return { child };
    },
    waitUntilReady() { readiness.resolve(); return ready.promise; },
    stop() {}
  });
  const wake = supervisor.wake();
  await readiness.promise;
  children[0].emit('exit', 1);
  ready.resolve();
  await assert.rejects(wake, /exit/i);
  assert.equal(supervisor.status().state, 'failed');
  await supervisor.wake();
  supervisor.observeHumans(2);
  children[1].emit('exit', null, 'SIGTERM');
  assert.equal(supervisor.status().state, 'failed');
  assert.equal(supervisor.status().startedAt, null);
  assert.equal(supervisor.status().map, null);
  assert.equal(supervisor.observeHumans(2).humans, 0, 'late roster ignored');
  await supervisor.wake();
  assert.equal(children.length, 3);
  await supervisor.sleep();
  assert.equal(children[2].listenerCount('exit'), 0);
});
