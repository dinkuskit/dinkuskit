import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
  MOTION_STORAGE_KEY,
  REDUCED_MOTION_QUERY,
  isMotionPaused,
  mountMotionSwitch,
  setMotionPreference,
  subscribeMotionPreference,
  toggleMotionPreference,
} from '../src/fx/motion-preference.ts';
import { createMotionViewportPool, initSurfaceFx } from '../src/fx/surface-fx.ts';
import { bootPluginCubes } from '../src/fx/plugin-cubes-3d.ts';

const switchSource = readFileSync(new URL('../src/components/MotionSwitch.astro', import.meta.url), 'utf8');
const layoutSource = readFileSync(new URL('../src/layouts/Site.astro', import.meta.url), 'utf8');
const headScript = layoutSource.match(/<script is:inline data-motion-init>([\s\S]*?)<\/script>/)?.[1] ?? '';
const css = readFileSync(new URL('../src/styles/site.css', import.meta.url), 'utf8');
const helperSource = readFileSync(new URL('../src/fx/motion-preference.ts', import.meta.url), 'utf8');
const surfaceSource = readFileSync(new URL('../src/fx/surface-fx.ts', import.meta.url), 'utf8');
const cubesSource = readFileSync(new URL('../src/fx/plugin-cubes-3d.ts', import.meta.url), 'utf8');

function createMotionHarness({ systemReduced = false, saved = null, storage = true } = {}) {
  const store = new Map(saved === null ? [] : [[MOTION_STORAGE_KEY, saved]]);
  const localStorageMock = {
    getItem(key) {
      if (!storage) throw new Error('storage refused');
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      if (!storage) throw new Error('storage refused');
      store.set(key, String(value));
    },
  };
  const mediaListeners = new Set();
  const mediaQuery = {
    matches: systemReduced,
    addEventListener(type, fn) {
      if (type === 'change') mediaListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'change') mediaListeners.delete(fn);
    },
  };
  const root = { dataset: {} };
  const events = new EventTarget();
  const env = {
    root,
    storage: localStorageMock,
    matchMedia: query => {
      assert.equal(query, REDUCED_MOTION_QUERY);
      return mediaQuery;
    },
    events,
  };
  const headContext = vm.createContext({
    localStorage: localStorageMock,
    document: { documentElement: root },
  });
  return {
    store,
    root,
    env,
    events,
    runHead() {
      vm.runInContext(headScript, headContext);
    },
    systemTurns(reduced) {
      mediaQuery.matches = reduced;
      for (const fn of mediaListeners) fn();
    },
  };
}

function createSwitchButton() {
  const clickListeners = new Set();
  const attrs = new Map([
    ['aria-label', 'Pause animations'],
    ['aria-pressed', 'false'],
  ]);
  return {
    hidden: true,
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    addEventListener(type, fn) {
      if (type === 'click') clickListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'click') clickListeners.delete(fn);
    },
    press() {
      for (const fn of clickListeners) fn();
    },
  };
}

function createClassList() {
  const classes = new Set();
  return {
    add(name) {
      classes.add(name);
    },
    remove(name) {
      classes.delete(name);
    },
    contains(name) {
      return classes.has(name);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      }
      if (force) classes.add(name);
      else classes.delete(name);
      return force;
    },
  };
}

function createStyleMap() {
  const props = new Map();
  return {
    props,
    setProperty(name, value) {
      props.set(name, String(value));
    },
    removeProperty(name) {
      props.delete(name);
    },
    getPropertyValue(name) {
      return props.get(name) ?? '';
    },
  };
}

async function withMockGlobals(overrides, run) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, { existed: Object.hasOwn(globalThis, key), value: globalThis[key] });
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  try {
    return await run();
  } finally {
    for (const [key, entry] of previous.entries()) {
      if (entry.existed) {
        Object.defineProperty(globalThis, key, { value: entry.value, configurable: true, writable: true });
      } else {
        delete globalThis[key];
      }
    }
  }
}

test('motion preference follows OS reduced-motion until explicitly toggled, then persists', () => {
  const harness = createMotionHarness({ systemReduced: false });
  const observed = [];
  const unsubscribe = subscribeMotionPreference(paused => observed.push(paused), harness.env);

  assert.equal(isMotionPaused(harness.env), false);
  assert.equal(harness.root.dataset.motion, undefined);

  harness.systemTurns(true);
  assert.equal(isMotionPaused(harness.env), true);
  assert.deepEqual(observed, [true]);

  assert.equal(toggleMotionPreference(harness.env), false);
  assert.equal(harness.root.dataset.motion, 'running');
  assert.equal(harness.store.get(MOTION_STORAGE_KEY), 'running');
  assert.equal(isMotionPaused(harness.env), false);

  // Explicit choice outlasts subsequent OS changes.
  harness.systemTurns(false);
  harness.systemTurns(true);
  assert.equal(isMotionPaused(harness.env), false);

  assert.equal(setMotionPreference('paused', harness.env), true);
  assert.equal(harness.root.dataset.motion, 'paused');
  assert.equal(harness.store.get(MOTION_STORAGE_KEY), 'paused');
  assert.equal(isMotionPaused(harness.env), true);

  // Cross-tab storage sync updates root attribute and notifies subscribers.
  harness.store.set(MOTION_STORAGE_KEY, 'running');
  const storageEvent = new Event('storage');
  Object.defineProperty(storageEvent, 'key', { value: MOTION_STORAGE_KEY });
  harness.events.dispatchEvent(storageEvent);
  assert.equal(harness.root.dataset.motion, 'running');
  assert.equal(isMotionPaused(harness.env), false);

  unsubscribe();
});

test('head inline script applies kept choice before first paint and ignores unknown values or storage errors', () => {
  const keptPaused = createMotionHarness({ systemReduced: false, saved: 'paused' });
  keptPaused.runHead();
  assert.equal(keptPaused.root.dataset.motion, 'paused');
  assert.equal(isMotionPaused(keptPaused.env), true);

  const keptRunning = createMotionHarness({ systemReduced: true, saved: 'running' });
  keptRunning.runHead();
  assert.equal(keptRunning.root.dataset.motion, 'running');
  assert.equal(isMotionPaused(keptRunning.env), false);

  const odd = createMotionHarness({ systemReduced: true, saved: 'slow' });
  odd.runHead();
  assert.equal(odd.root.dataset.motion, undefined);
  assert.equal(isMotionPaused(odd.env), true);

  const refused = createMotionHarness({ systemReduced: false, storage: false });
  assert.doesNotThrow(() => refused.runHead());
  assert.doesNotThrow(() => toggleMotionPreference(refused.env));
  assert.equal(refused.root.dataset.motion, 'paused');
  assert.equal(isMotionPaused(refused.env), true);
});

test('MotionSwitch mounts next to ThemeSwitch with accessible toggle semantics and CSS pause rules', () => {
  assert.match(layoutSource, /<span class="header-switches">\s*<MotionSwitch \/>\s*<ThemeSwitch \/>\s*<\/span>/);
  assert.match(switchSource, /class="motion-switch"/);
  assert.match(switchSource, /data-motion-switch/);
  assert.match(switchSource, /aria-label="Pause animations"/);
  assert.match(switchSource, /aria-pressed="false"/);
  assert.match(css, /\.motion-switch, \.theme-switch \{[^}]*width: 2\.25rem; height: 2\.25rem;[^}]*border: 1px solid var\(--control-border\);/);
  assert.match(css, /:is\(button, input, select, textarea, summary\):focus-visible \{ outline: 3px solid var\(--focus\);/);
  assert.match(css, /:root\[data-motion="paused"\] \*,/);
  assert.match(css, /animation-play-state: paused !important;/);

  const harness = createMotionHarness({ systemReduced: false });
  const button = createSwitchButton();
  const unmount = mountMotionSwitch(button, harness.env);

  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('title'), 'Pause animations');

  harness.systemTurns(true);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('title'), 'Resume animations');

  button.press();
  assert.equal(harness.root.dataset.motion, 'running');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('title'), 'Pause animations');

  button.press();
  assert.equal(harness.root.dataset.motion, 'paused');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('title'), 'Resume animations');

  unmount();
});

test('surface-fx dither pool pauses immediately on a still frame and resumes cleanly (including OS reduced-motion override)', () => {
  const harness = createMotionHarness({ systemReduced: false });
  let registeredHooks = null;
  let baseRebalanceCount = 0;
  const basePool = {
    register(_el, hooks) {
      registeredHooks = hooks;
      hooks.renderStatic?.();
      hooks.start?.();
      return () => {};
    },
    rebalance() {
      baseRebalanceCount += 1;
      if (!isMotionPaused({ matchMedia: harness.env.matchMedia, root: { dataset: {} }, storage: null })) {
        registeredHooks?.start?.();
      } else {
        registeredHooks?.stop?.();
      }
    },
  };

  let starts = 0;
  let stops = 0;
  let staticRenders = 0;
  const motionPool = createMotionViewportPool(basePool, harness.env);
  const unregister = motionPool.register({}, {
    start: () => { starts += 1; },
    stop: () => { stops += 1; },
    renderStatic: () => { staticRenders += 1; },
  });

  assert.equal(staticRenders, 1);
  assert.equal(starts, 1);
  assert.equal(stops, 0);

  // Pausing stops immediately and blocks later viewport rebalance restarts.
  setMotionPreference('paused', harness.env);
  assert.equal(stops, 1);
  basePool.rebalance();
  assert.equal(starts, 1, 'base pool rebalance cannot restart a paused shader');

  // Resuming restarts cleanly.
  setMotionPreference('running', harness.env);
  assert.equal(starts, 2);
  assert.equal(baseRebalanceCount >= 2, true);

  // Even when OS prefers-reduced-motion turns on, explicit running choice keeps animating.
  harness.systemTurns(true);
  assert.equal(stops, 1);

  unregister();
  motionPool.destroy();
});

test('surface-fx card tilt pauses immediately (canceling rAF and clearing tilt vars) and resumes cleanly', async () => {
  const harness = createMotionHarness({ systemReduced: false });
  const winEvents = new EventTarget();
  const docEvents = new EventTarget();
  const rootStyle = createStyleMap();
  const cardStyle = createStyleMap();
  const cardClasses = createClassList();
  const card = {
    classList: cardClasses,
    style: cardStyle,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 }),
  };

  let nextFrameId = 1;
  const scheduled = new Map();
  let canceledIds = [];
  const raf = cb => {
    const id = nextFrameId++;
    scheduled.set(id, cb);
    return id;
  };
  const caf = id => {
    canceledIds.push(id);
    scheduled.delete(id);
  };
  const flushRaf = () => {
    const callbacks = [...scheduled.values()];
    scheduled.clear();
    for (const cb of callbacks) cb(16);
  };

  const mockWindow = {
    ditherPatternSvg: () => '<svg width="100%" height="100%"></svg>',
    mountDitherShader: () => null,
    defaultViewportPool: { register: () => () => {}, rebalance: () => {} },
    addEventListener: (t, fn, opts) => winEvents.addEventListener(t, fn, opts),
    removeEventListener: (t, fn) => winEvents.removeEventListener(t, fn),
  };
  const mockDocument = {
    documentElement: {
      dataset: harness.root.dataset,
      style: rootStyle,
      addEventListener: (t, fn) => docEvents.addEventListener(t, fn),
      removeEventListener: (t, fn) => docEvents.removeEventListener(t, fn),
    },
    querySelector: () => null,
    querySelectorAll: selector => {
      if (selector === '.content-page .text-section' || selector === '.content-split .text-section') {
        return [card];
      }
      return [];
    },
  };

  await withMockGlobals(
    {
      window: mockWindow,
      document: mockDocument,
      addEventListener: mockWindow.addEventListener,
      removeEventListener: mockWindow.removeEventListener,
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      matchMedia: query => ({ matches: query === '(hover: hover) and (pointer: fine)', addEventListener() {}, removeEventListener() {} }),
    },
    () => {
      const cleanup = initSurfaceFx(harness.env);
      assert.equal(cardClasses.contains('fx-card'), true);
      assert.equal(cardClasses.contains('fx-tilt'), true);
      flushRaf();

      const move = new Event('pointermove');
      Object.defineProperty(move, 'pointerType', { value: 'mouse' });
      Object.defineProperty(move, 'clientX', { value: 120 });
      Object.defineProperty(move, 'clientY', { value: 80 });
      winEvents.dispatchEvent(move);
      assert.equal(scheduled.size, 1);
      flushRaf();
      assert.notEqual(cardStyle.getPropertyValue('--rx'), '');
      assert.notEqual(cardStyle.getPropertyValue('--ry'), '');

      // Queue another frame then pause before it runs: rAF cancels and tilt vars clear.
      winEvents.dispatchEvent(move);
      assert.equal(scheduled.size, 1);
      setMotionPreference('paused', harness.env);
      assert.equal(canceledIds.length, 1);
      assert.equal(scheduled.size, 0);
      assert.equal(cardClasses.contains('fx-tilt'), false);
      assert.equal(cardStyle.getPropertyValue('--rx'), '');
      assert.equal(cardStyle.getPropertyValue('--near'), '');

      // Pointer moves while paused schedule nothing.
      winEvents.dispatchEvent(move);
      assert.equal(scheduled.size, 0);

      // Resuming re-enables tilt and queues update.
      setMotionPreference('running', harness.env);
      assert.equal(cardClasses.contains('fx-tilt'), true);
      assert.equal(scheduled.size, 1);
      flushRaf();
      assert.notEqual(cardStyle.getPropertyValue('--rx'), '');

      cleanup();
    },
  );
});

test('plugin-cubes-3d pauses rAF / restores 2D fallback immediately when paused and resumes cleanly', async () => {
  const harness = createMotionHarness({ systemReduced: false });
  const hostClasses = createClassList();
  const stage = {
    hidden: true,
    parentElement: { classList: hostClasses },
    getAttribute(name) {
      if (name === 'data-plugin-cube') return 'Commerce';
      if (name === 'data-plugin-model') return '/models/plugins/commerce.glb';
      return null;
    },
    getBoundingClientRect: () => ({ width: 84, height: 84 }),
    appendChild() {},
    addEventListener() {},
    setPointerCapture() {},
  };

  let renders = 0;
  let disposed = 0;
  let nextFrameId = 1;
  const scheduled = new Map();
  const canceledIds = [];
  const raf = cb => {
    const id = nextFrameId++;
    scheduled.set(id, cb);
    return id;
  };
  const caf = id => {
    canceledIds.push(id);
    scheduled.delete(id);
  };
  const stepFrame = () => {
    const entries = [...scheduled.entries()];
    scheduled.clear();
    for (const [, cb] of entries) cb(16);
  };

  const makeVec = () => ({ x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; } });
  class MockObject3D {
    constructor() {
      this.name = '';
      this.position = makeVec();
      this.rotation = makeVec();
      this.scale = makeVec();
    }
    add() {}
    lookAt() {}
    traverse() {}
  }
  class MockColor {
    constructor(r = 0, g = 0, b = 0) { this.r = r; this.g = g; this.b = b; }
    setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; return this; }
    setHex() { return this; }
    clone() { return new MockColor(this.r, this.g, this.b); }
  }
  class MockLight extends MockObject3D {
    constructor() {
      super();
      this.intensity = 1;
      this.color = new MockColor();
      this.shadow = {
        mapSize: { width: 0, height: 0 },
        camera: { near: 0, far: 0, left: 0, right: 0, top: 0, bottom: 0 },
        bias: 0,
      };
    }
  }
  class MockRenderer {
    constructor() {
      this.domElement = { remove() {} };
      this.physicallyCorrectLights = false;
      this.toneMapping = 0;
      this.toneMappingExposure = 1;
      this.outputEncoding = 0;
      this.shadowMap = { enabled: false, type: 0 };
      this.capabilities = { getMaxAnisotropy: () => 4 };
    }
    setPixelRatio() {}
    setSize() {}
    render() { renders += 1; }
    dispose() { disposed += 1; }
  }
  class MockLoader {
    load(_url, onLoad) {
      onLoad({ scene: new MockObject3D() });
    }
    parse(_buf, _path, onLoad) {
      onLoad({ scene: new MockObject3D() });
    }
  }
  const mockThree = {
    ACESFilmicToneMapping: 1,
    PCFSoftShadowMap: 2,
    sRGBEncoding: 3,
    DoubleSide: 4,
    Color: MockColor,
    Vector2: class { constructor(x = 0, y = 0) { this.x = x; this.y = y; } set(x, y) { this.x = x; this.y = y; return this; } },
    Scene: MockObject3D,
    Group: MockObject3D,
    PerspectiveCamera: class extends MockObject3D { constructor() { super(); this.aspect = 1; } updateProjectionMatrix() {} },
    WebGLRenderer: MockRenderer,
    PMREMGenerator: class { compileCubemapShader() {} compileEquirectangularShader() {} fromScene() { return { texture: {} }; } dispose() {} },
    PlaneGeometry: class {},
    MeshBasicMaterial: class { constructor(p) { Object.assign(this, p); } },
    MeshPhysicalMaterial: class { constructor(p) { Object.assign(this, p); } },
    CanvasTexture: class {},
    Mesh: MockObject3D,
    DirectionalLight: MockLight,
    HemisphereLight: MockLight,
    PointLight: MockLight,
    Clock: class { getDelta() { return 0.016; } getElapsedTime() { return 0.016; } },
    GLTFLoader: MockLoader,
  };

  const mockWindow = {
    THREE: mockThree,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  const mockDocument = {
    documentElement: harness.root,
    querySelectorAll: selector => (selector === '[data-plugin-cube]' ? [stage] : []),
    createElement: () => ({ width: 0, height: 0, getContext: () => null }),
  };

  // Start paused: must not boot WebGL or schedule rAF until unpaused.
  setMotionPreference('paused', harness.env);
  await withMockGlobals(
    {
      window: mockWindow,
      document: mockDocument,
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
    },
    async () => {
      const cleanup = bootPluginCubes(harness.env);
      await Promise.resolve();
      assert.equal(renders, 0, 'paused load does not initialize WebGL cubes');
      assert.equal(scheduled.size, 0);
      assert.equal(stage.hidden, true);
      assert.equal(hostClasses.contains('has-3d-cube'), false);

      // Resume: initializes 3D cube, shows stage, renders, and runs rAF.
      setMotionPreference('running', harness.env);
      await Promise.resolve();
      assert.equal(stage.hidden, false);
      assert.equal(hostClasses.contains('has-3d-cube'), true);
      assert.equal(scheduled.size, 1);
      const rendersBeforeStep = renders;
      stepFrame();
      assert.equal(renders, rendersBeforeStep + 1);
      assert.equal(scheduled.size, 1);

      // Pause: cancels rAF immediately, hides 3D stage, restores 2D fallback.
      setMotionPreference('paused', harness.env);
      assert.equal(canceledIds.length, 1);
      assert.equal(scheduled.size, 0);
      assert.equal(stage.hidden, true);
      assert.equal(hostClasses.contains('has-3d-cube'), false);

      // Resume again: restores 3D stage, renders immediately, and restarts rAF cleanly.
      const rendersWhilePaused = renders;
      setMotionPreference('running', harness.env);
      assert.equal(stage.hidden, false);
      assert.equal(hostClasses.contains('has-3d-cube'), true);
      assert.equal(renders, rendersWhilePaused + 1);
      assert.equal(scheduled.size, 1);

      cleanup();
      assert.equal(disposed, 1);
    },
  );
});

test('new and updated motion modules obey the zero-any TypeScript contract', () => {
  for (const [name, source] of [
    ['src/fx/motion-preference.ts', helperSource],
    ['src/components/MotionSwitch.astro', switchSource],
    ['src/fx/surface-fx.ts', surfaceSource],
    ['src/fx/plugin-cubes-3d.ts', cubesSource],
  ]) {
    assert.doesNotMatch(source, /\bany\b/u, `${name} obeys the zero-any TypeScript contract`);
  }
});
