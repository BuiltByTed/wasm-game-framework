'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const framework = require('../dist/wasm-game-framework.js');
const bootstrap = fs.readFileSync(path.join(__dirname, '../dist/wasm-game-bootstrap.js'), 'utf8');

function filesystem(syncfs) {
  return { filesystems: { IDBFS: {} }, mkdirTree() {}, mount() {}, syncfs };
}

// Execute the entire production bootstrap, replacing the DOM, network and
// native runtime. The persistence manager is the same one used in the browser.
async function launchFixture(start, persistence = { requestDurability: false, intervalMs: 0 }) {
  const nodes = new Map();
  const buttons = new Set();
  const app = { starts: 0, reloads: 0, state: 'launcher', buttons };
  function element(id) {
    const handlers = {};
    return {
      id, textContent: '', hidden: false, disabled: false, attributes: {},
      addEventListener(type, handler) { handlers[type] = handler; },
      dispatch(type) { return handlers[type]({ preventDefault() {} }); },
      appendChild() {}, setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      before(button) { buttons.add(button); }, remove() { buttons.delete(this); },
      focus() { app.focused = id; }
    };
  }
  const get = app.get = id => {
    if (!nodes.has(id)) nodes.set(id, element(id));
    return nodes.get(id);
  };
  const document = {
    documentElement: { dataset: {}, style: { setProperty() {} } },
    head: { appendChild(node) { node.onload?.(); } },
    getElementById: get, createElement: element, querySelector: () => null,
    createTextNode: data => ({ data }), addEventListener() {}
  };
  const shell = {
    preferences: { save: () => ({}) }, resize() {},
    engineState: () => app.state,
    setEngineState(state, options) {
      app.state = state;
      app.hooks.onEngineStateChange({ state, ...options });
    },
    showLauncher() {
      shell.setEngineState('launcher');
      get('launcher').hidden = false;
      get('runtime').hidden = get('loading').hidden = true;
    },
    showLoading() {
      shell.setEngineState('loading');
      get('launcher').hidden = get('runtime').hidden = true;
      get('loading').hidden = false;
    },
    showRuntime() {
      get('launcher').hidden = get('loading').hidden = true;
      get('runtime').hidden = false;
    }
  };
  vm.runInNewContext(bootstrap, {
    document, navigator: {}, URLSearchParams,
    location: { search: '', reload() { app.reloads++; } },
    fetch: async () => ({ ok: true, json: () => ({ id: 'test', title: 'Test', persistence }) }),
    WasmGameFramework: {
      ...framework, publicUrl: path => path, validateAdapterContract() {},
      configure(hooks) { app.hooks = hooks; return shell; },
      createPasswordClient: () => ({ status: async () => ({ required: false }) }),
      createContainerDataClient: () => ({ applyGate: async () => ({ ready: true }) })
    },
    WasmGameAdapter: {
      start(context) { app.starts++; app.context = context; return start(context, app.starts); },
      controllerFrame() { app.frames = (app.frames || 0) + 1; }
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  app.play = () => get('launcher-form').dispatch('submit');
  assert.equal(get('play').disabled, false);
  return app;
}

test('a runtime crash freezes native input and presents one deliberate reload action', async () => {
  const writes = [];
  const app = await launchFixture(async context => {
    await context.persistence.attach(filesystem((populate, done) => { writes.push(populate); done(); }));
    context.showRuntime('gameplay');
  });
  await app.play();
  const { get, context, buttons } = app;
  context.persistence.markDirty();
  app.hooks.onControllerFrame({});
  const message = 'Renderer stopped at <native> & failed to restore.';
  context.setEngineState('crashed', { message });
  assert.equal(app.state, 'crashed');
  assert.equal(context.persistence.status().attached, 0);
  assert.equal(get('launcher').hidden, true);
  assert.equal(get('runtime').hidden, true);
  assert.equal(get('loading').hidden, false);
  assert.equal(get('loading-progress').hidden, true);
  assert.match(get('loading-title').textContent, /Test stopped/);
  assert.equal(get('loading-status').textContent, message);
  assert.equal(get('loading-status').attributes.role, 'alert');
  assert.equal(app.focused, 'loading-title');

  context.shell.setEngineState('crashed');
  context.setLoading('Stale progress');
  context.showLauncher();
  context.showRuntime('gameplay');
  context.setEngineState('menu');
  app.hooks.onControllerFrame({});
  await app.play();
  assert.equal(app.frames, 1);
  assert.equal(app.starts, 1);
  assert.equal(app.state, 'crashed');
  assert.equal(get('loading').hidden, false);
  assert.equal(get('loading-status').textContent, message);
  assert.equal(buttons.size, 1);
  const [reload] = buttons;
  assert.equal(reload.type, 'button');
  assert.equal(reload.id, 'reload-game');
  assert.equal(app.reloads, 0);
  reload.dispatch('click');
  reload.dispatch('click');
  assert.equal(app.reloads, 1);
  assert.deepEqual(writes, [true], 'crash recovery must not write back to IDBFS');
});

test('a crash after native entry stays terminal even if start subsequently rejects', async () => {
  const app = await launchFixture(context => {
    context.showRuntime('menu');
    context.setEngineState('crashed');
    context.setStatus('Video could not recover.', true);
    throw new Error('native exit');
  }, false);
  await app.play();
  assert.equal(app.state, 'crashed');
  assert.equal(app.get('loading-status').textContent, 'Video could not recover.');
  assert.equal(app.buttons.size, 1);
  assert.equal(app.reloads, 0);
  await app.play();
  assert.equal(app.starts, 1);
});

test('a rejected launch can restore Play and attach a fresh filesystem on retry', async () => {
  const syncs = [];
  const app = await launchFixture(async (context, attempt) => {
    await context.persistence.attach(filesystem((populate, done) => { syncs.push([attempt, populate]); done(); }));
    if (attempt === 1) {
      context.setEngineState('crashed');
      throw new Error('Cannot open map');
    }
    context.showRuntime('gameplay');
  });
  await app.play();
  assert.equal(app.state, 'launcher');
  assert.equal(app.get('error').textContent, 'Cannot open map');
  assert.equal(app.get('play').disabled, false);
  assert.equal(app.get('loading-progress').hidden, false);
  assert.equal(app.buttons.size, 0);
  await app.play();
  assert.equal(app.state, 'gameplay');
  assert.equal(app.starts, 2);
  await app.context.persistence.destroy();
  assert.deepEqual(syncs, [[1, true], [2, true], [2, false]]);
});

test('discard cancels queued syncs and autosaves, including a restore in progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const events = new EventTarget();
  const manager = framework.createPersistenceManager({
    requestDurability: false, pageTarget: events, visibilityTarget: events, debounceMs: 20, intervalMs: 1000
  });
  const calls = [];
  let finishSave, finishRestore;
  const mount = await manager.attach(filesystem((populate, done) => {
    calls.push(populate);
    if (populate) done();
    else finishSave = done;
  }));
  const active = mount.save();
  await Promise.resolve();
  const queued = mount.save();
  mount.markDirty();
  const restoring = manager.attach(filesystem((populate, done) => { finishRestore = done; }));
  await Promise.resolve();
  manager.discard();
  manager.discard();
  // IDBFS cannot cancel the first syncfs. Its completion cannot start another.
  finishSave();
  finishRestore();
  await assert.rejects(restoring, /destroyed/);
  assert.deepEqual(await Promise.all([active, queued]), [false, false]);
  assert.equal(mount.markDirty(), false);
  assert.equal(await mount.save(), false);
  assert.equal(await mount.reload(), false);
  assert.equal(manager.status().attached, 0);
  events.visibilityState = 'hidden';
  for (const name of ['pagehide', 'beforeunload', 'visibilitychange']) events.dispatchEvent(new Event(name));
  t.mock.timers.tick(5000);
  await mount.destroy();
  await manager.destroy();
  assert.deepEqual(calls, [true, false]);
});
