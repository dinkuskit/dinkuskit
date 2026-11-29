import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const docPath = new URL('../docs/self-hosting.md', import.meta.url);
const doc = readFileSync(docPath, 'utf8');
const lower = doc.toLowerCase();

function indexOf(pattern, label) {
  const normalized = typeof pattern === 'string' ? pattern.toLowerCase() : pattern.source.toLowerCase();
  const hay = lower;
  let needle = pattern;
  if (typeof pattern === 'string') {
    return hay.indexOf(pattern.toLowerCase());
  }
  // For regex, try matching
  const match = pattern.exec(doc);
  return match ? match.index : -1;
}

test('self-hosting guide tells the operator to save the owner token before uploading', () => {
  // Must explicitly mention saving/storing before upload
  assert.match(doc, /save the owner token first/i, 'must say to save owner token first');
  assert.match(doc, /password manager/i, 'must mention password manager as storage');
  assert.match(doc, /cannot be read back/i, 'must warn that Wrangler secrets cannot be read back');
  assert.match(doc, /before you upload/i, 'must say retention is before upload');

  // The retention instruction must appear before the wrangler secret put for PASS_OWNER_TOKEN
  const saveIdx = doc.search(/save the owner token first/i);
  const putIdx = doc.indexOf('PASS_OWNER_TOKEN --config');
  const putWranglerIdx = doc.indexOf('wrangler secret put PASS_OWNER_TOKEN');
  assert.ok(saveIdx !== -1, 'save instruction missing');
  assert.ok(putWranglerIdx !== -1, 'wrangler secret put PASS_OWNER_TOKEN missing');
  assert.ok(saveIdx < putWranglerIdx, `token-retention must precede the put command (save at ${saveIdx}, put at ${putWranglerIdx})`);

  // Must also show the shell-variable pattern and comment, not a bare pipe that hides the value
  assert.ok(doc.includes('PASS_OWNER_TOKEN=$(openssl') || doc.includes('openssl rand -hex 32'), 'must show token generation');
  assert.match(doc, /\$PASS_OWNER_TOKEN/, 'must show variable holding the token');
  assert.ok(!doc.includes('printf \'%s\' "$(openssl rand -hex 32)" | npx wrangler secret put'), 'bare pipe with embedded generation must not hide the token');
});

test('self-hosting guide registers Commerce before directing users', () => {
  // Explicit registration heading/phrase
  assert.match(doc, /register commerce with the pass service before directing users/i, 'must have Register Commerce heading before directing users');
  // Must contain ordering phrase
  assert.match(doc, /only after step 5 has stored the commerce store key/i, 'must state that Commerce store key must exist before directing users');
  assert.match(doc, /before commerce is registered fails/i, 'must state failure mode when Commerce is unregistered');
  assert.match(doc, /keep the store in house until/i, 'must tell operator to keep store in house until registration completes');
  // Self-hosted callback must be explicit, exact and never wildcard
  assert.match(doc, /SELF_HOSTED_COMMERCE_CALLBACK/i, 'must name SELF_HOSTED_COMMERCE_CALLBACK');
  assert.match(doc, /never accepts a wildcard|no wildcard/i, 'must say exact callback, never wildcard');
  assert.match(doc, /invalid_callback/i, 'must mention invalid_callback for missing registration');

  // Ordering: registration section appears before the storefront Connect step that directs users
  const regIdx = doc.search(/register commerce with the pass service before directing users/i);
  const connectIdx = doc.indexOf('Open Commerce settings and press **Connect**');
  const checkoutSettingsIdx = doc.indexOf('Get checkout settings');
  assert.ok(regIdx !== -1, 'registration heading missing');
  assert.ok(connectIdx !== -1, 'store Connect step missing');
  assert.ok(regIdx < connectIdx, `registration (${regIdx}) must be before store Connect (${connectIdx})`);
  assert.ok(regIdx < checkoutSettingsIdx, 'registration must be before Get checkout settings');

  // Section order 1..5 is still present
  const secIndices = [
    doc.indexOf('## 1. Pass service'),
    doc.indexOf('## 2. Payments Worker'),
    doc.indexOf('## 3. Ship Worker'),
    doc.indexOf('## 4. Commerce (self-hosted)'),
    doc.indexOf('## 5. The store'),
  ];
  for (const idx of secIndices) assert.ok(idx !== -1, 'one of the five sections is missing');
  for (let i = 1; i < secIndices.length; i++) {
    assert.ok(secIndices[i] > secIndices[i - 1], `sections must be in order 1..5, got ${secIndices.join(',')}`);
  }
});

test('self-hosting guide stays public-only', () => {
  // Public doc must stay neutral and not reference internal tooling names.
  assert.doesNotMatch(doc, /sev-[0-9]/i, 'internal ticket id must not appear');
  assert.ok(!/\/users\//i.test(doc) || doc.toLowerCase().includes('https://passes'), 'absolute user paths must not appear');
});

test('self-hosting guide keeps secrets out of files', () => {
  assert.match(doc, /do not write them into `wrangler\.jsonc`/i, 'must warn not to put secrets in wrangler.jsonc');
  assert.match(doc, /wrangler secrets cannot be read back/i, 'must warn secrets cannot be recovered');
  // No trailing blank lines beyond single final newline
  assert.ok(doc.endsWith('\n'), 'file must end with newline');
  assert.ok(!doc.endsWith('\n\n'), 'file must not have trailing blank line (double newline at EOF)');
});
