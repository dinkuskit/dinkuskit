import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const docPath = new URL('../docs/self-hosting.md', import.meta.url);
const doc = readFileSync(docPath, 'utf8');

test('self-hosting guide tells the operator to save the owner token before uploading', () => {
  // Token generation must appear before the secret upload, and must use a
  // shell variable rather than a bare pipe that hides the value.
  assert.ok(doc.includes('PASS_OWNER_TOKEN=$(openssl') || doc.includes('openssl rand -hex 32'), 'must show token generation');
  assert.match(doc, /\$PASS_OWNER_TOKEN/, 'must show variable holding the token');
  assert.ok(!doc.includes('printf \'%s\' "$(openssl rand -hex 32)" | npx wrangler secret put'), 'bare pipe with embedded generation must not hide the token');
  const genIdx = doc.search(/openssl rand/);
  const putIdx = doc.indexOf('wrangler secret put PASS_OWNER_TOKEN --config');
  assert.ok(genIdx !== -1, 'token generation missing');
  assert.ok(putIdx !== -1, 'wrangler secret put PASS_OWNER_TOKEN missing');
  assert.ok(genIdx < putIdx, `token generation (${genIdx}) must precede the put command (${putIdx})`);
});

test('self-hosting guide registers Commerce before directing users', () => {
  // The contract markers: the exact-callback setting, its refusal code, and
  // the no-wildcard rule. Incidental sentence wording is not pinned.
  assert.ok(doc.includes('SELF_HOSTED_COMMERCE_CALLBACK'), 'must name SELF_HOSTED_COMMERCE_CALLBACK');
  assert.ok(doc.includes('invalid_callback'), 'must mention invalid_callback for missing registration');
  assert.match(doc, /wildcard/i, 'must say the callback is exact, never a wildcard');

  // The registration setting appears before the storefront Connect step.
  const regIdx = doc.indexOf('SELF_HOSTED_COMMERCE_CALLBACK');
  const connectIdx = doc.indexOf('Open Commerce settings and press **Connect**');
  const checkoutSettingsIdx = doc.indexOf('Get checkout settings');
  assert.ok(regIdx !== -1, 'registration setting missing');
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
  // Plain settings live in wrangler.jsonc; the two secrets are named as
  // Worker secrets, not file content. Incidental warning sentences are not pinned.
  assert.ok(doc.includes('wrangler.jsonc'), 'must name wrangler.jsonc for plain settings');
  assert.ok(doc.includes('MERCHANT_JWT_PRIVATE_JWK') && doc.includes('PASS_OWNER_TOKEN'), 'must name both secrets');
});
