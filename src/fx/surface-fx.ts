// Surface effects from the emdash-surface-fx skill (SaariusSkills 1411ac4,
// vendored unchanged in ./vendor). One dithered wash sits behind the whole page
// and runs from emerald to ultraviolet; the topic cards carry an emerald dither
// and lean toward the mouse as it comes near. The wash pauses off screen
// through the viewport pool and holds a still frame when motion is paused or
// reduced; the cards only move for a mouse and never while paused.
import './vendor/viewport-pool.js';
import './vendor/dither.js';
import './vendor/surface-micro.js';
import {
  isMotionPaused,
  isSystemReducedMotion,
  subscribeMotionPreference,
  type MotionEnv,
} from './motion-preference.ts';

export interface DitherHandle {
  destroy(): void;
}

export interface ViewportPoolHooks {
  start?: () => void;
  stop?: () => void;
  renderStatic?: () => void;
}

export interface ViewportPool {
  register(el: Element, hooks: ViewportPoolHooks): () => void;
  rebalance(): void;
}

export interface MotionViewportPool extends ViewportPool {
  destroy(): void;
}

type SurfaceFxWindow = Window & {
  mountDitherShader(host: Element, options: Record<string, unknown>): DitherHandle | null;
  ditherPatternSvg(options: Record<string, unknown>): string;
  defaultViewportPool: ViewportPool;
};

export function createMotionViewportPool(basePool: ViewportPool, motionEnv?: MotionEnv): MotionViewportPool {
  const syncers = new Set<() => void>();
  const syncAll = () => {
    basePool.rebalance();
    for (const sync of syncers) sync();
  };
  const unsubscribe = subscribeMotionPreference(syncAll, motionEnv);

  return {
    register(el: Element, hooks: ViewportPoolHooks): () => void {
      let poolWantsRun = false;
      let running = false;
      let staticPainted = false;

      const sync = () => {
        if (isMotionPaused(motionEnv)) {
          if (running) {
            running = false;
            hooks.stop?.();
          }
          if (!staticPainted) {
            hooks.renderStatic?.();
            staticPainted = true;
          }
          return;
        }
        // When OS reduced motion is active and the visitor explicitly chooses
        // running, the vendored basePool still suppresses start(); honor the override.
        const shouldRun = poolWantsRun || isSystemReducedMotion(motionEnv);
        if (shouldRun && !running) {
          running = true;
          hooks.start?.();
        } else if (!shouldRun && running) {
          running = false;
          hooks.stop?.();
        }
      };

      syncers.add(sync);
      const unregisterBase = basePool.register(el, {
        start: () => {
          poolWantsRun = true;
          sync();
        },
        stop: () => {
          poolWantsRun = false;
          sync();
        },
        renderStatic: () => {
          hooks.renderStatic?.();
          staticPainted = true;
        },
      });
      sync();

      return () => {
        syncers.delete(sync);
        if (running) {
          running = false;
          hooks.stop?.();
        }
        unregisterBase();
      };
    },
    rebalance: syncAll,
    destroy() {
      unsubscribe();
      syncers.clear();
    },
  };
}

export function initSurfaceFx(motionEnv?: MotionEnv): () => void {
  const cleanups: Array<() => void> = [];
  const fx = window as unknown as SurfaceFxWindow;

  const wash = document.querySelector<HTMLElement>('[data-fx-wash]');
  if (wash) {
    const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const motionPool = createMotionViewportPool(fx.defaultViewportPool, motionEnv);
    let handle: DitherHandle | null = null;
    // The shader draws in one color; the wash's gradient layer recolors it.
    const mount = () => {
      handle?.destroy();
      wash.replaceChildren();
      handle = fx.mountDitherShader(wash, {
        bg: token('--paper'),
        ink: token('--mark'),
        accent: token('--mark'),
        pixelScale: 3,
        speed: 0.35,
        pool: motionPool,
      });
    };
    mount();
    const colorScheme = matchMedia('(prefers-color-scheme: dark)');
    colorScheme.addEventListener('change', mount);
    cleanups.push(() => {
      colorScheme.removeEventListener('change', mount);
      handle?.destroy();
      motionPool.destroy();
    });
  }

  // Every graphite card carries the dither; only the split pages' topic cards
  // lean, since a card as wide as the page would swing too far.
  const dithered = [...document.querySelectorAll<HTMLElement>('.content-page .text-section')];
  const cards = [...document.querySelectorAll<HTMLElement>('.content-split .text-section')];
  if (dithered.length) {
    // One Bayer tile (4 cells of 3px) masks the card glow into the wash's dither.
    const dots = fx.ditherPatternSvg({ density: 0.5, cellSize: 3, bayer: 4, fg: '#000' }).replace('width="100%" height="100%"', 'width="12" height="12"');
    document.documentElement.style.setProperty('--fx-dots', `url("data:image/svg+xml;utf8,${encodeURIComponent(dots)}")`);
    for (const card of dithered) card.classList.add('fx-card');
  }
  if (cards.length && matchMedia('(hover: hover) and (pointer: fine)').matches) {
    // Like the skill's mountHoverTilt, but a card starts to respond within NEAR
    // pixels of the mouse instead of only under it.
    const NEAR = 160;
    const MAX_DEG = 4;
    let x = -1e4;
    let y = -1e4;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (isMotionPaused(motionEnv)) return;
      for (const card of cards) {
        const r = card.getBoundingClientRect();
        const gap = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
        const near = Math.max(0, 1 - gap / NEAR);
        const px = (x - r.left) / r.width;
        const py = (y - r.top) / r.height;
        const cx = Math.min(1, Math.max(0, px));
        const cy = Math.min(1, Math.max(0, py));
        card.style.setProperty('--near', near.toFixed(3));
        card.style.setProperty('--rx', `${((0.5 - cy) * MAX_DEG * 2 * near).toFixed(2)}deg`);
        card.style.setProperty('--ry', `${((cx - 0.5) * MAX_DEG * 2 * near).toFixed(2)}deg`);
        card.style.setProperty('--glare-x', near > 0 ? `${(px * 100).toFixed(1)}%` : '50%');
        card.style.setProperty('--glare-y', near > 0 ? `${(py * 100).toFixed(1)}%` : '140%');
      }
    };
    const queue = () => {
      if (isMotionPaused(motionEnv)) return;
      frame ||= requestAnimationFrame(update);
    };
    // Paused or reduced motion: flat, resting cards (the static dither stays).
    const follow = () => {
      const paused = isMotionPaused(motionEnv);
      if (paused && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      for (const card of cards) {
        card.classList.toggle('fx-tilt', !paused);
        if (paused) {
          for (const name of ['--near', '--rx', '--ry', '--glare-x', '--glare-y']) {
            card.style.removeProperty(name);
          }
        }
      }
      if (!paused) queue();
    };
    follow();
    const unsubscribe = subscribeMotionPreference(follow, motionEnv);
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      x = event.clientX;
      y = event.clientY;
      queue();
    };
    const onPointerLeave = () => {
      x = -1e4;
      y = -1e4;
      queue();
    };
    addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onPointerLeave);
    addEventListener('scroll', queue, { passive: true });
    cleanups.push(() => {
      if (frame) cancelAnimationFrame(frame);
      unsubscribe();
      removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', onPointerLeave);
      removeEventListener('scroll', queue);
    });
  }

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initSurfaceFx();
}
