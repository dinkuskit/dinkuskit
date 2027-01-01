import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { docsSite } from '../src/docs/site.ts';
import { NotLiveYet, behindReleases, exportVersionScope, fillRelease, releaseBase, releaseDateText, releaseUpdate, scopeVersion, tagVersion } from '../src/docs/releases.ts';
import { NEW_ARTICLE, parseUpdate, renderUpdate, updateHash } from '../src/docs/updates.ts';

// Plugin reference articles published at a stable release (GrillTrack decision
// website-docs-from-plugin-releases-086).
const date = new Date('2026-10-25T16:02:59Z');

const pluginArticle = (fields = {}) => {
  const values = {
    article: 'reference/commerce',
    title: 'Commerce',
    summary: 'Understand catalog identity, prices and orders.',
    audience: 'Store owners and developers',
    product: 'DinkusKit Commerce',
    version_scope: 'Commerce {{version}}',
    ...fields,
  };
  const body = values.body ?? 'This reference describes Commerce `{{version}}`, released on {{release_date}} (tag `v{{version}}`).\n\n- [Changelog](https://github.com/dinkuskit/commerce/blob/v{{version}}/CHANGELOG.md)';
  delete values.body;
  return `---\n${Object.entries(values).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n${body}\n`;
};

const published = (version_scope = 'Commerce 0.5.0') => parseUpdate(renderUpdate({
  article: 'reference/commerce',
  base: `sha256:${'b'.repeat(64)}`,
  title: 'Commerce',
  summary: 'Understand catalog identity, prices and orders.',
  audience: 'Store owners and developers',
  product: 'DinkusKit Commerce',
  version_scope,
  body: 'The text the site has now.',
}), 'reference/commerce.md');

// By default the published file is live, as after a publish that went through.
const release = (fields = {}) => {
  const previous = Object.hasOwn(fields, 'previous') ? fields.previous : published();
  const liveHash = previous ? updateHash(docsSite, previous) : null;
  return releaseUpdate({ site: docsSite, plugin: 'commerce', article: 'reference/commerce', source: pluginArticle(), tag: 'v0.6.0', date, liveHash, ...fields, previous });
};

test('only stable vX.Y.Z tags are releases', () => {
  assert.deepEqual(tagVersion('v0.6.0'), [0, 6, 0]);
  for (const tag of ['v0.6.0-beta.1', '0.6.0', 'v0.6', 'latest']) assert.equal(tagVersion(tag), null, tag);
});

test('a version scope is read for its own product', () => {
  assert.deepEqual(scopeVersion('Commerce 0.6.0', 'Commerce'), [0, 6, 0]);
  assert.deepEqual(scopeVersion('EmDash 1.2.0; Commerce 0.10.2; Payments 0.4.0', 'Commerce'), [0, 10, 2]);
  assert.deepEqual(scopeVersion('EmDash 1.2.0; Commerce 0.10.2; Payments 0.4.0', 'Payments'), [0, 4, 0]);
  for (const scope of ['Commerce 0.6.0-beta.1', 'Payments 0.4.0', 'Unreleased', 'Commerce 0.6']) assert.equal(scopeVersion(scope, 'Commerce'), null, scope);
});

test('placeholders are filled and unknown ones refused', () => {
  assert.equal(releaseDateText(date), '25 October 2026');
  assert.equal(fillRelease('v{{version}} on {{release_date}}', [0, 6, 0], date), 'v0.6.0 on 25 October 2026');
  assert.throws(() => fillRelease('{{commit}}', [0, 6, 0], date), /unknown placeholder \{\{commit\}\}/);
});

test('a release builds the update on top of what the site last published', () => {
  const previous = published();
  const update = release({ previous });
  assert.equal(update.base, updateHash(docsSite, previous), 'base is the live article, which is the published file');
  assert.equal(update.version_scope, 'Commerce 0.6.0');
  assert.match(update.body, /describes Commerce `0\.6\.0`, released on 25 October 2026 \(tag `v0\.6\.0`\)/);
  assert.match(update.body, /blob\/v0\.6\.0\/CHANGELOG\.md/);
  assert.deepEqual(parseUpdate(renderUpdate(update), 'reference/commerce.md'), update);
  assert.equal(release({ previous: undefined, source: pluginArticle({ section: 'Reference', order: '40' }) }).base, NEW_ARTICLE, 'with no published file the article is new');
});

test('the base follows what is live', () => {
  const previous = published();
  const shown = updateHash(docsSite, previous);
  assert.equal(releaseBase(docsSite, 'reference/commerce', previous, shown), shown, 'the previous update is live: build on it');
  assert.equal(releaseBase(docsSite, 'reference/commerce', previous, previous.base), null, 'the previous update is not live yet: no base, a release must not replace it');
  const edited = `sha256:${'c'.repeat(64)}`;
  assert.equal(releaseBase(docsSite, 'reference/commerce', previous, edited), shown, 'edited in the admin: build on the previous update, so Docs publish stops instead of overwriting the edit');
  assert.equal(releaseBase(docsSite, 'reference/commerce', previous, null), shown, 'unpublished in the admin: Docs publish stops too');
  assert.equal(releaseBase(docsSite, 'reference/commerce', undefined, null), NEW_ARTICLE);
  assert.throws(() => releaseBase(docsSite, 'reference/commerce', undefined, edited), /is live but has no docs\/updates\/reference\/commerce\.md; run npm run docs:pull/);
});

test('a release waits for the previous one to go live', () => {
  const live = published();
  const first = release({ previous: live });
  // Its publish is waiting or failed, so the site still shows the article from before it.
  const waiting = { previous: first, liveHash: updateHash(docsSite, live) };
  assert.throws(() => release({ ...waiting, tag: 'v0.7.0' }), error => error instanceof NotLiveYet && /reference\/commerce\.md \(Commerce 0\.6\.0\) is not live yet, and v0\.7\.0 must not replace text the site never showed/.test(error.message));
  assert.throws(() => release({ ...waiting, tag: 'v0.5.0' }), /newer than v0\.5\.0/, 'a bad release is refused at once, not waited for');
  // Once it is live, the next release builds on it.
  const second = release({ previous: first, liveHash: updateHash(docsSite, first), tag: 'v0.7.0' });
  assert.equal(second.base, updateHash(docsSite, first));
  assert.equal(second.version_scope, 'Commerce 0.7.0');
});

test('the same release again changes nothing', () => {
  const first = release({ previous: published() });
  assert.equal(release({ previous: first }), first, 'published');
  assert.equal(release({ previous: first, liveHash: first.base }), first, 'still waiting to publish');
});

test('a release is refused when its article is wrong for it', () => {
  assert.throws(() => release({ tag: 'v0.6.0-beta.1' }), /not a stable vX\.Y\.Z tag/);
  assert.throws(() => release({ article: 'reference/ship' }), /commerce does not publish reference\/ship/);
  assert.throws(() => release({ plugin: 'ship' }), /ship does not publish reference\/commerce/);
  assert.throws(() => release({ source: pluginArticle({ version_scope: 'Commerce 0.5.0' }) }), /must name Commerce 0\.6\.0; write "Commerce \{\{version\}\}"/);
  assert.throws(() => release({ source: pluginArticle({ base: 'new' }) }), /leave base out/);
  assert.throws(() => release({ source: pluginArticle({ article: 'reference/ship' }) }), /file must be named reference\/ship\.md/);
  assert.throws(() => release({ previous: published('Commerce 0.7.0') }), /already describes Commerce 0\.7\.0, which is newer than v0\.6\.0/);
});

test('live articles behind their plugin release are listed', () => {
  const live = { 'reference/commerce': 'Commerce 0.5.0', 'reference/payments': 'Payments 0.4.0', 'reference/ship': null };
  assert.deepEqual(behindReleases(live, { commerce: 'v0.6.0', payments: 'v0.4.0', ship: 'v0.3.0' }), [
    { plugin: 'commerce', article: 'reference/commerce', stated: '0.5.0', latest: '0.6.0', tag: 'v0.6.0' },
    { plugin: 'ship', article: 'reference/ship', stated: null, latest: '0.3.0', tag: 'v0.3.0' },
  ], 'an unpublished article is behind');
  assert.deepEqual(behindReleases(live, { commerce: 'v0.5.0', payments: 'v0.3.9' }), [], 'an article ahead of or at the release is not behind; a plugin without a release is skipped');
  assert.deepEqual(behindReleases({ 'reference/payments': 'Payments 0.4.0' }, { commerce: 'v0.6.0', payments: 'v0.4.0' }), [], 'an article that could not be read is neither behind nor caught up');
});

test('the version scope is read from a live Markdown export', () => {
  const markdown = '# Commerce\n\nSummary.\n\nAudience: Store owners\nProduct: DinkusKit Commerce\nVersion scope: Commerce 0.6.0\nLast updated: 2026-10-25\nCanonical URL: https://dinkuskit.com/docs/reference/commerce\n\nBody.\n';
  assert.equal(exportVersionScope(markdown), 'Commerce 0.6.0');
  assert.equal(exportVersionScope('# No scope\n'), null);
});

test('docs-publish checks plugin versions only after publishing finishes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/docs-publish.yml', import.meta.url), 'utf8');
  const versionsJob = workflow.slice(workflow.indexOf('\n  versions:\n'));
  assert.match(versionsJob, /\n    needs: publish\n/, 'versions must wait for publish so release publishes cannot race it');
  assert.match(versionsJob, /\n    if: \$\{\{ !cancelled\(\) && github\.event_name != 'push' \}\}\n/, 'versions still runs after a failed publish on dispatch/schedule and stays off on push');
});

test('docs-plugin-release opens or updates a PR instead of pushing to main', () => {
  const workflow = readFileSync(new URL('../.github/workflows/docs-plugin-release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^permissions: \{\}/m, 'top-level permissions stay locked down');
  assert.match(workflow, /\n    permissions:\n      contents: write\b/, 'job requests contents: write');
  assert.match(workflow, /\n      pull-requests: write\b/, 'job requests pull-requests: write');
  assert.match(workflow, /\n      actions: write\b/, 'job requests actions: write to dispatch required checks');
  assert.doesNotMatch(workflow, /\bissues:\s*write\b/, 'job does not request unnecessary issues: write permission');
  assert.doesNotMatch(workflow, /HEAD:main/, 'never direct-pushes to main');
  assert.match(workflow, /branch="docs\/release-sync-\$\{PLUGIN\}"/, 'commits to a deterministic release-sync branch');
  assert.match(workflow, /git diff --quiet "origin\/\$\{branch\}" HEAD;/, 'checks full-tree diff before skipping branch push');
  assert.doesNotMatch(workflow, /\bgh pr list\b/, 'must not use unscoped gh pr list --head across forks');
  assert.match(workflow, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/pulls\?state=open&base=main&head=\$\{GITHUB_REPOSITORY_OWNER\}:\$\{branch\}"/, 'queries open PRs scoped to the repository owner');
  assert.match(workflow, /gh pr create\b[\s\S]*--base main/, 'opens a pull request targeting main');
  assert.match(workflow, /gh pr edit\b/, 'updates an existing open pull request');
  assert.match(workflow, /gh workflow run ci\.yml --repo "\$GITHUB_REPOSITORY" --ref "\$branch"/, 'dispatches ci.yml against the PR branch');
  assert.match(workflow, /gh workflow run verify\.yml --repo "\$GITHUB_REPOSITORY" --ref "\$branch"/, 'dispatches verify.yml against the PR branch');
  assert.match(workflow, /if: \$\{\{ !cancelled\(\) && steps\.import\.outputs\.opened_pr != 'true' \}\}/, 'retries Docs publish on main when no new PR was opened or import stopped on an unpublished predecessor');
  assert.match(workflow, /gh workflow run docs-publish\.yml --repo "\$GITHUB_REPOSITORY" --ref main/, 'dispatches Docs publish against main for recovery retries');
  assert.match(workflow, /actions\/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0/, 'keeps pinned checkout action');
  assert.match(workflow, /actions\/setup-node@v4/, 'keeps setup-node action');
  const runBlock = workflow.slice(workflow.indexOf('\n        run: |'), workflow.indexOf('\n      - name: Retry Docs publish on main'));
  assert.doesNotMatch(runBlock, /\$\{\{/, 'must not interpolate expressions directly inside run script');

  const ciWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const verifyWorkflow = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.match(ciWorkflow, /\n  workflow_dispatch:\s*$/m, 'ci.yml accepts workflow_dispatch for GITHUB_TOKEN-opened PRs');
  assert.match(verifyWorkflow, /\n  workflow_dispatch:\s*$/m, 'verify.yml accepts workflow_dispatch for GITHUB_TOKEN-opened PRs');
});
