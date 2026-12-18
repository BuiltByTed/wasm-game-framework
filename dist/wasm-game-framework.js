(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WasmGameFramework = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function publicBasePath() {
    const input = String(globalThis.WASM_GAME_BASE_PATH || '/');
    if (input === '/') return input;
    if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\/?$/.test(input)) throw new Error('Invalid game public base path.');
    return input.endsWith('/') ? input : `${input}/`;
  }

  function publicUrl(value) {
    const base = publicBasePath();
    const input = String(value || '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(input) || input.startsWith('//')) return input;
    const target = new URL(base !== '/' && input.startsWith(base) ? input : input.replace(/^\//, ''), `https://game.invalid${base}`);
    if (!target.pathname.startsWith(base)) throw new Error('A public asset URL escapes its game base path.');
    return target.pathname + target.search + target.hash;
  }

  function positive(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  }

  function fitRect(viewWidth, viewHeight, aspect, mode) {
    const width = Math.max(1, positive(viewWidth, 1));
    const height = Math.max(1, positive(viewHeight, 1));
    const ratio = positive(aspect, 4 / 3);
    if (mode === 'fill') return { width, height };
    if (width / height > ratio) {
      return { width: height * ratio, height };
    }
    return { width, height: width / ratio };
  }

  function mapPointerPoint(surface, clientX, clientY, targetWidth, targetHeight, options) {
    if (!surface) throw new Error('A canvas or client rectangle is required to map a pointer.');
    const rect = typeof surface.getBoundingClientRect === 'function'
      ? surface.getBoundingClientRect()
      : surface;
    const width = positive(rect.width, 0);
    const height = positive(rect.height, 0);
    if (!width || !height) throw new Error('The game surface has no visible pointer area.');
    const outputWidth = positive(targetWidth, positive(surface.width, width));
    const outputHeight = positive(targetHeight, positive(surface.height, height));
    const pointer = options || {};
    const content = pointer.fit === 'contain'
      ? fitRect(width, height, outputWidth / outputHeight, 'contain')
      : { width, height };
    const contentLeft = Number(rect.left || 0) + (width - content.width) / 2;
    const contentTop = Number(rect.top || 0) + (height - content.height) / 2;
    const rawX = (Number(clientX) - contentLeft) / content.width;
    const rawY = (Number(clientY) - contentTop) / content.height;
    const clamp = pointer.clamp !== false;
    const normalizedX = clamp ? Math.max(0, Math.min(1, rawX)) : rawX;
    const normalizedY = clamp ? Math.max(0, Math.min(1, rawY)) : rawY;
    return Object.freeze({
      x: normalizedX * outputWidth,
      y: normalizedY * outputHeight,
      normalizedX,
      normalizedY,
      inside: rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1,
      targetWidth: outputWidth,
      targetHeight: outputHeight,
      clientRect: Object.freeze({ left: contentLeft, top: contentTop, width: content.width, height: content.height }),
      surfaceRect: Object.freeze({ left: Number(rect.left || 0), top: Number(rect.top || 0), width, height })
    });
  }

  const DISPLAY_MODES = Object.freeze({
    FOUR_THREE: '4:3',
    SIXTEEN_NINE: '16:9',
    DYNAMIC: 'dynamic'
  });

  const ENGINE_STATES = Object.freeze({
    PROVISIONING: 'provisioning',
    LAUNCHER: 'launcher',
    LOADING: 'loading',
    MENU: 'menu',
    GAMEPLAY: 'gameplay',
    PAUSED: 'paused',
    DEBRIEF: 'debrief',
    CRASHED: 'crashed'
  });

  const CONTROLLER_MODES = Object.freeze({
    DISABLED: 'disabled',
    WASD_MOUSE: 'wasdMouse',
    CUSTOM: 'custom'
  });

  const MENU_CURSOR_MODES = Object.freeze({
    NATIVE: 'native',
    BROWSER: 'browser',
    NONE: 'none'
  });

  function normalizeMenuCursor(value) {
    if (value == null || String(value).trim() === '') return MENU_CURSOR_MODES.NATIVE;
    const mode = String(value).trim().toLowerCase();
    return Object.values(MENU_CURSOR_MODES).includes(mode) ? mode : null;
  }

  function normalizeControllerMode(value) {
    const declaration = value && typeof value === 'object' ? value.mode : value;
    const mode = String(declaration || CONTROLLER_MODES.DISABLED).trim().toLowerCase();
    if (mode === 'disabled' || mode === 'none' || mode === 'off') return CONTROLLER_MODES.DISABLED;
    if (mode === 'wasdmouse' || mode === 'wasd-mouse' || mode === 'wasd+mouse') return CONTROLLER_MODES.WASD_MOUSE;
    if (mode === 'custom') return CONTROLLER_MODES.CUSTOM;
    return null;
  }

  function validateAdapterContract(gameConfig, adapter) {
    const config = gameConfig || {};
    const seam = adapter || {};
    const errors = [];
    const requireMethod = (name, reason) => {
      if (typeof seam[name] !== 'function') errors.push(`${name}() is required ${reason}.`);
    };

    requireMethod('start', 'to start the native runtime');
    const menuCursor = normalizeMenuCursor(config.menuCursor);
    if (!menuCursor) errors.push('menuCursor must be native, browser, or none.');
    if (config.nativeManaged === true) {
      requireMethod('resize', 'when nativeManaged is enabled');
    }
    if (config.pointerWidth != null || config.pointerHeight != null || config.pointerFit != null) {
      requireMethod('pointerMove', 'when native menu pointer coordinates are declared');
      requireMethod('pointerButton', 'when native menu pointer coordinates are declared');
    }
    if (config.pointerLock !== false) {
      requireMethod('readEngineState', 'when gameplay pointer capture is enabled');
      requireMethod('captureLost', 'so Escape and pointer-lock loss return control to the native menu');
    }
    const controllerMode = normalizeControllerMode(config.controller);
    if (!controllerMode) {
      errors.push('controller.mode must be disabled, wasdMouse, or custom.');
    } else if (controllerMode !== CONTROLLER_MODES.DISABLED) {
      requireMethod('controllerFrame', `when controller mode is ${controllerMode}`);
      requireMethod('controllerChanged', `so ${controllerMode} input releases held actions on disable or disconnect`);
    }

    if (errors.length) {
      throw new Error(`Game adapter contract failed:\n- ${errors.join('\n- ')}`);
    }
    return Object.freeze({
      valid: true,
      nativeResize: config.nativeManaged === true,
      absolutePointer: config.pointerWidth != null || config.pointerHeight != null || config.pointerFit != null,
      pointerCapture: config.pointerLock !== false,
      controllerMode
    });
  }

  function normalizeDisplayMode(value) {
    const mode = String(value || '').toLowerCase();
    if (mode === '4:3' || mode === '4x3' || mode === 'four-three') return DISPLAY_MODES.FOUR_THREE;
    if (mode === '16:9' || mode === '16x9' || mode === 'sixteen-nine') return DISPLAY_MODES.SIXTEEN_NINE;
    if (mode === 'dynamic' || mode === 'viewport' || mode === 'full') return DISPLAY_MODES.DYNAMIC;
    return null;
  }

  function resolveDisplayRect(viewWidth, viewHeight, mode, options) {
    const width = Math.max(1, positive(viewWidth, 1));
    const height = Math.max(1, positive(viewHeight, 1));
    const displayMode = normalizeDisplayMode(mode) || DISPLAY_MODES.FOUR_THREE;
    const config = options || {};
    if (displayMode === DISPLAY_MODES.FOUR_THREE) {
      return Object.freeze({ ...fitRect(width, height, 4 / 3, 'contain'), displayMode, nativeSynchronized: true });
    }
    if (displayMode === DISPLAY_MODES.SIXTEEN_NINE) {
      return Object.freeze({ ...fitRect(width, height, 16 / 9, 'contain'), displayMode, nativeSynchronized: true });
    }

    const bufferWidth = positive(config.bufferWidth, 0);
    const bufferHeight = positive(config.bufferHeight, 0);
    const nativeManaged = Boolean(config.nativeManaged);
    const requestedAspect = width / height;
    const bufferAspect = bufferWidth && bufferHeight ? bufferWidth / bufferHeight : 0;
    // Even a quarter-percent mismatch is visible on circles, faces, and HUD
    // elements. Allow only sub-pixel rounding noise by default.
    const tolerance = positive(config.aspectTolerance, 0.0005);
    const nativeSynchronized = !nativeManaged || !bufferAspect ||
      Math.abs(bufferAspect - requestedAspect) / requestedAspect <= tolerance;

    // A natively managed renderer may take a frame (or a vid_restart) to
    // allocate its requested backbuffer. Preserve the last valid native
    // aspect until that happens instead of stretching it across the viewport.
    const immediate = config.resizeTransition === 'immediate';
    const rect = nativeSynchronized || immediate ? { width, height } : fitRect(width, height, bufferAspect, 'contain');
    return Object.freeze({ ...rect, displayMode, nativeSynchronized });
  }

  function element(value, fallbackSelector) {
    if (value && typeof value !== 'string') return value;
    return document.querySelector(value || fallbackSelector);
  }

  function resolveDeployment(options) {
    const config = options || {};
    const variants = config.variants || {};
    const keys = Object.keys(variants);
    if (!keys.length) throw new Error('At least one game variant is required.');

    const selector = element(config.selector, null);
    const queryKey = config.queryKey || 'game';
    const params = new URLSearchParams(location.search);
    const injected = String(
      config.variant ||
      globalThis.WASM_GAME_VARIANT ||
      document.querySelector('meta[name="wasm-game-variant"]')?.content ||
      ''
    ).toLowerCase();
    const locked = injected && injected !== 'suite';
    const requested = locked ? injected : String(params.get(queryKey) || '').toLowerCase();
    const fallback = keys.includes(config.defaultVariant) ? config.defaultVariant : keys[0];
    const variant = keys.includes(requested) ? requested : fallback;

    if (locked && !keys.includes(injected)) {
      throw new Error(`Unknown locked game variant: ${injected}`);
    }
    if (selector) {
      selector.value = variant;
      const wrapper = selector.closest('[data-shell-variant], label');
      if (wrapper) wrapper.hidden = Boolean(locked);
    }
    document.documentElement.dataset.wasmGameMode = locked ? 'single' : 'suite';
    document.documentElement.dataset.wasmGameVariant = variant;

    return Object.freeze({
      mode: locked ? 'single' : 'suite',
      locked: Boolean(locked),
      variant,
      value: variants[variant],
      variants: Object.freeze({ ...variants })
    });
  }

  function detectCapabilities() {
    const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    let webgl = false;
    let webgl2 = false;
    try { webgl2 = Boolean(canvas?.getContext('webgl2')); } catch (_) {}
    try { webgl = webgl2 || Boolean(canvas?.getContext('webgl') || canvas?.getContext('experimental-webgl')); } catch (_) {}
    return Object.freeze({
      wasm: typeof WebAssembly === 'object',
      webgl,
      webgl2,
      audio: typeof AudioContext === 'function' || typeof webkitAudioContext === 'function',
      gamepad: typeof globalThis.navigator?.getGamepads === 'function',
      pointerLock: typeof document !== 'undefined' && 'pointerLockElement' in document,
      workers: typeof Worker === 'function',
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function' && Boolean(globalThis.crossOriginIsolated),
      indexedDb: Boolean(globalThis.indexedDB),
      persistentStorage: Boolean(globalThis.navigator?.storage?.persist),
      desktop: !globalThis.matchMedia?.('(pointer: coarse)').matches && positive(globalThis.screen?.width, 0) >= 900
    });
  }

  // Explicit launch settings are variant-scoped and allowlisted against the
  // actual manifest. Never pass arbitrary URL values through to engine commands.
  function readLaunchPreferences(config, search, variant) {
    const params = new URLSearchParams(search || '');
    if (params.get('wgGame') !== String(variant)) return Object.freeze({});
    const result = {};
    const advanced = config.graphics !== false && config.advanced !== false;
    const profile = params.get('wgProfile');
    if (config.graphics !== false && (config.profiles || [{ value: 'default' }]).some(item => String(item.value) === profile)) result.qualityProfile = profile;
    const fps = params.get('wgFps');
    if (advanced && config.fps !== false && fps && /^\d+$/.test(fps) && (config.fpsTargets || [60]).includes(Number(fps))) result.targetFps = Number(fps);
    if (config.identity !== false && params.has('wgPlayer')) result.playerName = params.get('wgPlayer').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32) || 'Player';
    for (const [key, query, enabled] of [
      ['fullscreen', 'wgFullscreen', config.fullscreen !== false],
      ['dynamicQuality', 'wgDynamicQuality', advanced && config.dynamicQuality !== false]
    ]) {
      const value = params.get(query);
      if (enabled && (value === '0' || value === '1')) result[key] = value === '1';
    }
    const controller = params.get('wgController');
    if (['wasdMouse', 'custom'].includes(normalizeControllerMode(config.controller)) && ['disabled', 'auto'].includes(controller)) result.controller = controller;
    return Object.freeze(result);
  }

  function createPreferences(options) {
    const config = options || {};
    const namespace = String(config.namespace || 'wasm-game').replace(/[^a-z0-9._-]/gi, '-');
    const storageKey = `wasm-game-preferences:${namespace}`;
    const fields = {
      playerName: element(config.playerName, '[data-shell-player-name]'),
      qualityProfile: element(config.qualityProfile, '[data-shell-quality-profile]'),
      targetFps: element(config.targetFps, '[data-shell-target-fps]'),
      dynamicQuality: element(config.dynamicQuality, '[data-shell-dynamic-quality]'),
      fullscreen: element(config.fullscreen, '[data-shell-launch-fullscreen]'),
      controller: element(config.controller, '[data-shell-controller-select]')
    };

    function values() {
      return Object.freeze({
        playerName: String(fields.playerName?.value || config.defaults?.playerName || 'Player').trim().slice(0, 32) || 'Player',
        qualityProfile: String(fields.qualityProfile?.value || config.defaults?.qualityProfile || 'default'),
        targetFps: Number(fields.targetFps?.value || config.defaults?.targetFps || 60),
        dynamicQuality: fields.dynamicQuality ? Boolean(fields.dynamicQuality.checked) : Boolean(config.defaults?.dynamicQuality),
        fullscreen: fields.fullscreen ? Boolean(fields.fullscreen.checked) : Boolean(config.defaults?.fullscreen),
        controller: String(fields.controller?.value || config.defaults?.controller || 'disabled')
      });
    }

    // A launch URL supplies temporary field values. Play still publishes the
    // whole effective selection to the adapter, but only user edits belong in
    // the player's saved settings. Keep the last snapshot for submit without
    // a change event and for retries when storage is temporarily unavailable.
    const overrides = { ...(config.overrides || {}) };
    const temporary = Object.keys(overrides).length > 0;
    let previous;

    function save() {
      const current = values();
      try {
        if (!temporary) {
          localStorage.setItem(storageKey, JSON.stringify(current));
        } else {
          const edits = Object.keys(current).filter(name => current[name] !== previous[name]);
          if (edits.length) {
            const stored = readStored();
            for (const name of edits) stored[name] = current[name];
            localStorage.setItem(storageKey, JSON.stringify(stored));
            for (const name of edits) delete overrides[name];
            previous = current;
          }
        }
      } catch (_) {}
      config.onChange?.(current);
      return current;
    }

    function readStored() {
      const legacyKey = config.legacyNamespace && `wasm-game-preferences:${String(config.legacyNamespace).replace(/[^a-z0-9._-]/gi, '-')}`;
      const stored = JSON.parse(localStorage.getItem(storageKey) || (legacyKey && localStorage.getItem(legacyKey)) || '{}');
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    }

    function load() {
      let stored = {};
      try { stored = readStored(); } catch (_) {}
      const merged = { ...(config.defaults || {}), ...stored, ...overrides };
      for (const name of ['qualityProfile', 'targetFps']) {
        const choices = fields[name]?.options;
        if (choices?.length && !Array.from(choices).some(option => option.value === String(merged[name]))) {
          merged[name] = Array.from(choices).some(option => option.value === String(config.defaults?.[name]))
            ? config.defaults[name] : choices[0].value;
        }
      }
      for (const name of ['dynamicQuality', 'fullscreen']) if (typeof merged[name] !== 'boolean') merged[name] = Boolean(config.defaults?.[name]);
      if (fields.playerName && merged.playerName) fields.playerName.value = String(merged.playerName).slice(0, 32);
      if (fields.qualityProfile && merged.qualityProfile) fields.qualityProfile.value = String(merged.qualityProfile);
      if (fields.targetFps && merged.targetFps) fields.targetFps.value = String(merged.targetFps);
      if (fields.dynamicQuality && merged.dynamicQuality !== undefined) fields.dynamicQuality.checked = Boolean(merged.dynamicQuality);
      if (fields.fullscreen && merged.fullscreen !== undefined) fields.fullscreen.checked = Boolean(merged.fullscreen);
      if (fields.controller && merged.controller) {
        const selectedController = String(merged.controller);
        if (!Array.from(fields.controller.options || []).some(option => option.value === selectedController) &&
            selectedController.startsWith('device:')) {
          const option = (fields.controller.ownerDocument || globalThis.document)?.createElement?.('option');
          if (option) {
            option.value = selectedController;
            option.textContent = 'Selected controller (disconnected)';
            fields.controller.appendChild(option);
          }
        }
        fields.controller.value = selectedController;
      }
      previous = values();
      return previous;
    }

    for (const field of Object.values(fields).filter(Boolean)) field.addEventListener('change', save);
    load();
    return Object.freeze({ namespace, storageKey, fields: Object.freeze(fields), values, load, save });
  }

  function controllerDeadzone(value, deadzone) {
    const input = Math.max(-1, Math.min(1, Number(value) || 0));
    const threshold = Math.max(0, Math.min(0.95, Number(deadzone) || 0));
    const magnitude = Math.abs(input);
    if (magnitude <= threshold) return 0;
    return Math.sign(input) * ((magnitude - threshold) / (1 - threshold));
  }

  function controllerDeviceKey(gamepad, slot = 1) {
    const identity = `${String(gamepad?.id || '')}\u0000${String(gamepad?.mapping || '')}` +
      (slot === 1 ? '' : `\u0000${slot}`);
    let hash = 2166136261;
    for (let index = 0; index < identity.length; index += 1) {
      hash ^= identity.charCodeAt(index);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `device:${hash.toString(16).padStart(8, '0')}`;
  }

  function controllerButtonValue(button) {
    const value = typeof button === 'number' ? button : button?.value ?? (button?.pressed ? 1 : 0);
    return Math.max(0, Math.min(1, Number(value) || 0));
  }

  function snapshotGamepad(gamepad, slot) {
    if (!gamepad) return null;
    const id = String(gamepad.id || `Controller ${Number(gamepad.index) + 1}`);
    return Object.freeze({
      index: Number(gamepad.index),
      key: controllerDeviceKey(gamepad, slot),
      slot, id,
      label: slot === 1 ? id : `${id} (${slot})`,
      mapping: String(gamepad.mapping || ''),
      connected: gamepad.connected !== false,
      timestamp: Number(gamepad.timestamp) || 0,
      axes: Object.freeze(Array.from(gamepad.axes || [], value => Math.max(-1, Math.min(1, Number(value) || 0)))),
      buttons: Object.freeze(Array.from(gamepad.buttons || [], button => Object.freeze({
        pressed: typeof button === 'number' ? button >= 0.5 : Boolean(button?.pressed),
        touched: typeof button === 'number' ? button > 0 : Boolean(button?.touched),
        value: controllerButtonValue(button)
      })))
    });
  }

  function normalizeWasdMouseController(gamepad, options) {
    const config = options || {};
    const moveDeadzone = Number(config.moveDeadzone ?? config.deadzone ?? 0.18);
    const lookDeadzone = Number(config.lookDeadzone ?? config.deadzone ?? 0.14);
    const scale = Number(config.lookSensitivity ?? 1);
    const sensitivity = Number.isFinite(scale) ? Math.max(0.01, Math.min(10, scale)) : 1;
    const axis = index => Number(gamepad?.axes?.[index]) || 0;
    const button = index => controllerButtonValue(gamepad?.buttons?.[index]);
    const moveX = controllerDeadzone(axis(0), moveDeadzone);
    const moveY = controllerDeadzone(axis(1), moveDeadzone);
    const lookX = controllerDeadzone(axis(2), lookDeadzone) * sensitivity;
    const lookY = controllerDeadzone(axis(3), lookDeadzone) * sensitivity * (config.invertY ? -1 : 1);
    return Object.freeze({
      moveX,
      moveY,
      lookX,
      lookY,
      forward: Math.max(0, -moveY, button(12)),
      backward: Math.max(0, moveY, button(13)),
      left: Math.max(0, -moveX, button(14)),
      right: Math.max(0, moveX, button(15)),
      jump: button(0),
      crouch: button(1),
      reload: button(2),
      weapon: button(3),
      previousWeapon: button(4),
      nextWeapon: button(5),
      altAttack: button(6),
      attack: button(7),
      scoreboard: button(8),
      menu: button(9),
      sprint: button(10),
      melee: button(11)
    });
  }

  function createControllerManager(options) {
    const config = options || {};
    const mode = normalizeControllerMode(config.mode || config.controller || config);
    if (!mode) throw new Error('Controller mode must be disabled, wasdMouse, or custom.');
    const navigatorTarget = config.navigatorTarget || globalThis.navigator;
    const eventTarget = config.eventTarget || globalThis.window;
    const documentTarget = config.documentTarget || eventTarget?.document || globalThis.document;
    const requestFrame = config.requestAnimationFrame || globalThis.requestAnimationFrame;
    const cancelFrame = config.cancelAnimationFrame || globalThis.cancelAnimationFrame;
    let selection = String(config.selection || config.defaultSelection || (mode === CONTROLLER_MODES.DISABLED ? 'disabled' : 'auto'));
    let controllers = Object.freeze([]);
    let activeIndex = null;
    let supported = typeof navigatorTarget?.getGamepads === 'function';
    let focused = false;
    let frame = null;
    let running = false;
    let signature = '';
    let lastFrameAt = null;

    function availableGamepads() {
      supported = typeof navigatorTarget?.getGamepads === 'function';
      if (mode === CONTROLLER_MODES.DISABLED || !supported) return [];
      try {
        // An embedding page can expose the API but disallow its use.
        const pads = navigatorTarget.getGamepads();
        return Array.from(pads || []).filter(gamepad => gamepad && gamepad.connected !== false);
      } catch (_) {
        supported = false;
        return [];
      }
    }

    function snapshots(gamepads) {
      if (!gamepads.length && !controllers.length) return controllers;
      // Browsers expose no serial number. Retain each same-model device's
      // ordinal while connected, even if a lower browser index disappears.
      const retained = gamepads.map(pad => controllers.find(old =>
        old.index === pad.index && old.key === controllerDeviceKey(pad, old.slot)));
      const used = new Set(retained.filter(Boolean).map(pad => pad.key));
      return Object.freeze(gamepads.map((pad, index) => {
        let slot = retained[index]?.slot;
        if (!slot) {
          slot = 1;
          while (used.has(controllerDeviceKey(pad, slot))) slot++;
        }
        const snapshot = snapshotGamepad(pad, slot);
        used.add(snapshot.key);
        return snapshot;
      }));
    }

    function hasActivity(pad, previous) {
      return pad.axes.some((value, i) => Math.abs(value) > 0.2 && Math.abs(previous?.axes[i] ?? 0) <= 0.2) ||
        pad.buttons.some((button, i) => (button.pressed && !previous?.buttons[i]?.pressed) ||
          (button.value > 0.2 && (previous?.buttons[i]?.value ?? 0) <= 0.2));
    }

    function selectedGamepad(gamepads, current) {
      if (!running || !focused || documentTarget?.hidden || selection === 'disabled') return null;
      if (selection.startsWith('device:')) {
        return gamepads.find(gamepad => gamepad.key === selection) || null;
      }
      if (gamepads.length <= 1) return gamepads[0] || null;
      // A newly pressed button must win over a held stick, regardless of
      // device enumeration order. Keep the same device during idle frames.
      const recent = gamepads.slice().sort((left, right) => right.timestamp - left.timestamp);
      const active = gamepads.find(pad => pad.index === current?.index && pad.key === current.key);
      return recent.find(pad => hasActivity(pad, controllers.find(old => old.key === pad.key && old.index === pad.index))) ||
        (active && hasActivity(active) ? active : null) || recent.find(pad => hasActivity(pad)) ||
        active || recent[0] || null;
    }

    function state() {
      return Object.freeze({
        mode,
        supported,
        selection,
        activeIndex,
        connected: controllers.length > 0,
        controllers
      });
    }

    function publishChange() {
      const detail = state();
      config.onChange?.(detail);
      if (typeof globalThis.CustomEvent === 'function') {
        eventTarget?.dispatchEvent?.(new CustomEvent('wasm-game-framework-controller-change', { detail }));
      }
    }

    function release() {
      lastFrameAt = null;
      if (activeIndex === null) return;
      activeIndex = null;
      publishChange();
    }

    function refresh() {
      const current = controllers.find(pad => pad.index === activeIndex);
      const next = snapshots(availableGamepads());
      const selected = selectedGamepad(next, current);
      const nextSignature = `${supported}:${selection}:` + next.map(pad => `${pad.index}:${pad.key}`).join('|');
      const changed = nextSignature !== signature;
      signature = nextSignature;
      controllers = next;
      // Native adapters release held actions on a null index. Deliver this
      // even when auto-detect immediately selects another connected device.
      if (current && (current.index !== selected?.index || current.key !== selected?.key)) {
        release();
        if (!selected || !running) return state();
      }
      if (changed || activeIndex !== (selected?.index ?? null)) {
        activeIndex = selected?.index ?? null;
        publishChange();
      }
      return state();
    }

    function poll(frameTimestamp) {
      frame = null;
      if (!running) return;
      if (focused && !documentTarget?.hidden) {
        if (supported) refresh();
      } else release();
      const gamepad = controllers.find(pad => pad.index === activeIndex);
      if (gamepad) {
        const timestamp = frameTimestamp ?? config.now?.() ?? globalThis.performance?.now?.() ?? Date.now();
        const deltaMs = lastFrameAt === null ? 0 : Math.max(0, Math.min(250, timestamp - lastFrameAt));
        lastFrameAt = timestamp;
        const detail = Object.freeze({
          mode,
          selection,
          timestamp,
          deltaMs,
          gamepad,
          actions: mode === CONTROLLER_MODES.WASD_MOUSE
            ? normalizeWasdMouseController(gamepad, config)
            : null
        });
        config.onFrame?.(detail);
        if (typeof globalThis.CustomEvent === 'function') {
          eventTarget?.dispatchEvent?.(new CustomEvent('wasm-game-framework-controller-frame', { detail }));
        }
      }
      if (running && typeof requestFrame === 'function') frame = requestFrame(poll);
    }

    function blur() {
      focused = false;
      release();
    }

    function focus() {
      focused = true;
      refresh();
    }

    function visibilityChanged() {
      if (documentTarget.hidden) release();
      else refresh();
    }

    function select(value) {
      const next = String(value || 'disabled');
      if (next !== 'auto' && next !== 'disabled' && !/^device:[0-9a-f]{8}$/.test(next)) {
        throw new Error(`Unknown controller selection: ${next}`);
      }
      selection = next;
      return refresh();
    }

    function start() {
      if (running || mode === CONTROLLER_MODES.DISABLED) return false;
      running = true;
      focused = documentTarget?.hasFocus?.() !== false;
      supported = typeof navigatorTarget?.getGamepads === 'function';
      eventTarget?.addEventListener?.('gamepadconnected', refresh);
      eventTarget?.addEventListener?.('gamepaddisconnected', refresh);
      eventTarget?.addEventListener?.('blur', blur);
      eventTarget?.addEventListener?.('focus', focus);
      documentTarget?.addEventListener?.('visibilitychange', visibilityChanged);
      poll();
      return true;
    }

    function stop() {
      if (!running) return;
      running = false;
      eventTarget?.removeEventListener?.('gamepadconnected', refresh);
      eventTarget?.removeEventListener?.('gamepaddisconnected', refresh);
      eventTarget?.removeEventListener?.('blur', blur);
      eventTarget?.removeEventListener?.('focus', focus);
      documentTarget?.removeEventListener?.('visibilitychange', visibilityChanged);
      if (frame !== null && typeof cancelFrame === 'function') cancelFrame(frame);
      frame = null;
      release();
    }

    async function rumble(effect) {
      if (!running || activeIndex === null) return false;
      const current = controllers.find(pad => pad.index === activeIndex);
      const gamepad = availableGamepads().find(value => Number(value.index) === activeIndex);
      if (!gamepad || !current || controllerDeviceKey(gamepad, current.slot) !== current.key) {
        refresh();
        return false;
      }
      const actuator = gamepad?.vibrationActuator || gamepad?.hapticActuators?.[0];
      if (!actuator) return false;
      const request = effect || {};
      try {
        if (typeof actuator.playEffect === 'function') {
          const result = await actuator.playEffect('dual-rumble', {
            duration: Math.max(0, Number(request.duration) || 120),
            startDelay: Math.max(0, Number(request.startDelay) || 0),
            weakMagnitude: Math.max(0, Math.min(1, Number(request.weakMagnitude ?? request.magnitude) || 0)),
            strongMagnitude: Math.max(0, Math.min(1, Number(request.strongMagnitude ?? request.magnitude) || 0))
          });
          return result !== 'preempted';
        }
        if (typeof actuator.pulse === 'function') {
          const result = await actuator.pulse(Math.max(0, Math.min(1, Number(request.magnitude) || 0)), Math.max(0, Number(request.duration) || 120));
          return result !== false;
        }
      } catch (_) {
        // Disconnects or unsupported effects can reject after dispatch.
        return false;
      }
      return false;
    }

    return Object.freeze({ mode, start, stop, refresh, select, rumble, state });
  }

  function requireCapabilities(requirements) {
    const available = detectCapabilities();
    const requested = requirements || { wasm: true };
    const missing = Object.entries(requested)
      .filter(([name, required]) => Boolean(required) && !available[name])
      .map(([name]) => name);
    return Object.freeze({ supported: missing.length === 0, missing: Object.freeze(missing), available });
  }

  function createQualityController(options) {
    const config = options || {};
    const profiles = Array.from(config.profiles || []);
    if (!profiles.length) throw new Error('Dynamic quality needs at least one ordered profile.');
    let index = Math.max(0, Math.min(profiles.length - 1, Number(config.initialIndex) || 0));
    let targetFps = positive(config.targetFps, 60);
    let enabled = Boolean(config.enabled);
    let frame = null;
    let last = null;
    let samples = [];
    let lastChange = 0;
    const sampleCount = Math.max(30, Number(config.sampleCount) || 120);
    const cooldown = Math.max(1000, Number(config.cooldown) || 5000);
    const native = typeof config.getFrameCount === 'function';
    let baseline = null;
    let healthyWindows = 0;

    function apply(reason) {
      config.apply?.(profiles[index], Object.freeze({ index, reason, targetFps }));
    }
    function resetSamples() {
      last = null;
      baseline = null;
      healthyWindows = 0;
      samples = [];
    }
    function measure(now) {
      if (typeof document !== 'undefined' && document.hidden) {
        resetSamples();
        return;
      }
      if (last !== null && (now < last || now - last > 1000)) resetSamples();
      const previous = last;
      last = now;
      if (native) {
        // Count completed engine frames, including batches between browser paints.
        // Rebase when a new level or a restarted engine resets its counter.
        // Costly counters can align reads to this exact animation timestamp.
        const count = config.getFrameCount(now);
        if (!Number.isSafeInteger(count) || count < 0) {
          healthyWindows = 0;
          baseline = null;
          return;
        }
        if (!baseline || count < baseline.count) {
          healthyWindows = 0;
          baseline = { count, now };
          return;
        }
        const elapsed = now - baseline.now;
        if (elapsed < Math.max(500, 1000 * sampleCount / targetFps)) return;
        const fps = (count - baseline.count) * 1000 / elapsed;
        baseline = { count, now };
        return fps;
      }
      if (previous !== null && now > previous) samples.push(1000 / (now - previous));
      if (samples.length < sampleCount) return;
      samples.sort((a, b) => a - b);
      const fps = samples[Math.floor(samples.length * 0.25)];
      samples = [];
      return fps;
    }
    function tick(now) {
      // Callbacks can stop or restart the controller during a sample.
      frame = requestAnimationFrame(tick);
      const fps = measure(now);
      if (fps === undefined) return;
      config.onSample?.({ fps, targetFps, profile: profiles[index], index });
      if (frame === null || !enabled) return;
      // A frame cap prevents the usual above-target headroom signal. Probe
      // one higher level after sustained on-target native delivery.
      if (native) healthyWindows = fps >= targetFps * 0.98 ? healthyWindows + 1 : 0;
      if (now - lastChange < cooldown) return;
      if (fps < targetFps * 0.88 && index < profiles.length - 1) {
        index += 1;
        lastChange = now;
        apply('performance');
      } else if ((fps > targetFps * 1.08 || healthyWindows >= 3) && index > 0) {
        healthyWindows = 0;
        index -= 1;
        lastChange = now;
        apply('headroom');
      }
    }
    return Object.freeze({
      start() { if (frame === null) frame = requestAnimationFrame(tick); },
      stop() { if (frame !== null) cancelAnimationFrame(frame); frame = null; resetSamples(); },
      setEnabled(value) { enabled = Boolean(value); healthyWindows = 0; },
      setTargetFps(value) {
        const next = positive(value, targetFps);
        if (next !== targetFps) resetSamples();
        targetFps = next;
      },
      setProfile(next) {
        const nextIndex = typeof next === 'number' ? next : profiles.indexOf(next);
        if (nextIndex < 0 || nextIndex >= profiles.length) throw new Error(`Unknown quality profile: ${next}`);
        index = nextIndex;
        resetSamples();
        apply('manual');
      },
      state() { return Object.freeze({ enabled, targetFps, profile: profiles[index], index }); }
    });
  }

  function persistenceName(value) {
    return String(value || 'wasm-game').trim().replace(/[^a-z0-9._-]/gi, '-').replace(/^-+|-+$/g, '') || 'wasm-game';
  }

  function persistenceRoot(value, fallback) {
    const source = String(value || fallback || '/persistent/wasm-game').trim();
    if (!source.startsWith('/') || source.includes('\\') || source.includes('\0')) {
      throw new Error('The persistent filesystem root must be an absolute virtual path.');
    }
    const segments = source.split('/').filter(Boolean);
    if (segments.some(segment => segment === '.' || segment === '..')) {
      throw new Error('The persistent filesystem root cannot contain traversal segments.');
    }
    return `/${segments.join('/')}`;
  }

  function resolvePersistenceRoot(value, options) {
    const config = options || {};
    const namespace = persistenceName(config.namespace);
    const variant = persistenceName(config.variant || 'game');
    const template = String(value || '/persistent/{namespace}');
    return persistenceRoot(template
      .replaceAll('{namespace}', namespace)
      .replaceAll('{variant}', variant));
  }

  function ensureFsDirectory(FS, directory) {
    const root = String(directory || '/').replace(/\/$/, '') || '/';
    if (typeof FS.mkdirTree === 'function') {
      FS.mkdirTree(root);
      return;
    }
    if (typeof FS.createPath !== 'function') throw new Error('The Emscripten filesystem cannot create persistent directories.');
    let parent = '/';
    for (const segment of root.split('/').filter(Boolean)) {
      try { FS.createPath(parent, segment, true, true); } catch (error) {
        if (!/exist/i.test(String(error && error.message))) throw error;
      }
      parent = parent === '/' ? `/${segment}` : `${parent}/${segment}`;
    }
  }

  function createPersistentFs(options) {
    const config = options || {};
    const FS = config.FS;
    const namespace = persistenceName(config.namespace);
    const root = persistenceRoot(config.root, `/persistent/${namespace}`);
    const visibilityTarget = config.visibilityTarget || globalThis.document;
    const pageTarget = config.pageTarget || globalThis.window;
    const debounceMs = Math.max(0, Number(config.debounceMs ?? 750) || 0);
    const intervalMs = config.intervalMs === 0 ? 0 : Math.max(1000, Number(config.intervalMs) || 5000);
    if (!FS) throw new Error('An Emscripten FS instance is required.');
    let initialized = false;
    let supported = null;
    let dirty = false;
    let writeRevision = 0;
    let destroyed = false;
    let discarded = false;
    let listenersAttached = false;
    let saveTimer = 0;
    let intervalTimer = 0;
    let syncTail = Promise.resolve();
    let initializePromise = null;
    let lastSavedAt = 0;
    let lastError = null;

    function snapshot() {
      return Object.freeze({ namespace, root, initialized, supported, dirty, lastSavedAt, lastError });
    }

    function publish() {
      config.onStatus?.(snapshot());
    }

    function sync(populate) {
      const operation = syncTail.then(() => new Promise((resolve, reject) => {
        // Discard can cancel queued copies. IDBFS has no cancellation or
        // rollback API for a syncfs operation that has already started.
        if (discarded) return resolve();
        FS.syncfs(Boolean(populate), error => error ? reject(error) : resolve());
      }));
      syncTail = operation.catch(() => undefined);
      return operation;
    }

    function reportError(error) {
      lastError = String(error?.message || error);
      config.onError?.(error);
      publish();
    }

    async function save() {
      if (!initialized || supported !== true || destroyed) return false;
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = 0;
      }
      const revision = writeRevision;
      try {
        await sync(false);
        if (discarded) return false;
        // A later native write may have missed this IDBFS snapshot.
        if (revision === writeRevision) dirty = false;
        lastSavedAt = Date.now();
        lastError = null;
        publish();
        return true;
      } catch (error) {
        if (discarded) return false;
        reportError(error);
        throw error;
      }
    }

    function requestSave() {
      if (!initialized || supported !== true || destroyed || saveTimer) return;
      saveTimer = setTimeout(() => {
        saveTimer = 0;
        save().catch(() => undefined);
      }, debounceMs);
    }

    function markDirty() {
      if (destroyed) return false;
      writeRevision += 1;
      dirty = true;
      publish();
      requestSave();
      return true;
    }

    function onVisibilityChange() {
      if (visibilityTarget?.visibilityState === 'hidden') save().catch(() => undefined);
    }

    function flushForPageExit() {
      save().catch(() => undefined);
    }

    function attachLifecycle() {
      if (listenersAttached || config.autoSave === false) return;
      visibilityTarget?.addEventListener?.('visibilitychange', onVisibilityChange);
      pageTarget?.addEventListener?.('pagehide', flushForPageExit);
      pageTarget?.addEventListener?.('beforeunload', flushForPageExit);
      if (intervalMs) intervalTimer = setInterval(() => save().catch(() => undefined), intervalMs);
      listenersAttached = true;
    }

    function detachLifecycle() {
      if (!listenersAttached) return;
      visibilityTarget?.removeEventListener?.('visibilitychange', onVisibilityChange);
      pageTarget?.removeEventListener?.('pagehide', flushForPageExit);
      pageTarget?.removeEventListener?.('beforeunload', flushForPageExit);
      if (intervalTimer) clearInterval(intervalTimer);
      intervalTimer = 0;
      listenersAttached = false;
    }

    async function initialize() {
      if (destroyed) return false;
      if (initialized) return supported === true;
      if (initializePromise) return initializePromise;
      initializePromise = (async () => {
        const idbfs = FS.filesystems?.IDBFS;
        if (!idbfs || typeof FS.mount !== 'function' || typeof FS.syncfs !== 'function') {
          initialized = true;
          supported = false;
          publish();
          return false;
        }
        ensureFsDirectory(FS, root);
        try { FS.mount(idbfs, {}, root); } catch (error) {
          // A failed populate leaves the filesystem mounted. Optimized
          // Emscripten builds can report EBUSY (10) without any message.
          // Confirm the original IDBFS at this exact root before retrying.
          const legacyBusy = /mounted|busy/i.test(String(error?.message));
          if (!legacyBusy && error?.errno !== 10) throw error;
          if (typeof FS.lookupPath === 'function') {
            let existing;
            try { existing = FS.lookupPath(root, { follow_mount: false })?.node?.mounted; } catch (_) {}
            if (existing?.type !== idbfs || existing.mountpoint !== root) throw error;
          } else if (!legacyBusy) throw error;
        }
        try {
          await sync(true);
          if (destroyed) return false;
          initialized = true;
          supported = true;
          lastError = null;
          attachLifecycle();
          publish();
          if (config.requestDurability !== false) {
            void requestStorageDurability({ timeoutMs: config.durabilityTimeoutMs });
          }
          return true;
        } catch (error) {
          if (discarded) return false;
          initialized = false;
          supported = true;
          reportError(error);
          throw error;
        }
      })();
      try { return await initializePromise; } finally { initializePromise = null; }
    }

    async function reload() {
      if (!initialized || supported !== true || destroyed) return false;
      const revision = writeRevision;
      await sync(true);
      if (discarded) return false;
      if (revision === writeRevision) dirty = false;
      publish();
      return true;
    }

    function detach() {
      destroyed = true;
      detachLifecycle();
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = 0;
    }

    function discard() {
      discarded = true;
      detach();
    }

    async function destroy() {
      if (destroyed) return;
      const flush = initialized && supported === true ? save() : null;
      detach();
      if (flush) await flush.catch(() => undefined);
    }

    return Object.freeze({ namespace, root, initialize, markDirty, save, reload, discard, destroy, status: snapshot });
  }

  function createPersistenceManager(options) {
    const config = options || {};
    const namespace = persistenceName(config.namespace);
    const root = persistenceRoot(config.root, `/persistent/${namespace}`);
    const mounts = new Set();
    const attaching = new Set();

    async function attach(FS, overrides) {
      const mount = createPersistentFs({ ...config, ...(overrides || {}), FS, namespace, root: overrides?.root || root });
      attaching.add(mount);
      try {
        const supported = await mount.initialize();
        if (!attaching.has(mount)) throw new Error('Persistence mount was destroyed during restore.');
        if (!supported && config.allowUnsupported !== true && overrides?.allowUnsupported !== true) {
          await mount.destroy();
          throw new Error('This engine build does not expose Emscripten IDBFS save/config persistence.');
        }
        mounts.add(mount);
        return mount;
      } finally {
        attaching.delete(mount);
      }
    }

    async function save() {
      return Promise.all(Array.from(mounts, mount => mount.save()));
    }

    function markDirty() {
      for (const mount of mounts) mount.markDirty();
    }

    function takeMounts() {
      // A new engine may retry with the same manager but a different FS.
      const retiring = [...mounts, ...attaching];
      attaching.clear();
      mounts.clear();
      return retiring;
    }

    function discard() {
      // Fatal exit: detach before the next pagehide or autosave can flush.
      for (const mount of takeMounts()) mount.discard();
    }

    async function destroy() {
      await Promise.all(takeMounts().map(mount => mount.destroy()));
    }

    function status() {
      return Object.freeze({ namespace, root, attached: mounts.size, mounts: Object.freeze(Array.from(mounts, mount => mount.status())) });
    }

    return Object.freeze({ namespace, root, attach, markDirty, save, discard, destroy, status });
  }

  function createDiagnostics(options) {
    const config = options || {};
    const lines = [];
    const limit = Math.max(50, Number(config.limit) || 1000);
    function write(level, value) {
      const line = Object.freeze({ at: Date.now(), level, message: String(value && value.stack || value) });
      lines.push(line);
      if (lines.length > limit) lines.splice(0, lines.length - limit);
      config.onLine?.(line);
      return line;
    }
    function onError(event) { config.onCrash?.(write('error', event.error || event.message)); }
    function onRejection(event) { config.onCrash?.(write('error', event.reason || 'Unhandled rejection')); }
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return Object.freeze({
      log: value => write('log', value),
      warn: value => write('warn', value),
      error: value => write('error', value),
      lines: () => Object.freeze(lines.slice()),
      destroy() {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
      }
    });
  }

  const DEFAULT_DURABILITY_TIMEOUT_MS = 1500;

  async function settleBrowserStorageOperation(operation, timeoutMs) {
    let timer = 0;
    const bounded = new Promise(resolve => {
      timer = setTimeout(() => resolve(Object.freeze({ settled: false, value: undefined })), timeoutMs);
    });
    const invoked = Promise.resolve().then(operation).then(
      value => Object.freeze({ settled: true, value }),
      () => Object.freeze({ settled: true, value: undefined })
    );
    try {
      return await Promise.race([invoked, bounded]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function requestStorageDurability(options) {
    const config = options || {};
    const storage = config.storage === undefined ? globalThis.navigator?.storage : config.storage;
    if (!storage) return false;
    const requestedTimeout = Number(config.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout >= 0
      ? requestedTimeout : DEFAULT_DURABILITY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());

    if (typeof storage.persisted === 'function') {
      const known = await settleBrowserStorageOperation(() => storage.persisted(), remaining());
      if (!known.settled) return false;
      if (known.value === true) return true;
    }
    if (typeof storage.persist !== 'function') return false;
    const requested = await settleBrowserStorageOperation(() => storage.persist(), remaining());
    return requested.settled && requested.value === true;
  }

  const memoryDataCaches = new Map();

  // The scoped install worker sets this only for a verified installed release.
  // Owner files already persist in the install, independently of player saves.
  const installedPackage = false;

  function createDataCache(options) {
    const config = options || {};
    const namespace = String(config.namespace || '').trim();
    const version = String(config.version || '1');
    if (!namespace || !/^[a-z0-9][a-z0-9._-]*$/i.test(namespace)) {
      throw new Error('Data cache namespace must use letters, numbers, dots, underscores, or dashes.');
    }

    const databaseName = `wasm-game-data:${namespace}`;
    const indexedDB = config.memoryOnly ? null : globalThis.indexedDB;
    const memory = (!config.memoryOnly && memoryDataCaches.get(databaseName)) || new Map();
    const inflight = new Map();
    if (!config.memoryOnly) memoryDataCaches.set(databaseName, memory);
    let databasePromise;

    function openDatabase() {
      if (!indexedDB) return Promise.resolve(null);
      if (databasePromise) return databasePromise;
      const invalidate = () => {
        if (databasePromise === opening) databasePromise = undefined;
      };
      const opening = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'key' });
        };
        request.onsuccess = () => {
          const db = request.result;
          // A blocked open may still succeed after the caller has retried.
          if (databasePromise !== opening) {
            db.close();
            return;
          }
          db.onclose = invalidate;
          db.onversionchange = () => {
            invalidate();
            db.close();
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error || new Error(`Could not open ${databaseName}.`));
        request.onblocked = () => reject(new Error(`Opening ${databaseName} was blocked by another tab.`));
      });
      databasePromise = opening;
      opening.catch(invalidate);
      return opening;
    }

    async function transaction(mode, operation, retry = true) {
      const opening = openDatabase();
      const db = await opening;
      if (!db) return operation(null);
      let tx;
      try {
        tx = db.transaction('files', mode);
      } catch (error) {
        // A close can race a queued caller. Never replay an issued write.
        if (error.name !== 'InvalidStateError') throw error;
        if (databasePromise === opening) databasePromise = undefined;
        if (retry) return transaction(mode, operation, false);
        throw error;
      }
      return new Promise((resolve, reject) => {
        // Resolve only after commit. Both error paths reject the same promise
        // because an aborted transaction will never emit complete.
        const request = operation(tx.objectStore('files'));
        request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction was aborted.'));
      });
    }

    function normalizedKey(key) {
      const value = String(key || '').trim().toLowerCase();
      if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
        throw new Error(`Invalid owner-data cache key: ${key}`);
      }
      return value;
    }

    function asFile(record) {
      const options = { type: record.type || record.blob.type || '', lastModified: record.lastModified || 0 };
      if (typeof File === 'function') return new File([record.blob], record.name || record.key, options);
      const blob = record.blob.slice(0, record.blob.size, options.type);
      Object.defineProperty(blob, 'name', { value: record.name || record.key });
      return blob;
    }

    async function get(key) {
      const normalized = normalizedKey(key);
      let record;
      if (!indexedDB) {
        record = memory.get(normalized);
      } else {
        record = await transaction('readonly', store => store.get(normalized));
      }
      if (!record) return null;
      if (record.version !== version || !(record.blob instanceof Blob)) {
        await remove(normalized);
        return null;
      }
      return Object.freeze({
        key: normalized,
        file: asFile(record),
        metadata: Object.freeze({ ...(record.metadata || {}) }),
        storedAt: record.storedAt,
        cached: true
      });
    }

    async function put(key, value, metadata) {
      const normalized = normalizedKey(key);
      const source = value && value.file ? value.file : value;
      const blob = source instanceof Blob ? source : new Blob([source]);
      const record = {
        key: normalized,
        version,
        blob,
        name: source && source.name ? String(source.name) : normalized,
        type: source && source.type ? String(source.type) : blob.type,
        lastModified: Number(source && source.lastModified) || 0,
        storedAt: Date.now(),
        metadata: { ...(metadata || {}) }
      };
      if (!indexedDB) {
        memory.set(normalized, record);
      } else {
        await transaction('readwrite', store => store.put(record));
      }
      return Object.freeze({
        key: normalized,
        file: asFile(record),
        metadata: Object.freeze({ ...record.metadata }),
        storedAt: record.storedAt,
        cached: false
      });
    }

    async function remove(key) {
      const normalized = normalizedKey(key);
      memory.delete(normalized);
      if (indexedDB) {
        await transaction('readwrite', store => store.delete(normalized));
      }
    }

    async function clear() {
      memory.clear();
      if (indexedDB) {
        await transaction('readwrite', store => store.clear());
      }
    }

    async function getOrLoad(options) {
      const request = options || {};
      const key = normalizedKey(request.key);
      let cached = await get(key);
      if (cached) {
        try {
          if (typeof request.validateCached === 'function') {
            await request.validateCached(cached.file, cached.metadata);
          }
          return cached;
        } catch (error) {
          await remove(key);
          cached = null;
          console.warn(`[WASM data cache] discarded invalid cached ${key}:`, error);
        }
      }
      const existing = inflight.get(key);
      if (existing) {
        try {
          return await existing.pending;
        } catch (error) {
          // A cancelled owner must not cancel another caller sharing the same file.
          checkLoadSignal(request.signal);
          if (!existing.signal?.aborted) throw error;
          return getOrLoad(request);
        }
      }
      if (typeof request.load !== 'function') throw new Error(`No loader was supplied for ${key}.`);

      const pending = (async () => {
        const loaded = await request.load();
        const source = loaded && loaded.file ? loaded.file : loaded;
        const validation = typeof request.validate === 'function' ? await request.validate(source) : null;
        try {
          return await put(key, source, {
            ...(request.metadata || {}),
            ...((loaded && loaded.metadata) || {}),
            ...(validation ? { dataValidation: validation } : {})
          });
        } catch (error) {
          console.warn(`[WASM data cache] ${key} could not be persisted:`, error);
          const blob = source instanceof Blob ? source : new Blob([source]);
          return Object.freeze({ key, file: source, metadata: Object.freeze({}), storedAt: 0, cached: false, blob });
        }
      })();
      inflight.set(key, { pending, signal: request.signal });
      try {
        return await pending;
      } finally {
        inflight.delete(key);
      }
    }

    async function persist() {
      if (config.memoryOnly) return { persisted: false, estimate: null };
      const storage = globalThis.navigator && globalThis.navigator.storage;
      if (!storage) return { persisted: false, estimate: null };
      const timeoutMs = Number.isFinite(Number(config.durabilityTimeoutMs))
        ? Math.max(0, Number(config.durabilityTimeoutMs)) : DEFAULT_DURABILITY_TIMEOUT_MS;
      const persisted = await requestStorageDurability({ storage, timeoutMs });
      let estimate = null;
      if (typeof storage.estimate === 'function') {
        const measured = await settleBrowserStorageOperation(() => storage.estimate(), timeoutMs);
        if (measured.settled) estimate = measured.value || null;
      }
      return { persisted, estimate };
    }

    return Object.freeze({ namespace, version, get, put, remove, clear, getOrLoad, persist });
  }

  function normalizeOwnerName(value) {
    const name = String(value || '').trim().replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (!name || name === '.' || name === '..') throw new Error(`Invalid owner-data filename: ${value}`);
    return name;
  }

  function byteSequence(value) {
    if (value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (typeof value === 'string') return Uint8Array.from(value, character => character.charCodeAt(0) & 255);
    throw new Error('Owner-data magic must be a string, byte array, or Uint8Array.');
  }

  function deepFreezeJson(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const item of Object.values(value)) deepFreezeJson(item);
      Object.freeze(value);
    }
    return value;
  }

  function jsonPolicy(value) {
    if (value === undefined) return Object.freeze({});
    let encoded;
    try { encoded = JSON.stringify(value); } catch (_) { throw new Error('Data-validator policy must be JSON-serializable.'); }
    if (encoded === undefined || encoded.length > 65536) {
      throw new Error('Data-validator policy must be JSON-serializable and no larger than 64 KiB.');
    }
    const decoded = JSON.parse(encoded);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('Data-validator policy must be a JSON object.');
    }
    return deepFreezeJson(decoded);
  }

  function normalizeDataValidatorDeclaration(value) {
    if (value === undefined || value === null || value === false) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Data validator must be an object.');
    }
    const module = String(value.module || '');
    if (!module.startsWith('/') || module.includes('\\') || module.includes('\0') || /[?#]/.test(module)) {
      throw new Error('Data-validator module must be an absolute same-origin path.');
    }
    const segments = module.split('/').slice(1);
    if (!segments.length || segments.some(segment => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..') ||
        !module.endsWith('.mjs')) {
      throw new Error('Data-validator module must name a traversal-safe .mjs file.');
    }
    const exportName = String(value.export || 'default');
    if (exportName !== 'default' && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportName)) {
      throw new Error('Data-validator export must be default or a JavaScript identifier.');
    }
    const version = String(value.version || '1');
    if (!version || version.length > 128 || /[\u0000-\u001f]/.test(version)) {
      throw new Error('Data-validator version must be a non-empty string no longer than 128 characters.');
    }
    const maxReadBytes = value.maxReadBytes === undefined ? 4 * 1024 * 1024 : Number(value.maxReadBytes);
    const maxTotalReadBytes = value.maxTotalReadBytes === undefined || value.maxTotalReadBytes === null
      ? null : Number(value.maxTotalReadBytes);
    if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1 || maxReadBytes > 512 * 1024 * 1024) {
      throw new Error('Data-validator maxReadBytes must be an integer from 1 byte through 512 MiB.');
    }
    if (maxTotalReadBytes !== null &&
        (!Number.isSafeInteger(maxTotalReadBytes) || maxTotalReadBytes < 0 || maxTotalReadBytes > 32 * 1024 * 1024 * 1024)) {
      throw new Error('Data-validator maxTotalReadBytes must be an integer from 0 bytes through 32 GiB.');
    }
    return Object.freeze({
      module,
      export: exportName,
      version,
      policy: jsonPolicy(value.policy),
      maxReadBytes,
      maxTotalReadBytes
    });
  }

  function dataValidatorCacheTag(value) {
    const rule = normalizeDataValidatorDeclaration(value);
    return rule ? JSON.stringify({
      module: rule.module,
      export: rule.export,
      version: rule.version,
      policy: rule.policy,
      maxReadBytes: rule.maxReadBytes,
      maxTotalReadBytes: rule.maxTotalReadBytes
    }) : '';
  }

  function validationText(value, field, maximum) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value);
    if (text.length > maximum || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new Error(`Data-validator ${field} is invalid.`);
    }
    return text;
  }

  function normalizeDataValidatorResult(value) {
    if (!value || typeof value !== 'object' || typeof value.accepted !== 'boolean') {
      throw new Error('Data validator must return an object with an accepted boolean.');
    }
    const error = validationText(value.error, 'error', 1024);
    if (!value.accepted && !error) throw new Error('A rejected data-validator result must include an error.');
    let metadata = null;
    if (value.metadata !== undefined && value.metadata !== null) {
      let encoded;
      try { encoded = JSON.stringify(value.metadata); } catch (_) { throw new Error('Data-validator metadata must be JSON-serializable.'); }
      if (encoded === undefined || encoded.length > 16384) {
        throw new Error('Data-validator metadata must be JSON-serializable and no larger than 16 KiB.');
      }
      metadata = deepFreezeJson(JSON.parse(encoded));
    }
    return Object.freeze({
      accepted: value.accepted,
      error: value.accepted ? null : error,
      identity: validationText(value.identity, 'identity', 256),
      version: validationText(value.version, 'version', 256),
      fingerprint: validationText(value.fingerprint, 'fingerprint', 512),
      metadata
    });
  }

  function createBoundedDataReader(source, declaration) {
    const rule = normalizeDataValidatorDeclaration(declaration);
    if (!rule) throw new Error('A data-validator declaration is required.');
    const size = Number(source && source.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Data-validator source size is invalid.');
    const sourceRead = typeof Blob !== 'undefined' && source instanceof Blob
      ? async (offset, length) => new Uint8Array(await source.slice(offset, offset + length).arrayBuffer())
      : source && typeof source.read === 'function'
        ? source.read.bind(source)
        : null;
    if (!sourceRead) throw new Error('Data-validator source must be a Blob or provide read(offset, length).');
    const totalLimit = rule.maxTotalReadBytes === null ? size : rule.maxTotalReadBytes;
    let bytesRead = 0;
    let readCalls = 0;
    const digests = new Map();
    async function read(offset, length) {
      const start = Number(offset);
      const count = Number(length);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 0) {
        throw new Error('Data-validator reads require non-negative integer offsets and lengths.');
      }
      if (count > rule.maxReadBytes) {
        throw new Error(`Data-validator read exceeds the per-call limit of ${rule.maxReadBytes} bytes.`);
      }
      if (start > size || count > size - start) throw new Error('Data-validator read extends beyond the end of the file.');
      if (count > totalLimit - bytesRead) {
        throw new Error(`Data-validator reads exceed the total limit of ${totalLimit} bytes.`);
      }
      const value = await sourceRead(start, count);
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (bytes.byteLength !== count) throw new Error('Data-validator source returned a truncated read.');
      bytesRead += count;
      readCalls += 1;
      return bytes;
    }
    function digestName(value) {
      const requested = String(value || '').toUpperCase().replace(/_/g, '-');
      const name = requested === 'SHA256' ? 'SHA-256' : requested === 'SHA384' ? 'SHA-384' :
        requested === 'SHA512' ? 'SHA-512' : requested;
      if (!['SHA-256', 'SHA-384', 'SHA-512'].includes(name)) {
        throw new Error(`Data-validator digest algorithm ${value} is not supported.`);
      }
      return name;
    }
    async function digest(algorithm) {
      const name = digestName(algorithm);
      if (!digests.has(name)) {
        digests.set(name, (async () => {
          if (source && typeof source.digest === 'function') return String(await source.digest(name)).toLowerCase();
          if (typeof Blob === 'undefined' || !(source instanceof Blob) || !globalThis.crypto?.subtle) {
            throw new Error(`Data-validator ${name} digest is unavailable in this environment.`);
          }
          const bytes = await globalThis.crypto.subtle.digest(name, await source.arrayBuffer());
          return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
        })());
      }
      return digests.get(name);
    }
    return Object.freeze({ size, read, digest, stats: () => Object.freeze({ bytesRead, readCalls }) });
  }

  async function loadBrowserDataValidator(modulePath) {
    if (typeof location === 'undefined') throw new Error('Browser location is unavailable for the data-validator module.');
    const url = new URL(publicUrl(modulePath), location.href);
    if (url.origin !== location.origin) throw new Error('Data-validator module must use the current origin.');
    return import(url.href);
  }

  const dataValidatorModuleCaches = new WeakMap();

  function cachedValidatorModule(loadModule, modulePath) {
    let modules = dataValidatorModuleCaches.get(loadModule);
    if (!modules) {
      modules = new Map();
      dataValidatorModuleCaches.set(loadModule, modules);
    }
    if (!modules.has(modulePath)) {
      const pending = Promise.resolve().then(() => loadModule(modulePath));
      modules.set(modulePath, pending);
      pending.catch(() => modules.delete(modulePath));
    }
    return modules.get(modulePath);
  }

  async function runDataValidator(source, declaration, options) {
    const rule = normalizeDataValidatorDeclaration(declaration);
    if (!rule) return null;
    const config = options || {};
    const loadModule = config.loadModule || loadBrowserDataValidator;
    let module;
    try { module = await cachedValidatorModule(loadModule, rule.module); } catch (_) {
      throw new Error(`Data-validator module ${rule.module} could not be loaded.`);
    }
    const validate = module && module[rule.export];
    if (typeof validate !== 'function') {
      throw new Error(`Data-validator module ${rule.module} does not export ${rule.export}().`);
    }
    const reader = createBoundedDataReader(source, rule);
    let value;
    try {
      value = await validate(Object.freeze({
        name: String(config.name || source.name || ''),
        size: reader.size,
        policy: rule.policy,
        read: reader.read,
        digest: reader.digest
      }));
    } catch (error) {
      const message = String(error && error.message || 'validator execution failed')
        .replace(/[\u0000-\u001f]+/g, ' ').slice(0, 1024);
      throw new Error(`Data validator failed: ${message || 'validator execution failed'}.`);
    }
    const result = normalizeDataValidatorResult(value);
    return Object.freeze({
      ...result,
      ...reader.stats(),
      module: rule.module,
      export: rule.export,
      validatorVersion: rule.version,
      policy: rule.policy
    });
  }

  function normalizeMediaRelativeName(value) {
    const name = String(value || '').replace(/\\/g, '/');
    if (!name || name.length > 1024 || name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error(`Invalid media-bundle path: ${value}`);
    }
    const segments = name.split('/');
    if (segments.some(segment => !segment || segment.length > 255 || segment === '.' || segment === '..')) {
      throw new Error(`Invalid media-bundle path: ${value}`);
    }
    return segments.join('/');
  }

  function mediaLibraryLauncherVisible(library) {
    return Boolean(library?.configured &&
      !(library.ready === true && library.launcherVisibleWhenReady === false));
  }

  const MEDIA_ENTRY_ID_PATTERN = /^[a-f0-9]{32}$/i;

  function normalizeMediaEntryId(value) {
    const id = String(value == null ? '' : value).trim();
    return MEDIA_ENTRY_ID_PATTERN.test(id) ? id.toLowerCase() : null;
  }

  function resolveMediaSelection(library, options) {
    const config = options || {};
    const entries = Array.isArray(library?.entries) ? library.entries : [];
    const available = id => entries.some(entry => entry.id === id);
    const explicit = (value, source, locked) => {
      const id = normalizeMediaEntryId(value);
      if (!id) return Object.freeze({
        id: '', requestedId: '', source, explicit: true, locked, valid: false, available: false,
        error: 'Media entry IDs must contain exactly 32 hexadecimal characters.'
      });
      const installed = available(id);
      return Object.freeze({
        id: installed ? id : '', requestedId: id, source, explicit: true, locked, valid: true,
        available: installed,
        ...(installed ? {} : { error: 'The requested media is not available in this deployment.' })
      });
    };
    if (config.locked != null && String(config.locked).trim()) {
      return explicit(config.locked, 'deployment', true);
    }
    if (config.requestedPresent === true) {
      return explicit(config.requested, String(config.requestedSource || 'query'), false);
    }
    const stored = normalizeMediaEntryId(config.stored);
    if (stored && available(stored)) return Object.freeze({
      id: stored, requestedId: stored, source: 'saved', explicit: false, locked: false,
      valid: true, available: true
    });
    const fallback = normalizeMediaEntryId(entries[0]?.id) || '';
    return Object.freeze({
      id: fallback, requestedId: fallback, source: fallback ? 'default' : 'none', explicit: false,
      locked: false, valid: true, available: Boolean(fallback)
    });
  }

  function normalizeMediaBundleValidatorResult(value, fileNames) {
    const result = normalizeDataValidatorResult(value);
    const label = validationText(value && value.label, 'media label', 256);
    let primary = null;
    if (value && value.primary !== undefined && value.primary !== null && value.primary !== '') {
      primary = normalizeMediaRelativeName(value.primary);
      if (!fileNames.has(primary)) throw new Error(`Data-validator primary media file is not in the bundle: ${primary}`);
    }
    return Object.freeze({ ...result, label, primary });
  }

  async function runMediaBundleValidator(sources, declaration, options) {
    const rule = normalizeDataValidatorDeclaration(declaration);
    if (!rule) throw new Error('A media-library validator declaration is required.');
    const config = options || {};
    const input = Array.from(sources || []);
    if (!input.length) throw new Error('A media bundle must contain at least one file.');
    const fileNames = new Set();
    const foldedFileNames = new Set();
    let totalSize = 0;
    for (const source of input) {
      const name = normalizeMediaRelativeName(source && source.name);
      const folded = name.toLowerCase();
      if (foldedFileNames.has(folded)) throw new Error(`Duplicate media-bundle path: ${name}`);
      fileNames.add(name);
      foldedFileNames.add(folded);
      const size = Number(source && source.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Media-bundle file size is invalid: ${name}`);
      totalSize += size;
      if (!Number.isSafeInteger(totalSize)) throw new Error('Media-bundle total size is invalid.');
    }

    const loadModule = config.loadModule || loadBrowserDataValidator;
    let module;
    try { module = await cachedValidatorModule(loadModule, rule.module); } catch (_) {
      throw new Error(`Data-validator module ${rule.module} could not be loaded.`);
    }
    const validate = module && module[rule.export];
    if (typeof validate !== 'function') {
      throw new Error(`Data-validator module ${rule.module} does not export ${rule.export}().`);
    }

    const sharedLimit = rule.maxTotalReadBytes === null ? totalSize : rule.maxTotalReadBytes;
    let sharedBytesRead = 0;
    const readers = input.map(source => {
      const name = normalizeMediaRelativeName(source.name);
      const reader = createBoundedDataReader(source, { ...rule, maxTotalReadBytes: null });
      async function read(offset, length) {
        const count = Number(length);
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new Error('Data-validator reads require non-negative integer offsets and lengths.');
        }
        if (count > sharedLimit - sharedBytesRead) {
          throw new Error(`Data-validator reads exceed the total bundle limit of ${sharedLimit} bytes.`);
        }
        sharedBytesRead += count;
        try { return await reader.read(offset, count); } catch (error) {
          sharedBytesRead -= count;
          throw error;
        }
      }
      return Object.freeze({ name, size: reader.size, read, digest: reader.digest, stats: reader.stats });
    });
    const publicFiles = Object.freeze(readers.map(reader => Object.freeze({
      name: reader.name, size: reader.size, read: reader.read, digest: reader.digest
    })));
    const byName = new Map(publicFiles.map(file => [file.name, file]));
    let value;
    try {
      value = await validate(Object.freeze({
        files: publicFiles,
        totalSize,
        policy: rule.policy,
        file(name) { return byName.get(normalizeMediaRelativeName(name)) || null; }
      }));
    } catch (error) {
      const message = String(error && error.message || 'validator execution failed')
        .replace(/[\u0000-\u001f]+/g, ' ').slice(0, 1024);
      throw new Error(`Data validator failed: ${message || 'validator execution failed'}.`);
    }
    const result = normalizeMediaBundleValidatorResult(value, fileNames);
    return Object.freeze({
      ...result,
      bytesRead: sharedBytesRead,
      readCalls: readers.reduce((sum, reader) => sum + reader.stats().readCalls, 0),
      module: rule.module,
      export: rule.export,
      validatorVersion: rule.version,
      policy: rule.policy
    });
  }

  const ownerFileValidationResults = new WeakMap();

  function ownerFileValidation(file) {
    return file && ownerFileValidationResults.get(file) || null;
  }

  async function browserBlobDigest(file, algorithm) {
    if (!globalThis.crypto?.subtle) throw new Error(`${algorithm} validation is unavailable in this browser.`);
    const bytes = await globalThis.crypto.subtle.digest(algorithm, await file.arrayBuffer());
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function validateOwnerFile(file, policy, onProgress, validationOptions) {
    const rule = policy || {};
    if (!(file instanceof Blob)) throw new Error(`${rule.key || 'Owner data'} is not a browser File or Blob.`);

    const allowedNames = (rule.names || [rule.name || rule.key]).filter(Boolean).map(normalizeOwnerName);
    const actualName = normalizeOwnerName(file.name || rule.name || rule.key);
    if (allowedNames.length && !allowedNames.includes(actualName)) {
      throw new Error(`Expected ${allowedNames.join(' or ')}, received ${actualName}.`);
    }

    const allowedSizes = Array.isArray(rule.sizes) ? rule.sizes.map(Number) :
      rule.size !== undefined ? [Number(rule.size)] : [];
    if (allowedSizes.length && !allowedSizes.includes(file.size)) {
      throw new Error(`${actualName} is ${file.size} bytes; expected ${allowedSizes.join(' or ')}.`);
    }
    if (rule.minSize !== undefined && file.size < Number(rule.minSize)) {
      throw new Error(`${actualName} is smaller than ${rule.minSize} bytes.`);
    }
    if (rule.maxSize !== undefined && file.size > Number(rule.maxSize)) {
      throw new Error(`${actualName} is larger than ${rule.maxSize} bytes.`);
    }

    const magics = rule.magic === undefined ? [] :
      Array.isArray(rule.magic) && rule.magic.length && typeof rule.magic[0] === 'object' &&
        !(rule.magic[0] instanceof Number) ? rule.magic : [rule.magic];
    for (const specification of magics) {
      const offset = Number(specification && specification.bytes !== undefined ? specification.offset || 0 : 0);
      const expected = byteSequence(specification && specification.bytes !== undefined ? specification.bytes : specification);
      const actual = new Uint8Array(await file.slice(offset, offset + expected.length).arrayBuffer());
      if (actual.length !== expected.length || actual.some((byte, index) => byte !== expected[index])) {
        throw new Error(`${actualName} does not have the expected file signature at byte ${offset}.`);
      }
    }

    const allowedSha256 = (rule.sha256 ? (Array.isArray(rule.sha256) ? rule.sha256 : [rule.sha256]) : [])
      .map(value => String(value).toLowerCase());
    if (allowedSha256.some(value => !/^[a-f0-9]{64}$/.test(value))) {
      throw new Error(`Invalid SHA-256 policy for ${rule.key || actualName}.`);
    }
    if (allowedSha256.length) {
      const digest = await browserBlobDigest(file, 'SHA-256');
      if (!allowedSha256.includes(digest)) throw new Error(`${actualName} has an unrecognized SHA-256 digest.`);
    }

    if (rule.validator) {
      const result = await runDataValidator(file, rule.validator, { ...(validationOptions || {}), name: actualName });
      if (!result.accepted) throw new Error(result.error);
      ownerFileValidationResults.set(file, result);
    } else ownerFileValidationResults.delete(file);

    if (typeof rule.validate === 'function') {
      await rule.validate(file, Object.freeze({ name: actualName, size: file.size, policy: rule, onProgress }));
    }
    if (typeof onProgress === 'function') onProgress({ phase: 'validated', key: rule.key, name: actualName, bytes: file.size });
    return file;
  }

  function cancellationReason(signal) {
    return signal.reason === undefined ? new DOMException('The load was cancelled.', 'AbortError') : signal.reason;
  }

  function checkLoadSignal(signal) {
    if (signal?.aborted) throw cancellationReason(signal);
  }

  function createOwnerDataSet(options) {
    const config = options || {};
    const policies = (config.files || []).map((policy, index) => {
      const key = String(policy.key || policy.name || `file-${index}`).toLowerCase();
      let validator = policy.validator;
      if (validator !== false && config.validator) {
        const override = validator && typeof validator === 'object' ? validator : {};
        validator = {
          ...config.validator,
          ...override,
          policy: { ...(config.validator.policy || {}), ...(override.policy || {}) }
        };
      }
      validator = validator ? normalizeDataValidatorDeclaration(validator) : null;
      const sizes = Array.isArray(policy.sizes) ? policy.sizes : policy.size === undefined ? [] : [policy.size];
      if (validator && !sizes.length && policy.maxSize === undefined) {
        throw new Error(`Data validator for ${key} requires sizes or maxSize as an upload envelope.`);
      }
      return Object.freeze({ ...policy, validator, key, cacheKey: String(policy.cacheKey || key).toLowerCase() });
    });
    if (!policies.length) throw new Error('An owner-data set needs at least one file policy.');
    const validatorTags = policies.filter(policy => policy.validator).map(policy => `${policy.key}:${dataValidatorCacheTag(policy.validator)}`);
    const cacheVersion = validatorTags.length ? `${String(config.version || '1')}:validators:${validatorTags.join('|')}` : config.version;
    const cache = config.cache || createDataCache({ namespace: config.namespace, version: cacheVersion, memoryOnly: installedPackage });

    function indexSources(source) {
      if (!source || typeof source === 'function' || typeof source.getFileHandle === 'function') return source;
      const entries = source instanceof Map ? Array.from(source.entries()) :
        Array.isArray(source) || typeof source.length === 'number' ? Array.from(source).map(file => [file.name, file]) :
        Object.entries(source);
      const indexed = new Map();
      for (const [name, file] of entries) {
        if (file instanceof Blob) indexed.set(normalizeOwnerName(name || file.name), file);
      }
      return indexed;
    }

    async function sourceFile(source, policy) {
      function missing() {
        const error = new Error(`Required owner file ${policy.name || policy.key} was not provided.`);
        error.code = 'OWNER_DATA_MISSING';
        throw error;
      }
      if (typeof source === 'function') return source(policy);
      if (source && typeof source.getFileHandle === 'function') {
        let lastError;
        for (const name of policy.names || [policy.name || policy.key]) {
          try { return await (await source.getFileHandle(name)).getFile(); } catch (error) { lastError = error; }
        }
        if (lastError && policy.required !== false) throw lastError;
        return missing();
      }
      if (source instanceof Map) {
        for (const name of policy.names || [policy.name || policy.key]) {
          const match = source.get(normalizeOwnerName(name));
          if (match) return match;
        }
      }
      return missing();
    }

    async function load(source, loadOptions) {
      const request = loadOptions || {};
      checkLoadSignal(request.signal);
      const validationOptions = request.validationOptions || config.validationOptions;
      const indexed = indexSources(source);
      const entries = [];
      for (let index = 0; index < policies.length; index += 1) {
        const policy = policies[index];
        const progress = detail => request.onProgress?.({ ...detail, index, total: policies.length });
        checkLoadSignal(request.signal);
        progress({ phase: 'checking-cache', key: policy.key });
        try {
          const cachedPolicy = policy.validateCached === false ?
            { ...policy, validate: undefined, validator: null, sha256: undefined } :
            typeof policy.validateCached === 'function' ? { ...policy, validate: policy.validateCached } : policy;
          const entry = await cache.getOrLoad({
            key: policy.cacheKey,
            signal: request.signal,
            load: () => sourceFile(indexed, policy),
            validate: async file => {
              await validateOwnerFile(file, policy, progress, validationOptions);
              return ownerFileValidation(file);
            },
            validateCached: async file => {
              await validateOwnerFile(file, cachedPolicy, progress, validationOptions);
              return ownerFileValidation(file);
            },
            metadata: { policyKey: policy.key }
          });
          entries.push(Object.freeze({ ...entry, policy, mountName: policy.mountName || policy.name || entry.file.name }));
          progress({ phase: entry.cached ? 'restored' : 'cached', key: policy.key, bytes: entry.file.size });
        } catch (error) {
          if (policy.required === false && error && error.code === 'OWNER_DATA_MISSING') continue;
          throw error;
        }
      }
      checkLoadSignal(request.signal);
      if (request.persist !== false) await cache.persist();
      checkLoadSignal(request.signal);
      return Object.freeze({ cache, policies: Object.freeze(policies.slice()), entries: Object.freeze(entries) });
    }

    return Object.freeze({ cache, policies: Object.freeze(policies.slice()), load, clear: cache.clear, persist: cache.persist });
  }

  async function mountOwnerFiles(target, dataSet, options) {
    const config = options || {};
    const FS = target && target.FS ? target.FS : target;
    if (!FS) throw new Error('An Emscripten FS instance is required to mount owner data.');
    const root = String(config.root || '/owner-data').replace(/\/$/, '') || '/owner-data';
    /* Arrays have a built-in `entries()` iterator method. Treat only an
     * actual array-valued `.entries` property as an owner-data-set wrapper;
     * otherwise an entry array must remain the entry array. */
    const sourceEntries = dataSet && Array.isArray(dataSet.entries) ? dataSet.entries : dataSet;
    const entries = Array.from(sourceEntries || []);
    function relativeMountPath(entry, file) {
      const requested = String(entry.mountName || file.name || '').replace(/\\/g, '/');
      if (!config.preservePaths) return requested.replace(/^.*\//, '');
      if (!requested || requested.startsWith('/') || requested.includes('\0')) {
        throw new Error(`Invalid owner-data mount path: ${requested}`);
      }
      const segments = requested.split('/');
      if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
        throw new Error(`Invalid owner-data mount path: ${requested}`);
      }
      return segments.join('/');
    }
    const mountPaths = entries.map(entry => relativeMountPath(entry, entry.file || entry));
    const files = entries.map((entry, index) => {
      const file = entry.file || entry;
      const name = mountPaths[index];
      return typeof File === 'function' && file.name !== name ?
        new File([file], name, { type: file.type, lastModified: file.lastModified || 0 }) : file;
    });
    function ensureDirectory(directory) {
      if (typeof FS.mkdirTree === 'function') {
        FS.mkdirTree(directory);
        return;
      }
      if (typeof FS.createPath === 'function') {
        let parent = '/';
        for (const segment of String(directory).split('/').filter(Boolean)) {
          try { FS.createPath(parent, segment, true, true); } catch (error) {
            // Historical Emscripten releases may throw EEXIST instead of
            // treating createPath as idempotent. Only suppress that case when
            // the resulting path is actually present.
            const current = `${parent === '/' ? '' : parent}/${segment}` || '/';
            try { FS.stat(current); } catch (_) { throw error; }
          }
          parent = `${parent === '/' ? '' : parent}/${segment}` || '/';
        }
        return;
      }
      throw new Error(`This Emscripten filesystem cannot create ${directory}.`);
    }
    function existingSize(path) {
      if (config.reuseExisting === false || typeof FS.stat !== 'function') return null;
      try {
        const stat = FS.stat(path);
        return Number.isSafeInteger(stat.size) && stat.size >= 0 ? stat.size : null;
      } catch (_) { return null; }
    }
    ensureDirectory(root);

    const workerFs = FS.filesystems && FS.filesystems.WORKERFS;
    if (!config.preservePaths && config.mode !== 'memfs' && workerFs && typeof FS.mount === 'function' && files.every(file => file instanceof Blob)) {
      FS.mount(workerFs, { files }, root);
      config.onProgress?.({ phase: 'mounted', mode: 'workerfs', files: files.length });
      return Object.freeze({ root, mode: 'workerfs', files: Object.freeze(files.slice()) });
    }

    const chunkBytes = Math.max(64 * 1024, Number(config.chunkBytes) || 16 * 1024 * 1024);
    let copied = 0;
    const total = files.reduce((sum, file) => sum + file.size, 0);
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const name = mountPaths[index];
      const path = `${root}/${name}`;
      if (config.preservePaths && name.includes('/')) {
        ensureDirectory(path.slice(0, path.lastIndexOf('/')));
      }
      const size = existingSize(path);
      if (size === file.size) {
        copied += file.size;
        try { FS.chmod(path, 0o444); } catch (_) {}
        config.onProgress?.({ phase: 'mounting', mode: 'memfs', path, copied, total, reused: true });
        continue;
      }
      if (size !== null && typeof FS.unlink === 'function') {
        try { FS.chmod(path, 0o666); } catch (_) {}
        FS.unlink(path);
      }
      const stream = FS.open(path, 'w');
      let closing = false;
      try {
        const legacyContents = stream.node && Array.isArray(stream.node.contents) &&
          stream.node.contentMode !== undefined ? new Uint8Array(file.size) : null;
        // Old Emscripten MEMFS implementations geometrically grow their byte
        // arrays. A large PAK can otherwise briefly require more than twice
        // its real size and fail before the engine starts. Preallocate the
        // exact final length when the runtime exposes either API.
        if (!legacyContents && config.preallocate !== false) try {
          if (typeof FS.ftruncate === 'function' && stream.fd !== undefined) FS.ftruncate(stream.fd, file.size);
          else if (typeof FS.truncate === 'function') FS.truncate(path, file.size);
        } catch (_) {}
        for (let offset = 0; offset < file.size; offset += chunkBytes) {
          const bytes = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + chunkBytes)).arrayBuffer());
          if (legacyContents) legacyContents.set(bytes, offset);
          else {
            for (let written = 0; written < bytes.length;) {
              const remaining = bytes.length - written;
              const count = FS.write(stream, bytes, written, remaining, offset + written);
              if (count === undefined) break; // Older wrappers return no byte count.
              if (!Number.isSafeInteger(count) || count <= 0 || count > remaining) {
                throw new Error(`Could not write owner file ${path} at byte ${offset + written}.`);
              }
              written += count;
            }
          }
          copied += bytes.length;
          config.onProgress?.({ phase: 'mounting', mode: 'memfs', path, copied, total });
        }
        if (legacyContents) {
          stream.node.contents = legacyContents;
          // Historical Emscripten MEMFS uses 3 for CONTENT_FIXED. Keep its
          // read path typed and prevent a later conversion back to an Array.
          stream.node.contentMode = 3;
        }
        closing = true;
        FS.close(stream);
      } catch (error) {
        // Preallocation gives an incomplete copy the final size. It must
        // never qualify for reuse when the user retries the launch.
        if (!closing) try { FS.close(stream); } catch (_) {}
        try { FS.unlink(path); } catch (_) {
          try { FS.truncate?.(path, 0); } catch (_) {}
        }
        throw error;
      }
      try { FS.chmod(path, 0o444); } catch (_) {}
    }
    config.onProgress?.({ phase: 'mounted', mode: 'memfs', files: files.length, copied, total });
    return Object.freeze({ root, mode: 'memfs', files: Object.freeze(files.slice()) });
  }

  function createWakeClient(options) {
    const config = options || {};
    const statusUrl = publicUrl(config.statusUrl || '/status');
    const wakeUrl = publicUrl(config.wakeUrl || '/wake');
    const interval = Math.max(100, Number(config.interval) || 500);
    const timeout = Math.max(interval, Number(config.timeout) || 45000);
    // Some deployments share one server between campaign and multiplayer.
    const matches = typeof config.matchesStatus === 'function' ? config.matchesStatus : () => true;
    let pending;

    async function readStatus() {
      const response = await fetch(statusUrl, { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) throw new Error(`Server status failed with HTTP ${response.status}.`);
      return response.json();
    }

    async function ensureRunning(metadata) {
      if (pending) {
        const current = await pending;
        return matches(current, metadata) ? current : ensureRunning(metadata);
      }
      pending = (async () => {
        let status;
        try { status = await readStatus(); } catch (_) { status = null; }
        config.onStatus?.(status || { state: 'unknown' });
        if (!status || !['running', 'ready'].includes(status.state) || !matches(status, metadata)) {
          const response = await fetch(wakeUrl, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(metadata || {})
          });
          if (!response.ok) throw new Error(`Server wake failed with HTTP ${response.status}.`);
          try { status = await response.json(); } catch (_) { status = { state: 'starting' }; }
          config.onStatus?.(status);
        }
        const deadline = Date.now() + timeout;
        while (!status || !['running', 'ready'].includes(status.state)) {
          if (Date.now() >= deadline) throw new Error('The game server did not become ready in time.');
          await new Promise(resolve => setTimeout(resolve, interval));
          status = await readStatus();
          config.onStatus?.(status);
          if (status.state === 'failed') throw new Error(status.error || 'The game server failed to start.');
        }
        if (!matches(status, metadata)) throw new Error('The game server started with a different configuration.');
        return status;
      })();
      try { return await pending; } finally { pending = null; }
    }

    return Object.freeze({ readStatus, ensureRunning });
  }

  function createPasswordClient(options) {
    const config = options || {};
    const statusUrl = publicUrl(config.statusUrl || '/auth/status');
    const loginUrl = publicUrl(config.loginUrl || '/auth/login');
    const logoutUrl = publicUrl(config.logoutUrl || '/auth/logout');

    async function request(url, init) {
      const response = await fetch(url, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...(init || {})
      });
      let body = {};
      try { body = await response.json(); } catch (_) {}
      if (!response.ok) {
        const error = new Error(body.error || `Password request failed with HTTP ${response.status}.`);
        error.statusCode = response.status;
        error.status = body;
        throw error;
      }
      return Object.freeze({
        required: body.required === true,
        authenticated: body.authenticated !== false
      });
    }

    function status() {
      return request(statusUrl);
    }

    function login(password) {
      return request(loginUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: String(password || '') })
      });
    }

    function logout() {
      return request(logoutUrl, { method: 'POST' });
    }

    return Object.freeze({ status, login, logout });
  }

  function createContainerDataClient(options) {
    const config = options || {};
    const baseUrl = publicUrl(config.baseUrl || '/game-data').replace(/\/$/, '');
    const variant = String(config.variant || '').toLowerCase();
    const configuredMedia = String(config.media == null ? '' : config.media).trim();
    const hardLockedMedia = config.mediaLocked === true && Boolean(configuredMedia);
    let requestedMedia = configuredMedia;
    let requestedMediaPresent = config.mediaExplicit === true || Boolean(configuredMedia);
    const tokenField = () => element(config.token, '[data-shell-setup-token]');

    function endpoint(suffix) {
      const url = new URL(`${baseUrl}${suffix}`, location.href);
      if (variant) url.searchParams.set('variant', variant);
      return url.href;
    }

    async function readJson(response, fallback) {
      try { return await response.json(); } catch (_) { return fallback; }
    }

    async function status() {
      const response = await fetch(endpoint('/status'), {
        cache: 'no-store',
        credentials: 'same-origin'
      });
      if (!response.ok) throw new Error(`Game-data status failed with HTTP ${response.status}.`);
      return Object.freeze(await response.json());
    }

    function sourceFiles(source) {
      if (source instanceof Map) return Array.from(source.entries()).map(([name, file]) => ({ name: String(name), file }));
      if (source && typeof source.getFileHandle === 'function') return [];
      return Array.from(source || []).map(file => ({ name: String(file.webkitRelativePath || file.name), file }));
    }

    function mediaSourceFiles(source) {
      const values = sourceFiles(source).map(entry => ({
        name: normalizeMediaRelativeName(entry.name),
        file: entry.file
      }));
      if (!values.length) throw new Error('Select at least one file for the media bundle.');
      const roots = values.map(entry => entry.name.split('/'));
      if (roots.every(parts => parts.length > 1 && parts[0] === roots[0][0])) {
        for (const entry of values) entry.name = entry.name.split('/').slice(1).join('/');
      }
      const seen = new Set();
      for (const entry of values) {
        entry.name = normalizeMediaRelativeName(entry.name);
        const folded = entry.name.toLowerCase();
        if (seen.has(folded)) throw new Error(`Duplicate media-bundle path: ${entry.name}`);
        seen.add(folded);
        if (!(entry.file instanceof Blob)) throw new Error(`${entry.name} is not a browser File or Blob.`);
      }
      return values;
    }

    function setupHeaders(extra, request) {
      const headers = { ...(extra || {}) };
      const token = request?.token || tokenField()?.value;
      if (token) headers.authorization = `Bearer ${token}`;
      return headers;
    }

    async function mediaStatus() {
      const state = await status();
      if (!state.mediaLibrary?.configured) {
        const error = new Error('This container has no media-library policy.');
        error.code = 'MEDIA_LIBRARY_UNAVAILABLE';
        throw error;
      }
      return state.mediaLibrary;
    }

    function mediaSelectionKey(library) {
      return `wasm-game-media-selection:${library.namespace}:${variant || 'default'}`;
    }

    function mediaSelection(library) {
      let stored = '';
      try { stored = String(localStorage.getItem(mediaSelectionKey(library)) || ''); } catch (_) {}
      return resolveMediaSelection(library, {
        locked: hardLockedMedia ? configuredMedia : '',
        requested: requestedMedia,
        requestedPresent: !hardLockedMedia && requestedMediaPresent,
        requestedSource: config.mediaSource || 'query',
        stored
      });
    }

    function selectedMedia(library) {
      return mediaSelection(library).id;
    }

    function selectMedia(entryId, library) {
      const state = library || null;
      const id = normalizeMediaEntryId(entryId);
      if (!id) throw new Error('Media entry IDs must contain exactly 32 hexadecimal characters.');
      if (state && !state.entries.some(entry => entry.id === id)) throw new Error('Unknown media entry.');
      if (hardLockedMedia) return mediaSelection(state).id;
      requestedMedia = id;
      requestedMediaPresent = true;
      if (state) try { localStorage.setItem(mediaSelectionKey(state), id); } catch (_) {}
      return id;
    }

    async function uploadMedia(source, uploadOptions) {
      const request = uploadOptions || {};
      const library = await mediaStatus();
      const values = mediaSourceFiles(source);
      const label = String(request.label || '').trim();
      const begin = await fetch(endpoint('/media/uploads'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: setupHeaders({ 'content-type': 'application/json' }, request),
        body: JSON.stringify({
          ...(label ? { label } : {}),
          files: values.map(entry => ({ name: entry.name, size: entry.file.size }))
        })
      });
      if (!begin.ok) {
        const body = await readJson(begin, {});
        throw new Error(body.error || `Starting media upload failed with HTTP ${begin.status}.`);
      }
      const session = await begin.json();
      try {
        for (let index = 0; index < session.files.length; index += 1) {
          const descriptor = session.files[index];
          const local = values.find(entry => entry.name === descriptor.name);
          if (!local) throw new Error(`Media upload session requested an unknown file: ${descriptor.name}`);
          request.onProgress?.({
            phase: 'uploading-media', name: descriptor.name, index, total: session.files.length,
            bytes: local.file.size
          });
          const response = await fetch(endpoint(`/media/uploads/${session.id}/files/${descriptor.id}`), {
            method: 'PUT', credentials: 'same-origin', headers: setupHeaders({}, request), body: local.file
          });
          if (!response.ok) {
            const body = await readJson(response, {});
            throw new Error(body.error || `Uploading ${descriptor.name} failed with HTTP ${response.status}.`);
          }
          request.onProgress?.({
            phase: 'uploaded-media', name: descriptor.name, index, total: session.files.length,
            bytes: local.file.size
          });
        }
        const committed = await fetch(endpoint(`/media/uploads/${session.id}/commit`), {
          method: 'POST', credentials: 'same-origin', headers: setupHeaders({}, request)
        });
        if (!committed.ok) {
          const body = await readJson(committed, {});
          throw new Error(body.error || `Committing media bundle failed with HTTP ${committed.status}.`);
        }
        const entry = Object.freeze(await committed.json());
        const refreshed = await mediaStatus();
        selectMedia(entry.id, refreshed);
        return Object.freeze({ entry, library: refreshed });
      } catch (error) {
        await fetch(endpoint(`/media/uploads/${session.id}`), {
          method: 'DELETE', credentials: 'same-origin', headers: setupHeaders({}, request)
        }).catch(() => undefined);
        throw error;
      }
    }

    async function mediaDetail(entryId) {
      const id = String(entryId || '');
      const response = await fetch(endpoint(`/media/entries/${encodeURIComponent(id)}`), {
        cache: 'no-store', credentials: 'same-origin'
      });
      if (!response.ok) {
        const body = await readJson(response, {});
        throw new Error(body.error || `Loading media metadata failed with HTTP ${response.status}.`);
      }
      return Object.freeze(await response.json());
    }

    function namedMediaBlob(blob, name) {
      if (typeof File === 'function') return new File([blob], name, { type: blob.type });
      const value = blob.slice(0, blob.size, blob.type);
      Object.defineProperty(value, 'name', { value: name });
      return value;
    }

    // Only file GETs are repeatable. Keep errors from callbacks, validation,
    // HTTP responses and cancellation outside the transport retry boundary.
    class InterruptedTransfer extends Error {
      constructor(cause) {
        super(cause.message);
        this.cause = cause;
      }
    }

    async function readTransport(operation) {
      try {
        return await operation();
      } catch (error) {
        if (error?.name !== 'TypeError' && error?.name !== 'NetworkError') throw error;
        throw new InterruptedTransfer(error);
      }
    }

    async function readFileResponse(url, file, progress, request) {
      const signal = request.signal;
      const response = await readTransport(() => fetch(url, {
        cache: 'no-store', credentials: 'same-origin', ...(signal ? { signal } : {})
      }));
      if (!response.ok) throw new Error(`Downloading ${file.name} failed with HTTP ${response.status}.`);
      // Content-Length measures wire bytes, so don't compare compressed responses to a decoded Blob.
      const encoding = response.headers.get('content-encoding');
      const length = response.headers.get('content-length');
      const declared = (!encoding || encoding.toLowerCase() === 'identity') && length != null && /^\d+$/.test(length)
        ? Number(length) : undefined;
      const expected = progress.phase === 'downloading-media' ? file.size : declared;
      const total = expected ?? 0;
      const complete = blob => {
        if (Number.isSafeInteger(expected) && blob.size < expected) {
          const error = new Error(`${file.name} was truncated during download.`);
          throw new InterruptedTransfer(error);
        }
        if (blob.size > expected) throw new Error(`${file.name} exceeded the declared size.`);
        return blob;
      };
      if (typeof response.body?.getReader !== 'function') return complete(await readTransport(() => response.blob()));

      const reader = response.body.getReader();
      const chunks = [];
      let received = 0;
      try {
        while (true) {
          checkLoadSignal(signal);
          const part = await readTransport(() => reader.read());
          checkLoadSignal(signal);
          if (part.done) break;
          received += part.value.byteLength;
          if (received > expected) throw new Error(`${file.name} exceeded the declared size.`);
          chunks.push(part.value);
          request.onProgress?.({ ...progress, received, total });
        }
      } catch (error) {
        // Don't keep a partial body alive after cancellation or a rejected progress update.
        try { await reader.cancel(error); } catch (_) {}
        throw error;
      } finally {
        reader.releaseLock?.();
      }
      return complete(new Blob(chunks, { type: response.headers.get('content-type') || '' }));
    }

    async function downloadFile(url, file, progress, request, checkBatch) {
      const delays = [250, 750];
      const signal = request.signal;
      for (let attempt = 0; ; attempt++) {
        checkLoadSignal(signal);
        checkBatch?.();
        try {
          const blob = await readFileResponse(url, file, progress, request);
          checkLoadSignal(signal);
          return namedMediaBlob(blob, file.name);
        } catch (error) {
          checkLoadSignal(signal);
          if (!(error instanceof InterruptedTransfer)) throw error;
          if (attempt >= delays.length) throw error.cause;
          await new Promise((resolve, reject) => {
            const cancel = () => {
              clearTimeout(timer);
              reject(cancellationReason(signal));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', cancel);
              resolve();
            }, delays[attempt]);
            signal?.addEventListener('abort', cancel, { once: true });
          });
        }
      }
    }

    async function downloadMediaFile(entryId, descriptor, request, checkBatch) {
      return downloadFile(endpoint(`/media/entries/${entryId}/files/${descriptor.id}`), descriptor,
        { phase: 'downloading-media', name: descriptor.name }, request, checkBatch);
    }

    async function loadMedia(entryId, loadOptions) {
      const request = loadOptions || {};
      checkLoadSignal(request.signal);
      const library = await mediaStatus();
      checkLoadSignal(request.signal);
      const selection = mediaSelection(library);
      const hasDirectId = entryId != null && String(entryId).trim() !== '';
      const directId = hasDirectId ? normalizeMediaEntryId(entryId) : '';
      if (hasDirectId && !directId) {
        const error = new Error('Media entry IDs must contain exactly 32 hexadecimal characters.');
        error.code = 'MEDIA_SELECTION_INVALID';
        throw error;
      }
      if (hardLockedMedia && directId && directId !== normalizeMediaEntryId(configuredMedia)) {
        const error = new Error('This deployment is locked to a different media entry.');
        error.code = 'MEDIA_SELECTION_LOCKED';
        throw error;
      }
      const id = directId || selection.id;
      if (!id || !library.entries.some(entry => entry.id === id)) {
        const error = new Error(selection.explicit ?
          (selection.error || 'The requested media is not available in this deployment.') :
          'Select a media entry before starting.');
        error.code = selection.explicit ?
          (selection.valid ? 'MEDIA_SELECTION_UNAVAILABLE' : 'MEDIA_SELECTION_INVALID') :
          'MEDIA_SELECTION_REQUIRED';
        throw error;
      }
      const detail = await mediaDetail(id);
      checkLoadSignal(request.signal);
      if (!detail.files.every(file => Number.isSafeInteger(file.size) && file.size >= 0)) {
        throw new Error('The media entry contains an invalid file size.');
      }
      if (detail.totalSize > Number(library.limits.maxBrowserCacheBytes)) {
        const error = new Error('The selected media exceeds this deployment’s browser-cache limit.');
        error.code = 'MEDIA_RANDOM_ACCESS_REQUIRED';
        error.entry = detail;
        throw error;
      }
      const cache = createDataCache({
        memoryOnly: installedPackage,
        namespace: library.namespace,
        version: `${detail.cacheVersion}:validator:${dataValidatorCacheTag(detail.validator)}`
      });
      const marker = await cache.get('_selected');
      checkLoadSignal(request.signal);
      if (!marker || marker.metadata.entryId !== id) {
        await cache.clear();
        await cache.put('_selected', new Blob([]), { entryId: id });
      }
      const entries = new Array(detail.files.length);
      try {
        let nextIndex = 0;
        let completed = 0;
        let failure;
        const checkBatch = () => {
          if (failure) throw failure.error;
        };
        const configuredConcurrency = Number(request.concurrency);
        const concurrency = Math.min(detail.files.length, Math.max(1, Math.min(32,
          Number.isFinite(configuredConcurrency) && configuredConcurrency > 0 ? Math.floor(configuredConcurrency) : 12)));
        const worker = async () => {
          while (!failure) {
            const index = nextIndex++;
            if (index >= detail.files.length) return;
            const descriptor = detail.files[index];
            try {
              checkLoadSignal(request.signal);
              const validate = file => {
                if (!(file instanceof Blob) || file.size !== descriptor.size || String(file.name || '') !== descriptor.name) {
                  throw new Error(`Cached media file is invalid: ${descriptor.name}`);
                }
              };
              const entry = await cache.getOrLoad({
                key: descriptor.id,
                load: () => downloadMediaFile(id, descriptor, request, checkBatch),
                validate,
                validateCached: validate,
                metadata: { entryId: id, mediaFileId: descriptor.id, mountName: descriptor.name }
              });
              entries[index] = Object.freeze({ ...entry, mountName: descriptor.name, descriptor });
              completed += 1;
              request.onProgress?.({
                phase: entry.cached ? 'restored-media' : 'cached-media', name: descriptor.name,
                index: completed - 1, sourceIndex: index, total: detail.files.length, bytes: descriptor.size
              });
            } catch (error) {
              failure ||= { error };
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));
        checkLoadSignal(request.signal);
        checkBatch();
        const validation = await runMediaBundleValidator(
          entries.map(entry => entry.file), detail.validator, request.validationOptions
        );
        if (!validation.accepted) throw new Error(validation.error);
        checkLoadSignal(request.signal);
        await cache.persist();
        checkLoadSignal(request.signal);
        selectMedia(id, library);
        return Object.freeze({
          entry: detail,
          primary: validation.primary || detail.primary,
          validation,
          cache,
          entries: Object.freeze(entries)
        });
      } catch (error) {
        if (!request.signal?.aborted || error !== request.signal.reason) await cache.clear();
        throw error;
      }
    }

    async function selectSource(source, values, policy) {
      if (source && typeof source.getFileHandle === 'function') {
        for (const name of policy.names || [policy.name]) {
          try { return await (await source.getFileHandle(name)).getFile(); } catch (_) {}
        }
      }
      const wantedPath = String(policy.path || '').toLowerCase().replace(/\\/g, '/');
      if (wantedPath) {
        const pathMatch = values.find(entry => {
          const actual = entry.name.toLowerCase().replace(/\\/g, '/');
          return actual === wantedPath || actual.endsWith(`/${wantedPath}`);
        });
        if (pathMatch) return pathMatch.file;
      }
      const wantedNames = (policy.names || [policy.name]).map(normalizeOwnerName);
      return values.find(entry => wantedNames.includes(normalizeOwnerName(entry.name)))?.file || null;
    }

    // A successful fixed-file install may still need a disc before Play.
    // Fixed-only deployments publish a single readiness flag.
    function fixedFilesReady(state) {
      return state.fixedReady ?? state.ready;
    }

    async function provision(source, provisionOptions) {
      const request = provisionOptions || {};
      const before = await status();
      if (fixedFilesReady(before) && request.includeOptional !== true) return before;
      if (!before.configured) throw new Error('This container has no owner-data policy.');
      if (before.variantRequired) throw new Error('Select a game before provisioning its data.');
      const values = sourceFiles(source);
      for (let index = 0; index < before.files.length; index += 1) {
        const policy = before.files[index];
        if (policy.valid) continue;
        const file = await selectSource(source, values, policy);
        if (!(file instanceof Blob)) {
          if (policy.required === false) continue;
          throw new Error(`Select ${policy.path || policy.name} to finish game-data setup.`);
        }
        request.onProgress?.({ phase: 'uploading', key: policy.key, index, total: before.files.length, bytes: file.size });
        const headers = {};
        const token = request.token || tokenField()?.value;
        if (token) headers.authorization = `Bearer ${token}`;
        const response = await fetch(endpoint(`/setup/${encodeURIComponent(policy.key)}`), {
          method: 'PUT',
          credentials: 'same-origin',
          headers,
          body: file
        });
        if (!response.ok) {
          const result = await readJson(response, {});
          throw new Error(result.error || `Uploading ${policy.name} failed with HTTP ${response.status}.`);
        }
        request.onProgress?.({ phase: 'uploaded', key: policy.key, index, total: before.files.length, bytes: file.size });
      }
      const after = await status();
      if (!fixedFilesReady(after)) throw new Error('The container rejected one or more required game-data files.');
      return after;
    }

    async function load(dataSet, loadOptions) {
      if (!dataSet || typeof dataSet.load !== 'function') throw new Error('A framework owner-data set is required.');
      const request = loadOptions || {};
      checkLoadSignal(request.signal);
      const state = await status();
      checkLoadSignal(request.signal);
      if (!state.ready) {
        const error = new Error('The container still needs its required game data.');
        error.code = 'CONTAINER_DATA_REQUIRED';
        error.status = state;
        throw error;
      }
      const files = new Map(state.files.map(file => [String(file.key).toLowerCase(), file]));
      return dataSet.load(async policy => {
        const remote = files.get(String(policy.key).toLowerCase());
        if (!remote) throw new Error(`The container does not expose ${policy.key}.`);
        if (!remote.valid) {
          const error = new Error(`${remote.name || policy.name || policy.key} is not installed in this container.`);
          error.code = 'OWNER_DATA_MISSING';
          throw error;
        }
        return downloadFile(endpoint(`/files/${encodeURIComponent(remote.key)}`), remote,
          { phase: 'downloading', key: remote.key }, request);
      }, request);
    }

    async function applyGate(gateOptions) {
      const request = gateOptions || {};
      let state = await status();
      if (state.mediaLibrary?.configured) {
        const selection = mediaSelection(state.mediaLibrary);
        state = Object.freeze({
          ...state,
          mediaLibrary: Object.freeze({ ...state.mediaLibrary, selectedId: selection.id, selection })
        });
      }
      const provisioning = Array.from(document.querySelectorAll(request.provisioning || '[data-shell-provisioning]'));
      const ready = Array.from(document.querySelectorAll(request.ready || '[data-shell-data-ready]'));
      const token = Array.from(document.querySelectorAll(request.setupToken || '[data-shell-setup-token-field]'));
      const fixedReady = fixedFilesReady(state);
      provisioning.forEach(node => { node.hidden = fixedReady; });
      ready.forEach(node => { node.hidden = !state.ready; });
      token.forEach(node => { node.hidden = (fixedReady && !state.mediaLibrary) || !state.setupTokenRequired; });
      document.documentElement.dataset.shellDataReady = String(state.ready);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-data-status', { detail: state }));
      return state;
    }

    const media = Object.freeze({
      status: mediaStatus,
      selected: selectedMedia,
      selection: mediaSelection,
      select: selectMedia,
      upload: uploadMedia,
      detail: mediaDetail,
      load: loadMedia
    });
    return Object.freeze({ baseUrl, variant, status, provision, load, media, applyGate });
  }

  function configure(options) {
    const config = options || {};
    const html = document.documentElement;
    const body = document.body;
    const launcher = element(config.launcher, '[data-shell-launcher]');
    const card = element(config.card, '[data-shell-card]');
    const loading = element(config.loading, '[data-shell-loading]');
    const runtime = element(config.runtime, '[data-shell-runtime]');
    const canvas = element(config.canvas, '[data-shell-canvas], canvas');
    const controllerRow = element(config.controllerRow, '[data-shell-controller]');
    const controllerSelect = element(config.controllerSelect, '[data-shell-controller-select]');
    const controllerStatus = element(config.controllerStatus, '[data-shell-controller-status]');
    const graphics = Array.from(document.querySelectorAll('[data-shell-graphics]'));
    const identity = Array.from(document.querySelectorAll('[data-shell-identity]'));
    const advanced = Array.from(document.querySelectorAll('[data-shell-advanced]'));
    let fit = config.fit === 'fill' ? 'fill' : 'contain';
    let aspect = positive(config.aspect, 4 / 3);
    let displayMode = normalizeDisplayMode(config.displayMode);
    let pixelated = Boolean(config.pixelated);
    const maxDpr = positive(config.maxDpr, 2);
    let resizeFrame = 0;
    let fullscreenResizeFrame = 0;
    let captureFrame = 0;
    let pendingCapture = null;
    let discardLateCapture = false;
    let wasCaptured = false;
    let keyboardGesture = null;
    let trustedIntentEvent = null;
    const pointerIntentGestures = new Map();
    let canvasObserver = null;
    let runtimeObserver = null;
    let destroyed = false;
    let engineState = Object.values(ENGINE_STATES).includes(config.engineState) ? config.engineState : ENGINE_STATES.LAUNCHER;
    let preferences = null;
    let controller = null;
    let controllerSelectionChanged = null;
    let controllerCursor = null;
    let controllerPoint = null;
    let menuCursor = normalizeMenuCursor(config.menuCursor);
    if (!menuCursor) throw new Error('menuCursor must be native, browser, or none.');
    const menuCursorStates = new Set([
      ENGINE_STATES.LOADING,
      ENGINE_STATES.MENU,
      ENGINE_STATES.PAUSED,
      ENGINE_STATES.DEBRIEF
    ]);

    function inputCaptured() {
      return Boolean(canvas && document.pointerLockElement === canvas);
    }

    function updateHostCursor(captured) {
      if (controllerPoint && (captured || menuCursor !== MENU_CURSOR_MODES.BROWSER ||
          ![ENGINE_STATES.MENU, ENGINE_STATES.GAMEPLAY, ENGINE_STATES.PAUSED, ENGINE_STATES.DEBRIEF].includes(engineState))) {
        controllerPoint = null;
        controllerCursor.hidden = true;
      }
      const hidden = Boolean(captured || controllerPoint) ||
        (menuCursor !== MENU_CURSOR_MODES.BROWSER && menuCursorStates.has(engineState));
      html.dataset.shellMenuCursor = menuCursor;
      html.dataset.shellHostCursor = hidden ? 'hidden' : 'visible';
      return html.dataset.shellHostCursor;
    }

    function readCaptureIntent() {
      if (typeof config.readCaptureIntent !== 'function') return false;
      try { return config.readCaptureIntent() === true; } catch (_) { return false; }
    }

    function captureDesired() {
      if (engineState === ENGINE_STATES.GAMEPLAY) return true;
      return engineState === ENGINE_STATES.LOADING && readCaptureIntent();
    }

    function releaseOwnedCapture() {
      if (pendingCapture) discardLateCapture = true;
      if (inputCaptured()) {
        try { document.exitPointerLock?.(); } catch (_) {}
      }
    }

    function publishInputCapture() {
      const captured = inputCaptured();
      if (captured && discardLateCapture) {
        // Cancellation can precede Chrome's acknowledgement of the request.
        pendingCapture = null;
        discardLateCapture = false;
        releaseOwnedCapture();
        return false;
      }
      const lost = wasCaptured && !captured;
      wasCaptured = captured;
      if (captured) keyboardGesture = null;
      // Promise-based requests settle independently of lock-change events.
      // A native engine can emit an uncaptured change while one is pending.
      if (captured || !pendingCapture?.promise) pendingCapture = null;
      if (!captured && typeof config.readEngineState === 'function') {
        const reported = String(config.readEngineState() || '').toLowerCase();
        if (Object.values(ENGINE_STATES).includes(reported) && reported !== engineState) {
          setEngineState(reported);
        }
      }
      html.dataset.shellInputCaptured = String(captured);
      html.dataset.shellCaptureStatus = captured ? 'captured' : pendingCapture ? 'pending' : 'released';
      updateHostCursor(captured);
      if (typeof config.onInputCaptureChange === 'function') {
        config.onInputCaptureChange(captured);
      }
      window.dispatchEvent(new CustomEvent('wasm-game-framework-input-capture', {
        detail: Object.freeze({ captured, canvas, state: engineState })
      }));
      if (lost && engineState === ENGINE_STATES.GAMEPLAY && typeof config.onCaptureLost === 'function') {
        config.onCaptureLost({ state: engineState, canvas });
      }
      return captured;
    }

    function requestInputCapture(event, requestOptions) {
      const trustedIntent = requestOptions?.trustedIntent === true && trustedIntentEvent === event;
      if (destroyed || !canvas || config.pointerLock !== true || (!trustedIntent && !captureDesired()) || inputCaptured() || pendingCapture) return false;
      if (typeof config.shouldCapture === 'function' && !config.shouldCapture(event, canvas)) return false;
      if (typeof canvas.requestPointerLock !== 'function') return false;
      // Down/up, native-state publication and the rAF fallback can all arrive
      // before the browser completes the same asynchronous capture request.
      const request = { promise: false };
      pendingCapture = request;
      discardLateCapture = false;
      keyboardGesture = null;
      html.dataset.shellCaptureAttempts = String((Number(html.dataset.shellCaptureAttempts) || 0) + 1);
      html.dataset.shellCaptureStatus = 'pending';
      html.dataset.shellCaptureError = '';
      html.dataset.shellCaptureContext = JSON.stringify({
        event: event?.type || null,
        trusted: event?.isTrusted === true,
        connected: canvas.isConnected === true,
        sameDocument: canvas.ownerDocument === document,
        visibility: document.visibilityState || null,
        focused: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
        activation: typeof navigator !== 'undefined' ? navigator.userActivation?.isActive ?? null : null
      });
      const settled = error => {
        if (pendingCapture !== request) return;
        pendingCapture = null;
        html.dataset.shellCaptureStatus = inputCaptured() ? 'captured' : error ? 'denied' : 'uncaptured';
        if (error) html.dataset.shellCaptureError = `${error.name || 'Error'}: ${error.message || ''}`.slice(0, 256);
      };
      try {
        const pending = canvas.requestPointerLock();
        request.promise = Boolean(pending && typeof pending.then === 'function');
        if (request.promise) pending.then(() => settled(), error => settled(error));
        return true;
      } catch (error) {
        settled(error);
        return false;
      }
    }

    function captureRequestFailed() {
      // Older browsers return undefined and signal completion only by event.
      // Promise requests use their own token, so a stale error cannot clear
      // a newer request before its rejection callback runs.
      if (!pendingCapture?.promise) {
        pendingCapture = null;
        html.dataset.shellCaptureStatus = 'denied';
        // The event may arrive after the Promise rejection. Preserve its
        // useful DOMException message instead of replacing it with a label.
        if (!html.dataset.shellCaptureError) html.dataset.shellCaptureError = 'PointerLockError';
      }
    }

    function protectCapturedKey(event) {
      if (engineState !== ENGINE_STATES.GAMEPLAY || !inputCaptured() || event.ctrlKey || event.metaKey || event.altKey) return;
      const owned = config.browserOwnedKeys || ['Tab', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', '/'];
      if (owned.includes(event.key)) event.preventDefault();
    }

    function gameSurfaceActive() {
      return canvas && !canvas.hidden && !runtime?.hidden && !document.hidden &&
        document.hasFocus?.() !== false && !document.pointerLockElement;
    }

    function rememberMenuKey(event) {
      // Observe before native window/canvas handlers can stop propagation.
      // Enter and Escape can also open submenus. Only a subsequent native
      // state transition can consume this key, even if it arrives after keyup.
      if (!event.isTrusted || event.repeat) return;
      keyboardGesture = null;
      if (config.pointerLock !== true || !gameSurfaceActive() || event.isComposing ||
          event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
          (event.key !== 'Enter' && event.key !== 'Escape') ||
          (engineState !== ENGINE_STATES.MENU && engineState !== ENGINE_STATES.PAUSED)) return;
      if (event.target?.isContentEditable ||
          ![canvas, runtime, body, html].includes(event.target)) return;
      keyboardGesture = { event, intentBefore: readCaptureIntent(), expires: performance.now() + 500 };
    }

    function cancelInteractions() {
      keyboardGesture = null;
      setControllerCursor(null);
      clearPointerIntentGestures();
      if (captureFrame) cancelAnimationFrame(captureFrame);
      captureFrame = 0;
      if (pendingCapture) discardLateCapture = true;
    }

    function refreshAuthoritativeState() {
      if (typeof config.readEngineState !== 'function') return engineState;
      const reported = String(config.readEngineState() || '').toLowerCase();
      if (Object.values(ENGINE_STATES).includes(reported) && reported !== engineState) setEngineState(reported);
      return engineState;
    }

    function captureAfterInteraction(event) {
      if (captureFrame) cancelAnimationFrame(captureFrame);
      captureFrame = requestAnimationFrame(() => {
        captureFrame = 0;
        refreshAuthoritativeState();
        if (captureDesired()) requestInputCapture(event);
      });
    }

    function pointerPosition(eventOrX, clientY, pointerOptions) {
      const event = eventOrX && typeof eventOrX === 'object' ? eventOrX : null;
      const pointer = pointerOptions || {};
      return mapPointerPoint(
        canvas,
        event ? event.clientX : eventOrX,
        event ? event.clientY : clientY,
        pointer.width || config.pointerWidth || canvas?.width,
        pointer.height || config.pointerHeight || canvas?.height,
        { fit: pointer.fit || config.pointerFit, clamp: pointer.clamp }
      );
    }

    // Controller-driven absolute pointers share the mouse's fitted content
    // rectangle. Only draw a cursor for games that rely on the host cursor.
    // The adapter sends native input separately, without synthetic DOM events.
    function setControllerCursor(point) {
      if (destroyed || !point || !runtime || !gameSurfaceActive() ||
          !Number.isFinite(point.normalizedX) || !Number.isFinite(point.normalizedY) ||
          canvas.getClientRects?.().length === 0) {
        if (controllerPoint) {
          controllerPoint = null;
          controllerCursor.hidden = true;
          updateHostCursor(inputCaptured());
        }
        return false;
      }
      if (!controllerCursor) {
        controllerCursor = document.createElement('span');
        controllerCursor.setAttribute('aria-hidden', 'true');
        controllerCursor.setAttribute('data-shell-controller-cursor', '');
        runtime.appendChild(controllerCursor);
      }
      controllerPoint = {
        normalizedX: Math.max(0, Math.min(1, point.normalizedX)),
        normalizedY: Math.max(0, Math.min(1, point.normalizedY))
      };
      updateHostCursor(false);
      if (!controllerPoint) return false;
      const rect = pointerPosition(0, 0).clientRect;
      const x = rect.left + Math.min(Math.max(0, rect.width - 1), rect.width * controllerPoint.normalizedX);
      const y = rect.top + Math.min(Math.max(0, rect.height - 1), rect.height * controllerPoint.normalizedY);
      controllerCursor.style.transform = `translate(${x}px, ${y}px)`;
      controllerCursor.hidden = false;
      return true;
    }

    function publishPointer(event) {
      setControllerCursor(null);
      if (!canvas) return;
      const captured = inputCaptured();
      if (!captured && menuCursor === MENU_CURSOR_MODES.NONE && menuCursorStates.has(engineState)) return;
      const detail = captured
        ? Object.freeze({
            movementX: Number.isFinite(Number(event.movementX)) ? Number(event.movementX) : 0,
            movementY: Number.isFinite(Number(event.movementY)) ? Number(event.movementY) : 0,
            state: engineState,
            canvas,
            captured: true
          })
        : Object.freeze({ ...pointerPosition(event), state: engineState, canvas, captured: false });
      config.onPointerMove?.(detail, event);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-pointer', { detail }));
    }

    function pointerGestureKey(event) {
      const pointerId = Number.isFinite(Number(event.pointerId)) ? Number(event.pointerId) : 'mouse';
      const button = Number.isFinite(Number(event.button)) ? Number(event.button) : 0;
      return `${pointerId}:${button}`;
    }

    function clearPointerIntentGestures(event) {
      if (!event || !Number.isFinite(Number(event.pointerId))) {
        pointerIntentGestures.clear();
        return;
      }
      const prefix = `${Number(event.pointerId)}:`;
      for (const key of pointerIntentGestures.keys()) {
        if (key.startsWith(prefix)) pointerIntentGestures.delete(key);
      }
    }

    function publishPointerButton(event) {
      setControllerCursor(null);
      keyboardGesture = null;
      if (!canvas || inputCaptured()) return;
      if (menuCursor === MENU_CURSOR_MODES.NONE && menuCursorStates.has(engineState)) return;
      const point = pointerPosition(event);
      const detail = Object.freeze({ ...point, state: engineState, canvas, button: event.button, pressed: event.type === 'pointerdown' });
      const gestureKey = pointerGestureKey(event);
      const intentBefore = readCaptureIntent();
      if (event.type === 'pointerdown') {
        clearPointerIntentGestures(event);
        pointerIntentGestures.set(gestureKey, Object.freeze({ intentBefore }));
      }
      const trackedGesture = event.type === 'pointerup' ? pointerIntentGestures.get(gestureKey) : null;
      config.onPointerButton?.(detail, event);
      if (event.type === 'pointerup') {
        // Pointer lock must be requested before this trusted activation ends.
        // The adapter/native seam therefore exposes launch intent while its
        // pointerButton callback is still on the stack. Keep the rAF check as
        // a compatibility fallback for state that becomes visible next frame.
        refreshAuthoritativeState();
        const intentAfter = readCaptureIntent();
        const eventScopedIntent = Boolean(trackedGesture && !trackedGesture.intentBefore && intentAfter);
        clearPointerIntentGestures(event);
        if (eventScopedIntent) {
          trustedIntentEvent = event;
          try { requestInputCapture(event, { trustedIntent: true }); } finally { trustedIntentEvent = null; }
        } else if (captureDesired()) requestInputCapture(event);
      }
    }

    async function resumeAudio() {
      const host = typeof globalThis !== 'undefined' ? globalThis : window;
      const contexts = [
        host.SDL2 && host.SDL2.audioContext,
        host.SDL && host.SDL.audioContext,
        host.SDL && host.SDL.audio && host.SDL.audio.ctx,
        host.AL && host.AL.currentContext && host.AL.currentContext.audioCtx,
        host.Howler && host.Howler.ctx,
        config.audioContext
      ].filter(Boolean);
      for (const context of new Set(contexts)) {
        if (context.state === 'suspended' && typeof context.resume === 'function') {
          try { await context.resume(); } catch (_) {}
        }
      }
      window.dispatchEvent(new CustomEvent('wasm-game-framework-user-gesture'));
    }

    html.classList.add('wasm-game-framework');
    body.classList.add('wasm-game-framework');
    if (launcher) launcher.setAttribute('data-shell-launcher', '');
    if (card) card.setAttribute('data-shell-card', config.wideCard ? 'wide' : '');
    if (loading) loading.setAttribute('data-shell-loading', '');
    if (runtime) runtime.setAttribute('data-shell-runtime', '');
    if (canvas) {
      canvas.setAttribute('data-shell-canvas', '');
      canvas.setAttribute('data-shell-pixelated', pixelated ? 'true' : 'false');
    }
    html.dataset.shellEngineState = engineState;
    updateHostCursor(inputCaptured());

    if (config.desktopNotice !== false && !document.querySelector('[data-shell-desktop-notice]')) {
      const notice = document.createElement('div');
      notice.setAttribute('data-shell-desktop-notice', '');
      notice.setAttribute('role', 'note');
      notice.textContent = config.desktopNoticeText || 'This experience works best on a desktop with a keyboard and mouse.';
      body.appendChild(notice);
    }

    if (config.graphics === false) graphics.forEach(node => { node.hidden = true; });
    if (config.identity === false) identity.forEach(node => { node.hidden = true; });
    if (config.advanced === false) advanced.forEach(node => { node.hidden = true; });

    if (config.theme) {
      for (const [name, value] of Object.entries(config.theme)) {
        if (value) html.style.setProperty(`--wasm-game-framework-${name}`, String(value));
      }
    }

    function resize() {
      if (destroyed || !canvas) return null;
      const viewport = window.visualViewport;
      const viewWidth = viewport ? viewport.width : window.innerWidth;
      const viewHeight = viewport ? viewport.height : window.innerHeight;
      const requestedWidth = Math.max(1, Math.floor(viewWidth));
      const requestedHeight = Math.max(1, Math.floor(viewHeight));
      const nativeManaged = displayMode === DISPLAY_MODES.DYNAMIC &&
        (config.nativeManaged === true || typeof config.onNativeResizeRequest === 'function');
      const rect = displayMode ? resolveDisplayRect(viewWidth, viewHeight, displayMode, {
        nativeManaged,
        bufferWidth: canvas.width,
        bufferHeight: canvas.height,
        aspectTolerance: config.aspectTolerance,
        resizeTransition: config.resizeTransition
      }) : { ...fitRect(viewWidth, viewHeight, aspect, fit), displayMode: null, nativeSynchronized: true };
      const cssWidth = Math.max(1, Math.floor(rect.width));
      const cssHeight = Math.max(1, Math.floor(rect.height));
      // SDL/Emscripten writes desktop-sized inline width/height styles when a
      // native window is created. Custom properties plus !important CSS keep
      // the browser viewport authoritative without fighting those mutations.
      canvas.style.setProperty('--wasm-game-framework-canvas-width', `${cssWidth}px`);
      canvas.style.setProperty('--wasm-game-framework-canvas-height', `${cssHeight}px`);
      canvas.style.aspectRatio = 'auto';
      if (config.syncBackbuffer) {
        const scale = Math.min(maxDpr, positive(window.devicePixelRatio, 1));
        const bufferWidth = Math.max(2, Math.round(cssWidth * scale));
        const bufferHeight = Math.max(2, Math.round(cssHeight * scale));
        if (canvas.width !== bufferWidth) canvas.width = bufferWidth;
        if (canvas.height !== bufferHeight) canvas.height = bufferHeight;
      }
      const detail = {
        displayMode,
        requestedWidth,
        requestedHeight,
        cssWidth,
        cssHeight,
        bufferWidth: canvas.width,
        bufferHeight: canvas.height,
        aspect: cssWidth / cssHeight,
        fit: displayMode === DISPLAY_MODES.DYNAMIC ? 'fill' : 'contain',
        nativeSynchronized: rect.nativeSynchronized
      };
      if (typeof config.onNativeResizeRequest === 'function') config.onNativeResizeRequest(detail);
      if (controllerPoint) setControllerCursor(controllerPoint);
      if (typeof config.onResize === 'function') config.onResize(detail);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-resize', { detail }));
      return detail;
    }

    function scheduleResize() {
      if (destroyed || resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        resize();
      });
    }

    function scheduleFullscreenResize() {
      scheduleResize();
      if (fullscreenResizeFrame) cancelAnimationFrame(fullscreenResizeFrame);
      let samplesRemaining = 3;
      const sampleSettledViewport = () => {
        fullscreenResizeFrame = 0;
        resize();
        samplesRemaining -= 1;
        if (!destroyed && samplesRemaining > 0) fullscreenResizeFrame = requestAnimationFrame(sampleSettledViewport);
      };
      fullscreenResizeFrame = requestAnimationFrame(sampleSettledViewport);
    }

    function contextLost(event) {
      event.preventDefault();
      cancelInteractions();
      config.onContextLost?.(event);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-context-lost'));
    }

    function contextRestored(event) {
      config.onContextRestored?.(event);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-context-restored'));
    }

    window.addEventListener('resize', scheduleResize, { passive: true });
    window.visualViewport?.addEventListener('resize', scheduleResize, { passive: true });
    document.addEventListener('fullscreenchange', scheduleFullscreenResize);
    document.addEventListener('pointerlockchange', publishInputCapture);
    document.addEventListener('pointerlockerror', captureRequestFailed);
    document.addEventListener('keydown', protectCapturedKey, true);
    if (canvas) {
      window.addEventListener('keydown', rememberMenuKey, true);
      window.addEventListener('blur', cancelInteractions);
      document.addEventListener('visibilitychange', cancelInteractions);
      canvas.addEventListener('pointerdown', requestInputCapture);
      canvas.addEventListener('pointermove', publishPointer);
      canvas.addEventListener('pointerdown', publishPointerButton);
      canvas.addEventListener('pointerup', publishPointerButton);
      canvas.addEventListener('pointercancel', clearPointerIntentGestures);
      canvas.addEventListener('lostpointercapture', clearPointerIntentGestures);
      // Native intent is evaluated synchronously by publishPointerButton.
      // Retain a next-frame fallback for engines that publish state one frame
      // after dispatch (although a browser may reject capture after activation).
      canvas.addEventListener('pointerup', captureAfterInteraction);
      canvas.addEventListener('pointerdown', resumeAudio, { passive: true });
      canvas.addEventListener('keydown', resumeAudio, { passive: true });
      canvas.addEventListener('webglcontextlost', contextLost);
      canvas.addEventListener('webglcontextrestored', contextRestored);
    }
    if (runtime && typeof MutationObserver !== 'undefined') {
      runtimeObserver = new MutationObserver(scheduleResize);
      runtimeObserver.observe(runtime, {
        attributes: true,
        attributeFilter: ['hidden', 'class', 'style']
      });
    }
    if (canvas && typeof MutationObserver !== 'undefined') {
      canvasObserver = new MutationObserver(scheduleResize);
      canvasObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
    }
    publishInputCapture();
    resize();
    if (config.preferences) preferences = createPreferences(config.preferences === true ? {} : config.preferences);

    const controllerConfig = config.controller && typeof config.controller === 'object'
      ? config.controller
      : { mode: config.controller };
    const controllerMode = normalizeControllerMode(controllerConfig);
    if (!controllerMode) throw new Error('Controller mode must be disabled, wasdMouse, or custom.');

    function updateControllerUi(detail) {
      if (!controllerRow || controllerMode === CONTROLLER_MODES.DISABLED) return;
      controllerRow.hidden = false;
      const selected = detail.selection || controllerSelect?.value || 'auto';
      if (controllerSelect) {
        const choices = [
          { value: 'disabled', label: 'Disabled' },
          { value: 'auto', label: 'Auto-detect' },
          ...detail.controllers.map(gamepad => ({ value: gamepad.key, label: gamepad.label || gamepad.id }))
        ];
        const values = new Set(choices.map(choice => choice.value));
        if (!values.has(selected) && selected.startsWith('device:')) {
          choices.push({ value: selected, label: 'Selected controller (disconnected)' });
        }
        controllerSelect.textContent = '';
        for (const choice of choices) {
          const option = document.createElement('option');
          option.value = choice.value;
          option.textContent = choice.label;
          option.selected = choice.value === selected;
          controllerSelect.appendChild(option);
        }
      }
      if (controllerStatus) {
        const active = detail.controllers.find(gamepad => gamepad.index === detail.activeIndex);
        controllerStatus.textContent = selected === 'disabled'
          ? 'Controller input is disabled.'
          : active
            ? `${active.label || active.id} connected.`
            : detail.supported
              ? 'Connect a USB or Bluetooth controller, then press any button.'
              : 'This browser does not expose the Gamepad API.';
      }
    }

    if (controllerMode !== CONTROLLER_MODES.DISABLED) {
      controller = createControllerManager({
        ...controllerConfig,
        mode: controllerMode,
        selection: preferences?.values().controller || controllerConfig.defaultSelection || 'auto',
        onFrame: detail => config.onControllerFrame?.(detail),
        onChange: detail => {
          if (detail.activeIndex == null || detail.selection === 'disabled') setControllerCursor(null);
          updateControllerUi(detail);
          config.onControllerChange?.(detail);
        }
      });
      controllerSelectionChanged = () => {
        controller.select(controllerSelect.value);
      };
      controllerSelect?.addEventListener('change', controllerSelectionChanged);
      updateControllerUi(controller.state());
      controller.start();
    } else if (controllerRow) {
      controllerRow.hidden = true;
    }

    function setEngineState(next, stateOptions) {
      const value = String(next || '').toLowerCase();
      if (!Object.values(ENGINE_STATES).includes(value)) throw new Error(`Unknown engine state: ${next}`);
      const prior = engineState;
      engineState = value;
      html.dataset.shellEngineState = engineState;
      const gesture = prior !== value ? keyboardGesture : null;
      if (gesture || stateOptions?.capture) keyboardGesture = null;
      if (!captureDesired()) {
        releaseOwnedCapture();
      } else {
        const keyboardCapture = gesture && performance.now() <= gesture.expires && gameSurfaceActive() &&
          (value === ENGINE_STATES.GAMEPLAY || !gesture.intentBefore);
        canvas?.focus?.({ preventScroll: true });
        if (stateOptions?.capture === true) requestInputCapture(stateOptions.event);
        else if (keyboardCapture) requestInputCapture(gesture.event);
      }
      updateHostCursor(inputCaptured());
      const detail = Object.freeze({
        prior, state: engineState, captured: inputCaptured(),
        ...(value === ENGINE_STATES.CRASHED && typeof stateOptions?.message === 'string'
          ? { message: stateOptions.message.slice(0, 512) } : {})
      });
      config.onEngineStateChange?.(detail);
      window.dispatchEvent(new CustomEvent('wasm-game-framework-engine-state', { detail }));
      return detail;
    }

    return Object.freeze({
      config: Object.freeze({
        displayMode: normalizeDisplayMode(config.displayMode),
        fit: config.fit === 'fill' ? 'fill' : 'contain',
        aspect: positive(config.aspect, 4 / 3),
        get menuCursor() { return menuCursor; }
      }),
      launcher,
      loading,
      runtime,
      canvas,
      resumeAudio,
      inputCaptured,
      requestInputCapture,
      pointerPosition,
      setControllerCursor,
      engineState: () => engineState,
      setEngineState,
      setMenuCursor(mode) {
        const next = normalizeMenuCursor(mode);
        if (!next) throw new Error('menuCursor must be native, browser, or none.');
        menuCursor = next;
        clearPointerIntentGestures();
        updateHostCursor(inputCaptured());
        return menuCursor;
      },
      preferences,
      controller,
      resize,
      setDisplay(next) {
        const display = next || {};
        if (display.displayMode !== undefined || display.mode !== undefined) {
          displayMode = normalizeDisplayMode(display.displayMode === undefined ? display.mode : display.displayMode);
        }
        if (display.aspect !== undefined) aspect = positive(display.aspect, aspect);
        if (display.fit !== undefined) fit = display.fit === 'fill' ? 'fill' : 'contain';
        if (display.pixelated !== undefined) {
          pixelated = Boolean(display.pixelated);
          if (canvas) canvas.setAttribute('data-shell-pixelated', pixelated ? 'true' : 'false');
        }
        return resize();
      },
      setDisplayMode(mode) {
        const normalized = normalizeDisplayMode(mode);
        if (!normalized) throw new Error(`Unknown display mode: ${mode}`);
        displayMode = normalized;
        return resize();
      },
      showLauncher() {
        setEngineState(ENGINE_STATES.LAUNCHER);
        if (launcher) launcher.hidden = false;
        if (loading) loading.hidden = true;
        if (runtime) runtime.hidden = true;
      },
      showLoading() {
        setEngineState(ENGINE_STATES.LOADING);
        if (launcher) launcher.hidden = true;
        if (loading) loading.hidden = false;
        // The loading panel already overlays the runtime. Hiding a canvas
        // that is acquiring/retaining capture invalidates its browser target.
        if (runtime) runtime.hidden = !captureDesired();
      },
      showRuntime() {
        const entering = runtime?.hidden || loading?.hidden === false || launcher?.hidden === false;
        if (launcher) launcher.hidden = true;
        if (loading) loading.hidden = true;
        if (runtime) runtime.hidden = false;
        // Once the launch form disappears, route the first menu key to the
        // native canvas. Document-level SDL handlers alone miss adapter input.
        if (entering && !destroyed && (!document.activeElement || document.activeElement === body ||
            launcher?.contains?.(document.activeElement) || loading?.contains?.(document.activeElement))) {
          canvas?.focus?.({ preventScroll: true });
        }
        scheduleResize();
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        window.removeEventListener('resize', scheduleResize);
        window.visualViewport?.removeEventListener('resize', scheduleResize);
        document.removeEventListener('fullscreenchange', scheduleFullscreenResize);
        document.removeEventListener('pointerlockchange', publishInputCapture);
        document.removeEventListener('pointerlockerror', captureRequestFailed);
        cancelInteractions();
        controllerCursor?.remove();
        controllerCursor = null;
        releaseOwnedCapture();
        pendingCapture = null;
        document.removeEventListener('keydown', protectCapturedKey, true);
        controller?.stop();
        if (controllerSelectionChanged) controllerSelect?.removeEventListener('change', controllerSelectionChanged);
        if (canvas) {
          window.removeEventListener('keydown', rememberMenuKey, true);
          window.removeEventListener('blur', cancelInteractions);
          document.removeEventListener('visibilitychange', cancelInteractions);
          canvas.removeEventListener('webglcontextlost', contextLost);
          canvas.removeEventListener('webglcontextrestored', contextRestored);
          canvas.removeEventListener('pointerdown', requestInputCapture);
          canvas.removeEventListener('pointerup', captureAfterInteraction);
          canvas.removeEventListener('pointermove', publishPointer);
          canvas.removeEventListener('pointerdown', publishPointerButton);
          canvas.removeEventListener('pointerup', publishPointerButton);
          canvas.removeEventListener('pointercancel', clearPointerIntentGestures);
          canvas.removeEventListener('lostpointercapture', clearPointerIntentGestures);
          canvas.removeEventListener('pointerdown', resumeAudio);
          canvas.removeEventListener('keydown', resumeAudio);
        }
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        if (fullscreenResizeFrame) cancelAnimationFrame(fullscreenResizeFrame);
        canvasObserver?.disconnect();
        runtimeObserver?.disconnect();
      }
    });
  }

  const api = Object.freeze({
    version: '0.9.6',
    publicBasePath,
    publicUrl,
    DISPLAY_MODES,
    ENGINE_STATES,
    CONTROLLER_MODES,
    MENU_CURSOR_MODES,
    validateAdapterContract,
    normalizeControllerMode,
    normalizeMenuCursor,
    configure,
    fitRect,
    mapPointerPoint,
    resolveDisplayRect,
    detectCapabilities,
    requireCapabilities,
    createPreferences,
    readLaunchPreferences,
    createControllerManager,
    normalizeWasdMouseController,
    createQualityController,
    createPersistentFs,
    createPersistenceManager,
    resolvePersistenceRoot,
    createDiagnostics,
    requestStorageDurability,
    resolveDeployment,
    createDataCache,
    createOwnerDataSet,
    normalizeDataValidatorDeclaration,
    dataValidatorCacheTag,
    createBoundedDataReader,
    runDataValidator,
    runMediaBundleValidator,
    normalizeMediaRelativeName,
    mediaLibraryLauncherVisible,
    normalizeMediaEntryId,
    resolveMediaSelection,
    validateOwnerFile,
    ownerFileValidation,
    mountOwnerFiles,
    createContainerDataClient,
    createPasswordClient,
    createWakeClient
  });
  if (typeof globalThis !== 'undefined') globalThis.WasmGameFramework = api;
  return api;
});
