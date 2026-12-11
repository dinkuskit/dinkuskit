import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const siteCss = readFileSync(new URL('../src/styles/site.css', import.meta.url), 'utf8');
const docsCss = readFileSync(new URL('../src/docs/docs.css', import.meta.url), 'utf8');
const yourStoresSource = readFileSync(new URL('../src/components/account/YourStores.astro', import.meta.url), 'utf8');
const guideSource = readFileSync(new URL('../packages/dinkusguide-ui/src/Guide.astro', import.meta.url), 'utf8');

function parsePaletteTokens(css) {
  const rootBlock = css.match(/:root \{\n  --paper[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(rootBlock.length > 0, 'site.css defines the :root palette block');
  const light = {};
  const dark = {};
  for (const [, name, lightHex, darkHex] of rootBlock.matchAll(/--([a-z-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\);/gi)) {
    light[name] = lightHex.toLowerCase();
    dark[name] = darkHex.toLowerCase();
  }
  for (const [, name, hex] of rootBlock.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/gi)) {
    light[name] = hex.toLowerCase();
    dark[name] = hex.toLowerCase();
  }
  return { light, dark };
}

function relativeLuminance(hex) {
  const value = hex.slice(1);
  const channels = [0, 2, 4].map(offset => {
    const srgb = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function assertContrast(mode, palette, fgName, bgName, minRatio, purpose) {
  const fg = palette[fgName];
  const bg = palette[bgName];
  assert.ok(fg, `${mode}: missing token --${fgName}`);
  assert.ok(bg, `${mode}: missing token --${bgName}`);
  const ratio = contrastRatio(fg, bg);
  assert.ok(
    ratio >= minRatio,
    `${mode} ${purpose}: --${fgName} (${fg}) on --${bgName} (${bg}) is ${ratio.toFixed(2)}:1, expected >= ${minRatio}:1`,
  );
}

test('light and dark text tokens meet WCAG 2.2 AA (>= 4.5:1)', () => {
  const palettes = parsePaletteTokens(siteCss);
  for (const [mode, palette] of Object.entries(palettes)) {
    for (const surface of ['paper', 'surface', 'surface-soft']) {
      assertContrast(mode, palette, 'ink', surface, 4.5, 'body text');
      assertContrast(mode, palette, 'muted', surface, 4.5, 'muted text');
      assertContrast(mode, palette, 'accent', surface, 4.5, 'link/eyebrow text');
      assertContrast(mode, palette, 'error', surface, 4.5, 'error text');
    }
    assertContrast(mode, palette, 'ink', 'accent-wash', 4.5, 'accent wash text');
    assertContrast(mode, palette, 'accent', 'accent-wash', 4.5, 'accent wash label');
    assertContrast(mode, palette, 'button-ink', 'button', 4.5, 'primary button text');
    assertContrast(mode, palette, 'button-ink', 'button-hover', 4.5, 'primary button hover text');
    assertContrast(mode, palette, 'paper', 'accent', 4.5, 'accent button text');
    assertContrast(mode, palette, 'graphite-ink', 'graphite', 4.5, 'graphite card text');
    assertContrast(mode, palette, 'graphite-muted', 'graphite', 4.5, 'graphite card muted text');
    assertContrast(mode, palette, 'highlight', 'graphite', 4.5, 'graphite card link text');
  }
});

test('light and dark focus rings and control borders meet WCAG 2.2 AA (>= 3.0:1)', () => {
  const palettes = parsePaletteTokens(siteCss);
  for (const [mode, palette] of Object.entries(palettes)) {
    for (const surface of ['paper', 'surface', 'surface-soft', 'accent-wash']) {
      assertContrast(mode, palette, 'focus', surface, 3.0, 'focus ring');
      assertContrast(mode, palette, 'accent-line', surface, 3.0, 'accent border');
    }
    for (const surface of ['paper', 'surface', 'surface-soft']) {
      assertContrast(mode, palette, 'control-border', surface, 3.0, 'control border');
    }
    assertContrast(mode, palette, 'graphite-focus', 'graphite', 3.0, 'graphite card focus ring');
    assertContrast(mode, palette, 'muted', 'surface', 3.0, 'checklist checkbox border');
  }
});

test('interactive controls and /start custom checkboxes declare visible focus rings and contrast borders', () => {
  assert.match(siteCss, /a:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  assert.match(siteCss, /:is\(button, input, select, textarea, summary\):focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  assert.match(siteCss, /\.start-step input\s*\{[^}]*appearance:\s*none/);
  assert.match(siteCss, /\.start-step input:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  assert.match(siteCss, /\.content-split \.text-section a:focus-visible[^}]*outline-color:\s*var\(--graphite-focus\)/);

  for (const selector of [
    /\.theme-switch\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    /\.account-form input,\s*\.account-form select\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    /\.directory-search select\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    /\.start-path-trigger\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    /\.start-playground-link\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    /\.intro-action-secondary\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
  ]) {
    assert.match(siteCss, selector, `site.css control border uses --control-border (${selector})`);
  }

  assert.match(docsCss, /\.docs-search input\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(docsCss, /\.docs-menu-button,\s*\.docs-drawer button\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(yourStoresSource, /\.button-secondary\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(yourStoresSource, /\.payment-choice\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(yourStoresSource, /\.checkout-field input\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(guideSource, /\.dinkusguide-form textarea\s*\{[^}]*border:\s*1px solid var\(--control-border\)/);
  assert.match(guideSource, /\.dinkusguide-form button:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
});
