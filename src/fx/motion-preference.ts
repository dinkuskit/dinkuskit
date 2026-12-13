export const MOTION_STORAGE_KEY = 'dinkuskit-motion';
export const MOTION_CHANGE_EVENT = 'dinkuskit-motion-change';
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export type MotionPreference = 'paused' | 'running';

export interface MotionMediaQuery {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: () => void): void;
  removeEventListener?(type: 'change', listener: () => void): void;
}

export interface MotionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MotionRoot {
  dataset: { motion?: string };
}

export interface MotionEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  dispatchEvent(event: Event): boolean;
}

export interface MotionEnv {
  root?: MotionRoot | null;
  storage?: MotionStorage | null;
  matchMedia?: ((query: string) => MotionMediaQuery) | null;
  events?: MotionEventTarget | null;
}

export interface MotionSwitchButton {
  hidden: boolean | string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'click', listener: () => void): void;
  removeEventListener?(type: 'click', listener: () => void): void;
}

export function isMotionPreference(value: string | null | undefined): value is MotionPreference {
  return value === 'paused' || value === 'running';
}

function resolveRoot(env?: MotionEnv): MotionRoot | null {
  if (env && 'root' in env) return env.root ?? null;
  return typeof document !== 'undefined' ? document.documentElement : null;
}

function resolveStorage(env?: MotionEnv): MotionStorage | null {
  if (env && 'storage' in env) return env.storage ?? null;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function resolveMatchMedia(env?: MotionEnv): ((query: string) => MotionMediaQuery) | null {
  if (env && 'matchMedia' in env) return env.matchMedia ?? null;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return query => window.matchMedia(query);
  }
  if (typeof matchMedia === 'function') {
    return query => matchMedia(query);
  }
  return null;
}

function resolveEvents(env?: MotionEnv): MotionEventTarget | null {
  if (env && 'events' in env) return env.events ?? null;
  return typeof window !== 'undefined' ? window : null;
}

export function readStoredMotionPreference(env?: MotionEnv): MotionPreference | null {
  try {
    const value = resolveStorage(env)?.getItem(MOTION_STORAGE_KEY);
    return isMotionPreference(value) ? value : null;
  } catch {
    return null;
  }
}

export function getExplicitMotionPreference(env?: MotionEnv): MotionPreference | null {
  const fromRoot = resolveRoot(env)?.dataset.motion;
  if (isMotionPreference(fromRoot)) return fromRoot;
  return readStoredMotionPreference(env);
}

export function isSystemReducedMotion(env?: MotionEnv): boolean {
  try {
    return Boolean(resolveMatchMedia(env)?.(REDUCED_MOTION_QUERY).matches);
  } catch {
    return false;
  }
}

export function isMotionPaused(env?: MotionEnv): boolean {
  const explicit = getExplicitMotionPreference(env);
  if (explicit !== null) return explicit === 'paused';
  return isSystemReducedMotion(env);
}

export function setMotionPreference(preference: MotionPreference, env?: MotionEnv): boolean {
  const root = resolveRoot(env);
  if (root) {
    root.dataset.motion = preference;
  }
  try {
    resolveStorage(env)?.setItem(MOTION_STORAGE_KEY, preference);
  } catch {
    // Private windows can refuse storage; the choice then lasts for this page.
  }
  resolveEvents(env)?.dispatchEvent(new Event(MOTION_CHANGE_EVENT));
  return preference === 'paused';
}

export function toggleMotionPreference(env?: MotionEnv): boolean {
  const next: MotionPreference = isMotionPaused(env) ? 'running' : 'paused';
  return setMotionPreference(next, env);
}

export function subscribeMotionPreference(
  listener: (paused: boolean) => void,
  env?: MotionEnv,
): () => void {
  const notify = () => listener(isMotionPaused(env));
  const events = resolveEvents(env);
  const onStorage = (event: Event) => {
    const key = 'key' in event ? (event as { key: unknown }).key : null;
    if (key !== null && key !== MOTION_STORAGE_KEY) return;
    const root = resolveRoot(env);
    if (root) {
      const stored = readStoredMotionPreference(env);
      if (stored) {
        root.dataset.motion = stored;
      } else {
        delete root.dataset.motion;
      }
    }
    notify();
  };

  events?.addEventListener(MOTION_CHANGE_EVENT, notify);
  events?.addEventListener('storage', onStorage);

  let media: MotionMediaQuery | null = null;
  try {
    media = resolveMatchMedia(env)?.(REDUCED_MOTION_QUERY) ?? null;
  } catch {
    media = null;
  }
  media?.addEventListener?.('change', notify);

  return () => {
    events?.removeEventListener(MOTION_CHANGE_EVENT, notify);
    events?.removeEventListener('storage', onStorage);
    media?.removeEventListener?.('change', notify);
  };
}

export function mountMotionSwitch(button: MotionSwitchButton, env?: MotionEnv): () => void {
  const show = (paused: boolean) => {
    button.setAttribute('aria-pressed', String(paused));
    button.setAttribute('title', paused ? 'Resume animations' : 'Pause animations');
  };
  const onClick = () => {
    toggleMotionPreference(env);
  };
  button.addEventListener('click', onClick);
  const unsubscribe = subscribeMotionPreference(show, env);
  show(isMotionPaused(env));
  button.hidden = false;

  return () => {
    button.removeEventListener?.('click', onClick);
    unsubscribe();
  };
}
