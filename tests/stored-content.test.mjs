import test from 'node:test';
import assert from 'node:assert/strict';
import { readStoredPage, safeSiteOrHttpUrl, startAccountView } from '../src/lib/stored-content.ts';

test('safeSiteOrHttpUrl accepts relative site paths and http(s) URLs while rejecting unsafe inputs', () => {
  assert.equal(safeSiteOrHttpUrl('/start'), '/start');
  assert.equal(safeSiteOrHttpUrl('https://playground.dinkuskit.com/'), 'https://playground.dinkuskit.com/');
  assert.equal(safeSiteOrHttpUrl('//evil.example/path'), '');
  assert.equal(safeSiteOrHttpUrl('/\t/evil.example'), '');
  assert.equal(safeSiteOrHttpUrl('/\\evil.example'), '');
  assert.equal(safeSiteOrHttpUrl('javascript:alert(1)'), '');
});

test('readStoredPage returns 503 for missing entries and skips retired sandbox_simulator blocks', () => {
  assert.equal(readStoredPage(null).status, 503);
  const loaded = readStoredPage({
    data: {
      title: 'Start',
      layout: [
        { _type: 'text_section', _key: 'a' },
        { _type: 'sandbox_simulator', _key: 'legacy-sandbox' },
        { _type: 'start_account', _key: 'acct' },
        { _type: 'start_step', _key: 's1' },
        { _type: 'start_step', _key: 's2' },
      ],
    },
  });
  assert.equal(loaded.available, true);
  assert.deepEqual(
    loaded.segments.map(segment => segment.kind),
    ['blocks', 'account', 'steps'],
  );
});

test('startAccountView returns only account actions and ignores legacy sandbox_label fields', () => {
  const block = {
    signed_out_text: 'Connect your store.',
    create_label: 'Create account',
    sign_in_label: 'Sign in',
    signed_in_text: 'Signed in as',
    stores_label: 'Your stores',
    account_label: 'Your account',
    sandbox_label: 'Simulate a Dinkus Run',
  };
  const out = startAccountView(block, null);
  assert.deepEqual(out.links.map(link => link.href), ['/account/signup', '/account/sign-in']);
  const signedIn = startAccountView(block, 'owner@example.test');
  assert.deepEqual(signedIn.links.map(link => link.href), ['/account/sites', '/account']);
});
