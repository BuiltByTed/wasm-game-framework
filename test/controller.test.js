'use strict';

const assert = require('node:assert/strict');
const {
  CONTROLLER_MODES,
  createControllerManager,
  createPreferences,
  normalizeControllerMode,
  normalizeWasdMouseController
} = require('../dist/wasm-game-framework.js');

global.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};

global.document = {
  querySelector() { return null; },
  createElement() { return { value: '', textContent: '' }; }
};

class Events {
  constructor() { this.listeners = new Map(); this.dispatched = []; }
  addEventListener(type, callback) {
    const values = this.listeners.get(type) || [];
    values.push(callback);
    this.listeners.set(type, values);
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(value => value !== callback));
  }
  dispatchEvent(event) {
    this.dispatched.push(event);
    for (const callback of this.listeners.get(event.type) || []) callback(event);
  }
}

function button(value = 0) {
  return { pressed: value >= 0.5, touched: value > 0, value };
}

function gamepad(overrides = {}) {
  return {
    index: 0,
    id: 'Fixture Controller',
    mapping: 'standard',
    connected: true,
    timestamp: 100,
    axes: [0.5, -0.75, 0.4, -0.25],
    buttons: Array.from({ length: 16 }, () => button()),
    ...overrides
  };
}

assert.equal(normalizeControllerMode('wasd+mouse'), CONTROLLER_MODES.WASD_MOUSE);
assert.equal(normalizeControllerMode({ mode: 'custom' }), CONTROLLER_MODES.CUSTOM);
assert.equal(normalizeControllerMode(false), CONTROLLER_MODES.DISABLED);
assert.equal(normalizeControllerMode('bogus'), null);

const preferenceStorage = new Map([
  ['wasm-game-preferences:controller-fixture', JSON.stringify({ controller: 'device:1234abcd' })]
]);
global.localStorage = {
  getItem(key) { return preferenceStorage.get(key) || null; },
  setItem(key, value) { preferenceStorage.set(key, value); }
};
const controllerSelect = {
  value: 'auto',
  options: [{ value: 'disabled' }, { value: 'auto' }],
  ownerDocument: global.document,
  addEventListener() {},
  appendChild(option) { this.options.push(option); }
};
const preferences = createPreferences({ namespace: 'controller-fixture', controller: controllerSelect });
assert.equal(preferences.values().controller, 'device:1234abcd',
  'a stable controller identity must survive reload before that device reconnects');
assert.ok(controllerSelect.options.some(option => option.value === 'device:1234abcd'));

const normalized = normalizeWasdMouseController(gamepad(), {
  moveDeadzone: 0.2,
  lookDeadzone: 0.1,
  lookSensitivity: 2
});
assert.ok(normalized.right > 0);
assert.ok(normalized.forward > 0);
assert.ok(normalized.lookX > 0.6);
assert.ok(normalized.lookY < 0);

(async () => {
  const events = new Events();
  const frames = new Map();
  let nextFrame = 1;
  let pads = [gamepad({ buttons: Array.from({ length: 16 }, (_, index) => button(index === 7 ? 1 : 0)) })];
  const changes = [];
  const inputs = [];
  const navigatorTarget = { getGamepads: () => pads };
  const manager = createControllerManager({
    mode: 'wasdMouse',
    navigatorTarget,
    eventTarget: events,
    requestAnimationFrame(callback) { const id = nextFrame++; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    onChange: state => changes.push(state),
    onFrame: frame => inputs.push(frame)
  });

  assert.equal(manager.start(), true);
  assert.equal(manager.start(), false, 'controller polling starts only once');
  assert.equal(manager.state().connected, true);
  assert.equal(manager.state().activeIndex, 0);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].mode, 'wasdMouse');
  assert.equal(inputs[0].actions.attack, 1);
  assert.equal(inputs[0].deltaMs, 0);
  assert.ok(Number.isFinite(inputs[0].timestamp));
  assert.equal(inputs[0].gamepad.id, 'Fixture Controller');
  assert.equal(Object.isFrozen(inputs[0].gamepad.axes), true);

  manager.select('disabled');
  assert.equal(manager.state().activeIndex, null, 'disable releases the active pad before the next frame');
  assert.equal(await manager.rumble({ magnitude: 1 }), false);
  const inputCount = inputs.length;
  const callback = [...frames.values()].at(-1);
  frames.clear();
  callback();
  assert.equal(inputs.length, inputCount, 'the launcher Disabled choice suppresses native controller frames');

  manager.select('auto');
  pads = [gamepad({ index: 2, id: 'Bluetooth Fixture', timestamp: 200 })];
  const next = [...frames.values()].at(-1);
  frames.clear();
  next();
  assert.equal(manager.state().activeIndex, 2);
  assert.ok(changes.some(state => state.controllers.some(item => item.id === 'Bluetooth Fixture')));
  const stableKey = manager.state().controllers[0].key;
  assert.match(stableKey, /^device:[0-9a-f]{8}$/);
  manager.select(stableKey);
  pads = [
    gamepad({ index: 2, id: 'Bluetooth Fixture', timestamp: 201 }),
    gamepad({ index: 5, id: 'Noisier Second Controller', timestamp: 999 })
  ];
  const selectedPoll = [...frames.values()].at(-1);
  frames.clear();
  selectedPoll(116);
  assert.equal(manager.state().activeIndex, 2,
    'a remembered stable device identity must not follow a different transient Gamepad index');
  assert.ok(inputs.at(-1).deltaMs >= 0);

  const actuatorCalls = [];
  pads[0].vibrationActuator = {
    async playEffect(type, detail) { actuatorCalls.push([type, detail]); }
  };
  assert.equal(await manager.rumble({ duration: 40, weakMagnitude: 0.25, strongMagnitude: 0.75 }), true);
  assert.equal(actuatorCalls[0][0], 'dual-rumble');
  assert.equal(actuatorCalls[0][1].strongMagnitude, 0.75);
  pads[0].vibrationActuator.playEffect = async () => { throw new Error('Disconnected'); };
  assert.equal(await manager.rumble({ magnitude: 1 }), false, 'a failed effect must not reject into the game loop');
  pads[0].vibrationActuator.playEffect = async () => 'preempted';
  assert.equal(await manager.rumble({ magnitude: 1 }), false);

  manager.stop();
  assert.equal(frames.size, 0);
  assert.equal(changes.at(-1).activeIndex, null, 'teardown must release held native actions');
  assert.equal(await manager.rumble({ magnitude: 1 }), false);

  const customInputs = [];
  const customFrames = new Map();
  const custom = createControllerManager({
    mode: 'custom',
    navigatorTarget,
    eventTarget: events,
    requestAnimationFrame(callback) { customFrames.set(1, callback); return 1; },
    cancelAnimationFrame() { customFrames.clear(); },
    onFrame: frame => customInputs.push(frame)
  });
  custom.start();
  assert.equal(customInputs[0].actions, null, 'custom adapters receive raw axes/buttons without framework mappings');
  custom.stop();

  const unsupported = createControllerManager({
    mode: 'custom', navigatorTarget: {}, eventTarget: events,
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {}
  });
  assert.equal(unsupported.refresh().supported, false);

  const disabled = createControllerManager({ mode: 'disabled', navigatorTarget, eventTarget: events });
  assert.equal(disabled.start(), false);
  assert.equal(disabled.state().mode, 'disabled');

  // A frozen background tab may not get another animation frame. Connection
  // and focus events must release native actions synchronously.
  const focus = new Events();
  const doc = new Events();
  const queue = new Map();
  const selected = [];
  const received = [];
  let unavailable = false;
  let frameId = 0;
  const hotplug = createControllerManager({
    mode: 'wasdMouse',
    navigatorTarget: {
      getGamepads() {
        if (unavailable) throw new Error('Gamepad API disallowed by host');
        return pads;
      }
    },
    eventTarget: focus, documentTarget: doc,
    requestAnimationFrame(callback) { queue.set(frameId, callback); return frameId++; },
    cancelAnimationFrame(id) { queue.delete(id); },
    onChange: state => selected.push(state.activeIndex),
    onFrame: frame => received.push(frame)
  });
  function tick(time) {
    assert.equal(queue.size, 1);
    const callback = [...queue.values()][0];
    queue.clear();
    callback(time);
  }
  function activeEvent() {
    return focus.dispatched.filter(event => event.type === 'wasm-game-framework-controller-change').at(-1).detail;
  }
  const padA = gamepad({ index: 0, timestamp: 500 });
  const padB = gamepad({ index: 4, timestamp: 300 });
  pads = [padA, null, padB];
  hotplug.start();
  const [first, second] = hotplug.state().controllers;
  assert.equal(activeEvent().activeIndex, 0, 'activation and UI receive the same device');
  assert.notEqual(first.key, second.key, 'two same-model pads can be selected independently');
  assert.notEqual(first.label, second.label);
  assert.equal(second.id, padB.id, 'device matchers receive the original hardware name');
  hotplug.select(second.key);
  assert.deepEqual(selected.slice(-2), [null, 4], 'release held native controls before switching devices');
  tick(50);
  assert.equal(received.at(-1).gamepad.key, second.key);
  assert.equal(received.at(-1).deltaMs, 0, 'never integrate look from the previous device');
  pads = [padB];
  focus.dispatchEvent({ type: 'gamepaddisconnected', gamepad: padA });
  assert.equal(hotplug.state().activeIndex, 4, 'removing the other pad must not renumber this one');
  pads = [padA, padB];
  focus.dispatchEvent({ type: 'gamepadconnected', gamepad: padA });
  pads = [padA];
  focus.dispatchEvent({ type: 'gamepaddisconnected', gamepad: padB });
  assert.equal(hotplug.state().activeIndex, null);
  assert.equal(activeEvent().activeIndex, null);
  assert.equal(selected.at(-1), null);
  const replacement = gamepad({ index: 7 });
  pads = [padA, replacement];
  focus.dispatchEvent({ type: 'gamepadconnected', gamepad: replacement });
  assert.equal(hotplug.state().activeIndex, 7);

  hotplug.select('auto');
  padA.buttons[2] = button(1);
  tick(100);
  assert.equal(hotplug.state().activeIndex, 0, 'new input wins over a held stick on a higher index');
  tick(107);
  assert.equal(received.at(-1).deltaMs, 7);
  pads = [gamepad({ id: 'Replacement', index: 0 })];
  tick(115);
  assert.deepEqual(selected.slice(-2), [null, 0], 'a replacement at the same index cannot inherit held actions');

  focus.dispatchEvent({ type: 'blur' });
  assert.equal(selected.at(-1), null);
  const beforePause = received.length;
  tick(250);
  assert.equal(received.length, beforePause, 'background games must not read another window’s controller input');
  focus.dispatchEvent({ type: 'focus' });
  tick(530);
  assert.equal(received.at(-1).deltaMs, 0);
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(hotplug.state().activeIndex, null);
  doc.hidden = false;
  doc.dispatchEvent({ type: 'visibilitychange' });
  tick(1000);
  assert.equal(received.at(-1).deltaMs, 0);

  unavailable = true;
  tick(1100);
  assert.equal(hotplug.state().supported, false);
  assert.equal(hotplug.state().activeIndex, null);
  unavailable = false;
  hotplug.refresh();
  assert.equal(hotplug.state().activeIndex, 0);
  unavailable = true;
  assert.equal(await hotplug.rumble({ magnitude: 1 }), false);
  assert.equal(hotplug.state().activeIndex, null, 'losing API access while rumbling must release held actions');
  tick(1120);
  assert.equal(hotplug.state().activeIndex, null);
  hotplug.stop();
  assert.equal(queue.size, 0);
  assert.equal(selected.at(-1), null);
  assert.ok([...focus.listeners.values(), ...doc.listeners.values()].every(list => list.length === 0));
  assert.equal(normalizeWasdMouseController({ buttons: [{ pressed: true }] }).jump, 1);
  assert.equal(normalizeWasdMouseController({ buttons: [0.6] }).jump, 0.6);
  assert.equal(normalizeWasdMouseController(gamepad(), { lookSensitivity: 0, lookDeadzone: 0 }).lookX, 0.004);

  console.log('USB/Bluetooth discovery, launcher selection, WASD+mouse normalization, custom mapping, and rumble contracts passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
