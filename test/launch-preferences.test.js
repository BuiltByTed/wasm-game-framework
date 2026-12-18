'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readLaunchPreferences, createPreferences } = require('../dist/wasm-game-framework');

const config = { profiles: [{ value: 'classic' }, { value: 'modernized' }], fpsTargets: [60, 120], controller: { mode: 'wasdMouse' } };
test('URL options are allowlisted, bounded, and scoped to the selected variant', () => {
  const search = '?wgGame=blood&wgProfile=modernized&wgFps=120&wgPlayer=Caleb%00&wgFullscreen=0&wgDynamicQuality=1&wgController=auto';
  assert.deepEqual(readLaunchPreferences(config, search, 'blood'), { qualityProfile: 'modernized', targetFps: 120, playerName: 'Caleb', fullscreen: false, dynamicQuality: true, controller: 'auto' });
  assert.deepEqual(readLaunchPreferences(config, search, 'duke3d'), {});
  assert.deepEqual(readLaunchPreferences(config, '?wgProfile=modernized', 'blood'), {});
  assert.deepEqual(readLaunchPreferences(config, '?wgGame=blood&wgProfile=exec%20evil.cfg&wgFps=999999999&wgFullscreen=false&wgController=device:bad', 'blood'), {});
  assert.equal(readLaunchPreferences(config, '?wgGame=blood&wgPlayer=' + 'x'.repeat(100), 'blood').playerName.length, 32);
  const disabled = { ...config, graphics: false, identity: false, fullscreen: false, controller: { mode: 'disabled' } };
  assert.deepEqual(readLaunchPreferences(disabled, search, 'blood'), {});
  assert.deepEqual(readLaunchPreferences({ ...config, advanced: false }, search, 'blood'), { qualityProfile: 'modernized', playerName: 'Caleb', fullscreen: false, controller: 'auto' });
});

test('per-variant preferences migrate legacy storage; URL overrides win before adapter initialization', () => {
  const previousStorage = globalThis.localStorage;
  const previousDocument = globalThis.document;
  const storage = new Map([['wasm-game-preferences:build-family', JSON.stringify({ qualityProfile: 'modernized', targetFps: 999, fullscreen: 'false' })]]);
  globalThis.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  globalThis.document = { querySelector: () => null };
  const field = (value, choices) => ({ nodeType: 1, value, checked: false, addEventListener() {}, options: choices && choices.map(value => ({ value: String(value) })) });
  const create = (variant, overrides) => createPreferences({
    namespace: `build-family.${variant}`, legacyNamespace: 'build-family', overrides,
    qualityProfile: field('classic', ['classic', 'modernized']), targetFps: field('60', [60, 120]),
    fullscreen: field(''), defaults: { qualityProfile: 'classic', targetFps: 60, fullscreen: false },
  });
  try {
    const blood = create('blood', { qualityProfile: 'classic', targetFps: 120 });
    const duke = create('duke3d', {});
    assert.equal(blood.values().qualityProfile, 'classic');
    assert.equal(blood.values().targetFps, 120);
    assert.equal(duke.values().qualityProfile, 'modernized');
    assert.equal(duke.values().targetFps, 60, 'invalid persisted select falls back to valid defaults');
    assert.equal(duke.values().fullscreen, false);
    blood.save(); duke.save();
    assert.notEqual(storage.get(blood.storageKey), storage.get(duke.storageKey));
    assert.equal(blood.values().qualityProfile, 'classic', 'another game cannot change this launch');
    assert.ok(storage.has('wasm-game-preferences:build-family'), 'legacy data is preserved');
  } finally { globalThis.localStorage = previousStorage; globalThis.document = previousDocument; }
});

const legacyKey = 'wasm-game-preferences:suite';
const titleKey = legacyKey + '.a';
const overrides = Object.freeze({
  playerName: 'Steam', qualityProfile: 'classic', targetFps: 120,
  dynamicQuality: true, controller: 'auto', fullscreen: false
});
const playerValues = Object.freeze({
  playerName: 'Local', qualityProfile: 'modernized', targetFps: 60,
  dynamicQuality: false, controller: 'device:player-pad', fullscreen: true
});

function fixture(t, storage = new Map([[titleKey, JSON.stringify(playerValues)]])) {
  const saved = globalThis.localStorage;
  t.after(() => {
    if (saved === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = saved;
  });
  let writes = 0;
  const state = { storage, changes: [], denyRead: false, denyWrite: false, writes: () => writes };
  globalThis.localStorage = {
    getItem(key) {
      if (state.denyRead) throw new Error('Unavailable');
      return storage.get(key) ?? null;
    },
    setItem(key, value) {
      if (state.denyWrite) throw new Error('Quota');
      writes++;
      storage.set(key, value);
    }
  };
  const field = (options = []) => ({
    nodeType: 1, value: '', checked: false, options: options.map(value => ({ value: String(value) })),
    addEventListener(name, fn) { this[name] = fn; },
    appendChild(option) { this.options.push(option); },
    ownerDocument: { createElement: () => ({}) }
  });
  state.open = launch => createPreferences({
    namespace: 'suite.a', legacyNamespace: 'suite', overrides: launch,
    defaults: { ...playerValues, controller: 'disabled' },
    playerName: field(), qualityProfile: field(['modernized', 'classic']),
    targetFps: field([30, 60, 120]), dynamicQuality: field(), fullscreen: field(),
    controller: field(['auto', 'disabled']), onChange: value => state.changes.push(value)
  });
  return state;
}

test('one-launch settings reach every submit and never replace the standalone launcher record', t => {
  const f = fixture(t);
  const p = f.open(overrides);
  assert.deepEqual(p.save(), overrides);
  assert.deepEqual(p.save(), overrides);
  assert.deepEqual(f.changes, [overrides, overrides]);
  assert.equal(f.writes(), 0);
  const restored = f.open({});
  assert.deepEqual(restored.values(), playerValues);
  assert.equal(restored.fields.controller.options.at(-1).value, playerValues.controller);
  assert.deepEqual(f.open(overrides).values(), overrides);
});

test('temporary values on a first launch create no persistent entry', t => {
  const f = fixture(t, new Map());
  f.open(overrides).save();
  assert.equal(f.storage.size, 0);
  const launcher = f.open({});
  assert.equal(launcher.values().controller, 'disabled');
  launcher.fields.playerName.value = 'Standalone';
  launcher.save();
  assert.equal(JSON.parse(f.storage.get(titleKey)).playerName, 'Standalone');
});

test('change and submit persist only edited fields, including a deliberate return to the original override', t => {
  const f = fixture(t);
  const p = f.open(overrides);
  p.fields.controller.value = 'disabled';
  p.fields.controller.change();
  assert.deepEqual(JSON.parse(f.storage.get(titleKey)), { ...playerValues, controller: 'disabled' });
  assert.equal(p.load().controller, 'disabled');
  p.fields.controller.value = 'auto';
  p.fields.controller.change();
  p.fields.playerName.value = 'Typed before submit';
  const current = p.save();
  assert.deepEqual(current, { ...overrides, playerName: 'Typed before submit' });
  assert.deepEqual(f.open({}).values(), { ...playerValues, controller: 'auto', playerName: 'Typed before submit' });
  assert.equal(f.writes(), 3);
  assert.equal(overrides.controller, 'auto');
});

test('partial URL edits preserve migrated and concurrently saved fields', t => {
  const original = JSON.stringify(playerValues);
  const f = fixture(t, new Map([[legacyKey, original]]));
  const p = f.open({ targetFps: 120 });
  p.save();
  assert.equal(f.storage.has(titleKey), false);
  p.fields.fullscreen.checked = false;
  p.fields.fullscreen.change();
  assert.equal(f.storage.get(legacyKey), original);
  const first = JSON.parse(f.storage.get(titleKey));
  assert.deepEqual(first, { ...playerValues, fullscreen: false });
  f.storage.set(titleKey, JSON.stringify({ ...first, playerName: 'Other tab' }));
  p.fields.targetFps.value = '30';
  p.save();
  assert.deepEqual(f.open({}).values(), { ...first, playerName: 'Other tab', targetFps: 30 });
});

test('temporary read and write errors retry explicit edits without damaging unrelated settings', t => {
  const f = fixture(t);
  const p = f.open(overrides);
  p.fields.targetFps.value = '30';
  f.denyRead = true;
  assert.equal(p.save().targetFps, 30);
  f.denyRead = false;
  f.denyWrite = true;
  assert.equal(p.save().targetFps, 30);
  assert.equal(f.writes(), 0);
  f.denyWrite = false;
  p.save();
  assert.equal(f.writes(), 1);
  assert.deepEqual(f.open({}).values(), { ...playerValues, targetFps: 30 });
});
