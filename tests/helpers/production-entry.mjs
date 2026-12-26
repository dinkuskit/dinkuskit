import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { exportJWK, generateKeyPair } from 'jose';
import { Log, LogLevel, Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions } from 'wrangler';
import { accountForm, request, testSecret } from './merchant-harness.mjs';

/**
 * Runs the built site exactly as it deploys: `dist/server/entry.mjs`, with no test entry in
 * front of it and no injected transports. Requests arrive over a local HTTP socket, the store
 * check is the Worker's own `fetch`, and sign-in links come from its `EMAIL` binding. Only the
 * far ends are synthetic: the stores and Payments answer from `outboundService`, and Miniflare
 * writes the email to a local file.
 */
export const PLUGINS = {
  commerce: { client: 'dinkus-commerce-emdash', id: 'r_gshdrqaldna3r7sn', page: 'settings' },
  payments: { client: 'dinkus-payments-emdash', id: 'r_3brsc2on3bu673rn', page: 'status' },
  ship: { client: 'dinkus-ship-emdash', id: 'r_ehdlg5cxkb3ffqvr', page: 'shipping' },
};
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function signingKey() {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  return JSON.stringify({ ...await exportJWK(privateKey), kid: 'test-es256', alg: 'ES256' });
}

/** `from` restarts an earlier runtime over the same D1, secrets and address. `serverDir` picks another build. */
export async function startProductionEntry({ persistTo, from, shipSandboxRegistration, serverDir = 'dist/server' }) {
  const port = from ? Number(new URL(from.origin).port) : await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = from?.secret ?? testSecret(), jwt = from?.jwt ?? await signingKey();
  const root = resolve(serverDir);
  const files = readdirSync(root, { recursive: true }).filter(file => file.endsWith('.mjs') && (file.startsWith('chunks') || file.startsWith('virtual_')));
  const { workerOptions } = unstable_getMiniflareWorkerOptions(join(root, 'wrangler.json'));

  const mail = [], receipts = new Map(), storeChecks = [], during = new Map(), payments = new Map();
  // Miniflare's EMAIL binding logs the file each message part was written to.
  class MailLog extends Log {
    log() {}
    logWithLevel(_level, message) {
      const path = /send_email binding called/.test(message) && message.match(/^Text: (.+)$/m)?.[1];
      if (path) mail.push({ to: message.match(/^To: (.+)$/m)?.[1] ?? '', text: readFileSync(path.trim(), 'utf8') });
    }
  }
  /** The internet, as the Worker sees it: each store's own store-proof route, and Payments' status. */
  async function outboundService(incoming) {
    const url = new URL(incoming.url);
    if (url.origin === 'https://payments.dinkuskit.com' && url.pathname === '/v1/status') {
      const status = payments.get(incoming.headers.get('x-dinkus-site'));
      return status ? Response.json(status) : new Response(null, { status: 404 });
    }
    const id = url.searchParams.get('connection_id'), receipt = receipts.get(id);
    if (!receipt || url.origin !== receipt.site_origin || url.pathname !== `/_emdash/api/plugins/${PLUGINS[receipt.service].id}/store-proof`) return new Response(null, { status: 404 });
    storeChecks.push(url.origin + url.pathname);
    // Whatever else happens while DinkusKit.com waits on this store's answer.
    const meanwhile = during.get(id); during.delete(id); await meanwhile?.();
    return Response.json(receipt);
  }

  const options = convertV4MiniflareOptions({
    host: '127.0.0.1', port, log: new MailLog(LogLevel.INFO),
    workers: [{
      ...workerOptions, name: 'dinkuskit-website', rootPath: undefined, modulesRules: undefined, modulesRoot: root,
      modules: ['entry.mjs', ...files].map(file => ({ type: 'ESModule', path: join(root, file) })),
      bindings: {
        ...workerOptions.bindings, MERCHANT_AUTH_SECRET: secret, MERCHANT_BASE_URL: origin, MERCHANT_JWT_PRIVATE_JWK: jwt,
        ...(shipSandboxRegistration ? { SHIP_SANDBOX_REGISTRATION: JSON.stringify(shipSandboxRegistration) } : {}),
      },
      outboundService,
    }],
  });
  options.resourcePersistencePath = join(persistTo, 'v3'); // where `wrangler d1 --persist-to` keeps it
  const mf = new Miniflare(options);
  await mf.ready;

  const runtime = { origin, secret, jwt, storeChecks, during, payments, stop: () => mf.dispose() };
  runtime.rows = async (sql, ...args) => (await (await mf.getD1Database('MERCHANT_DB')).prepare(sql).bind(...args).all()).results;
  const post = (path, body, headers) => request(runtime, new Map(), path, { method: 'POST', body: JSON.stringify(body), headers });
  const read = async response => ({ status: response.status, body: await response.json() });
  runtime.form = async (jar, path, fields) => request(runtime, jar, path, { method: 'POST', headers: FORM, body: await accountForm(runtime, jar, new URLSearchParams(fields)) });

  /** Send a page's form: the answer, and the words and link of the email the Worker sent. */
  runtime.emailLink = async (jar, email, page = 'signup') => {
    const sent = await request(runtime, jar, `/account/${page}`, { method: 'POST', headers: FORM, body: new URLSearchParams({ email, agreement: 'on' }).toString() });
    assert.equal(sent.headers.get('location'), '/account/check-email');
    let message;
    for (const until = Date.now() + 10_000; !message && Date.now() < until; await new Promise(done => setTimeout(done, 25))) {
      message = mail.find(item => item.to.includes(email));
    }
    assert.ok(message, 'the Worker sent a sign-in email'); mail.splice(mail.indexOf(message), 1);
    const link = new URL(message.text.match(/https?:\/\/\S+/)[0]); assert.equal(link.origin, origin);
    return { sent, text: message.text, path: link.pathname + link.search };
  };
  /** Sign up or sign in through the page's form and the link in the email the Worker sent. */
  runtime.signIn = async (email, page = 'signup') => {
    const jar = new Map(), { path } = await runtime.emailLink(jar, email, page);
    assert.equal((await request(runtime, jar, path)).headers.get('location'), `${origin}/account`);
    return jar;
  };

  /** A plugin in the store pressing Connect: the start call, and the store's proof route now vouching for it. */
  runtime.start = async (service, site) => {
    const { client, id, page } = PLUGINS[service];
    const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url');
    const callback = `${site}/_emdash/admin/plugins/${id}/${page}`;
    const { status, body } = await read(await post('/api/store-connections', { protocol_version: 2, client_id: client, service, site_origin: site, callback_uri: callback, code_challenge: challenge, code_challenge_method: 'S256' }));
    if (status !== 200) return { status, body };
    receipts.set(body.connection_id, { version: 2, connection_id: body.connection_id, challenge: body.challenge, client_id: client, service, site_id: body.site_id, site_origin: site, callback_uri: callback, code_challenge: challenge, expires_at: body.expires_at });
    const path = `/account/connect?connection_id=${body.connection_id}`;
    const exchange = step => async () => read(await post(`/api/store-connections/${step}`, { client_id: client, connection_id: body.connection_id, code_verifier: verifier }));
    return {
      status, id: body.connection_id, siteId: body.site_id, callback,
      open: jar => request(runtime, jar, path),
      /** The owner's Approve button: where the page sends them next. */
      approve: async jar => (await runtime.form(jar, path, { action: 'approve' })).headers.get('location'),
      pickUp: exchange('token'), finish: exchange('finish'),
    };
  };
  runtime.disconnect = (jar, siteId, plugin) => runtime.form(jar, '/account/sites', { action: 'disconnect_plugin', site_id: siteId, plugin });
  /** POST /api/store-passes with a store key. */
  runtime.trade = async (key, siteId, scope, audience, extra = {}) =>
    read(await post('/api/store-passes', { site_id: siteId, scope, audience, ...extra }, { authorization: `Bearer ${key}` }));
  /** POST /api/store-keys/cancel, as a plugin's uninstall sends it. */
  runtime.cancel = async (key, siteId) => read(await post('/api/store-keys/cancel', { site_id: siteId }, { authorization: `Bearer ${key}` }));
  return runtime;
}
