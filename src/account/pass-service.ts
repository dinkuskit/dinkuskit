import {
  consentStoreConnection, exchangeStoreConnectionToken, finishStoreSetup, lookupStoreConnection, startStoreConnection,
} from './connect.ts';
import { dollarsToMinor, saveCommerceSettings, serveCommerceSettings, type CommerceChoices } from './commerce-settings.ts';
import { DEFAULT_ORGANIZATION_NAME } from './organizations.ts';
import { canonicalAccountId } from './identity.ts';
import { passJwksPath, readPassServiceRuntime, type PassServiceEnv, type PassServiceRuntime } from './pass-config.ts';
import { fetchStoreProofReceipt, type ProofFetchFn } from './proof-fetch.ts';
import { applyPendingMerchantMigrations } from './migrate.ts';
import type { ResolvedMerchant } from './session.ts';
import { loadStoreConnection } from './store.ts';
import { cancelPluginKey, issueStorePass, serveStoreConnection } from './store-passes.ts';

/**
 * HTTP entry for the self-hosted pass service. It calls the same Connect, store-key,
 * pass and checkout-settings functions as dinkuskit.com. The website's sign-in, account
 * pages and API routes stay on their own entry.
 */
export type PassServiceDeps = {
  proofFetch?: ProofFetchFn;
  fetchStatus?: (input: { url: string; token: string; siteId: string }) => Promise<{ status: number; body: unknown }>;
};

const MAX_REQUEST_BYTES = 8192;
const PASS_OWNER_USER_ID = 'pass-owner';
const PASS_OWNER_ORG_ID = 'pass-owner-org';
const PASS_OWNER_PERSON_SUBJECT = 'pass-owner-person';
const PASS_OWNER_ORG_SUBJECT = 'pass-owner-business';

const migrated = new WeakSet<D1Database>();
const json = (status: number, body: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra },
});
const html = (status: number, body: string) => new Response(body, {
  status,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  },
});

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function sameSecret(presented: string, expected: string): Promise<boolean> {
  const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [left, right] = await Promise.all([digest(presented), digest(expected)]);
  let diff = left.length ^ right.length;
  for (let index = 0; index < left.length; index += 1) diff |= left[index]! ^ right[index]!;
  return diff === 0;
}

function bearer(request: Request): string | null {
  return request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1] ?? null;
}

async function readLimited(request: Request): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const claimed = Number(contentLength);
    if (Number.isFinite(claimed) && claimed > MAX_REQUEST_BYTES) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, response: json(413, { error: 'request_too_large' }) };
    }
  }
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_REQUEST_BYTES) {
        await reader.cancel('request_too_large').catch(() => undefined);
        return { ok: false, response: json(413, { error: 'request_too_large' }) };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

type PassOwner = { userId: string; email: string; subject: string; organizationId: string };

function merchantFrom(owner: PassOwner, issuer: string): ResolvedMerchant {
  return {
    userId: owner.userId, email: owner.email, subject: owner.subject,
    accountId: canonicalAccountId(issuer, owner.subject), organizationId: owner.organizationId,
  };
}

async function organizationCount(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function selectOwner(db: D1Database): Promise<PassOwner | null> {
  // Strictly scoped to the dedicated single pass-service organization; never fall over to another org.
  if (await organizationCount(db) !== 1) return null;
  const row = await db.prepare(`SELECT o.organization_id, o.owner_user_id, o.authority_subject, u.email
    FROM dinkuskit_organization o
    JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
    JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
    JOIN dinkuskit_user_selection s ON s.user_id = o.owner_user_id AND s.organization_id = o.organization_id
    JOIN "user" u ON u.id = o.owner_user_id
    WHERE o.organization_id = ? AND o.owner_user_id = ? AND o.authority_subject = ?
      AND o.status = 'active' AND o.admission_status <> 'pending_operator'
      AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0`)
    .bind(PASS_OWNER_ORG_ID, PASS_OWNER_USER_ID, PASS_OWNER_ORG_SUBJECT)
    .first<{ organization_id: string; owner_user_id: string; authority_subject: string; email: string }>();
  return row ? { userId: row.owner_user_id, email: row.email, subject: row.authority_subject, organizationId: row.organization_id } : null;
}

/** One dedicated business for this database. Created only when the database has no organizations yet. */
async function ensureOwner(db: D1Database, email: string): Promise<PassOwner | null> {
  const count = await organizationCount(db);
  if (count === 1) return selectOwner(db);
  if (count > 1) return null;
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, \'Owner\', ?, 1, ?, ?)').bind(PASS_OWNER_USER_ID, email, now, now),
      db.prepare('INSERT OR IGNORE INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').bind(PASS_OWNER_USER_ID, PASS_OWNER_PERSON_SUBJECT, now, now),
      db.prepare(`INSERT OR IGNORE INTO dinkuskit_organization
        (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
        VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).bind(PASS_OWNER_ORG_ID, DEFAULT_ORGANIZATION_NAME, PASS_OWNER_USER_ID, PASS_OWNER_ORG_SUBJECT, PASS_OWNER_USER_ID, now, now),
      db.prepare(`INSERT OR IGNORE INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).bind(PASS_OWNER_ORG_ID, PASS_OWNER_USER_ID, now, now),
      db.prepare('INSERT OR IGNORE INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').bind(PASS_OWNER_USER_ID, PASS_OWNER_ORG_ID, now),
    ]);
  } catch {
    return null;
  }
  return selectOwner(db);
}

async function requireOwner(request: Request, runtime: PassServiceRuntime): Promise<{ ok: true; owner: PassOwner } | { ok: false; response: Response }> {
  const token = bearer(request);
  if (!token || !await sameSecret(token, runtime.ownerToken)) return { ok: false, response: json(401, { error: 'invalid_owner_token' }) };
  const owner = await ensureOwner(runtime.db, runtime.ownerEmail);
  if (!owner) return { ok: false, response: json(403, { error: 'owner_unavailable' }) };
  return { ok: true, owner };
}

const SERVICE_LABEL: Record<string, string> = { commerce: 'Commerce', payments: 'Payments', ship: 'Ship' };

function connectFormPage(connectionId: string, siteOrigin: string, service: string): string {
  const label = SERVICE_LABEL[service] ?? 'plugin';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Approve connection</title></head>
<body>
<h1>Approve ${escapeText(label)}</h1>
<p>${escapeText(label)} on ${escapeText(siteOrigin)} is waiting to connect.</p>
<form method="post" action="/account/connect">
<input type="hidden" name="connection_id" value="${escapeText(connectionId)}">
<label>Owner token <input type="password" name="owner_token" autocomplete="current-password" required></label>
<button type="submit" name="action" value="approve">Approve</button>
<button type="submit" name="action" value="deny">Deny</button>
</form>
</body></html>`;
}

async function showConnect(runtime: PassServiceRuntime, url: URL): Promise<Response> {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'connection_id' || url.searchParams.getAll('connection_id').length !== 1) return html(400, 'Open the approve link from the store.');
  const connectionId = url.searchParams.get('connection_id') ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) return html(400, 'Open the approve link from the store.');
  const connection = await loadStoreConnection(runtime.db, connectionId);
  if (!connection || connection.status !== 'pending' || Date.now() > connection.expiresAt) return html(404, 'This connection is not waiting for approval.');
  return html(200, connectFormPage(connection.connectionId, connection.siteOrigin, connection.service));
}

function settingsFormPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Checkout settings</title></head>
<body>
<h1>Checkout settings</h1>
<p>${escapeText(message)}</p>
<form method="post" action="/account/settings">
<label>Owner token <input type="password" name="owner_token" autocomplete="current-password" required></label>
<label>Store ID <input name="site_id" required></label>
<label>Shipping <select name="shipping_mode"><option value="free">Free</option><option value="flat">Flat amount</option></select></label>
<label>Flat amount in dollars <input name="shipping_amount" value="0.00"></label>
<label>Free shipping over (dollars, optional) <input name="shipping_free_over"></label>
<label>Payments <select name="payments_mode"><option value="test">Test</option><option value="live">Live</option></select></label>
<button type="submit">Save checkout settings</button>
</form>
</body></html>`;
}

type SettingsBody = { site_id: string; shipping_mode: string; shipping_amount: string; shipping_free_over: string; payments_mode: string };

function settingsFromRecord(value: Record<string, unknown>, amountRequired: boolean): SettingsBody | null {
  const siteId = value.site_id;
  const shippingMode = value.shipping_mode;
  const paymentsMode = value.payments_mode;
  if (typeof siteId !== 'string' || typeof shippingMode !== 'string' || typeof paymentsMode !== 'string') return null;
  const amount = value.shipping_amount;
  const freeOver = value.shipping_free_over;
  if (amount !== undefined && typeof amount !== 'string') return null;
  if (freeOver !== undefined && typeof freeOver !== 'string') return null;
  if (amountRequired && typeof amount !== 'string') return null;
  return {
    site_id: siteId, shipping_mode: shippingMode, payments_mode: paymentsMode,
    shipping_amount: typeof amount === 'string' ? amount : '', shipping_free_over: typeof freeOver === 'string' ? freeOver : '',
  };
}

function parseChoices(body: SettingsBody): { ok: true; choices: CommerceChoices } | { ok: false; error: string } {
  if ((body.shipping_mode !== 'free' && body.shipping_mode !== 'flat') || (body.payments_mode !== 'test' && body.payments_mode !== 'live')) return { ok: false, error: 'invalid_settings' };
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(body.site_id)) return { ok: false, error: 'invalid_request' };
  const live = body.payments_mode === 'live';
  const shippingMinor = body.shipping_mode === 'flat' ? dollarsToMinor(body.shipping_amount) : 0;
  if (shippingMinor === null) return { ok: false, error: 'invalid_amount' };
  const freeOverText = body.shipping_mode === 'flat' ? body.shipping_free_over.trim() : '';
  const freeOverMinor = freeOverText ? dollarsToMinor(freeOverText) : null;
  if (freeOverText && !(freeOverMinor && freeOverMinor <= 100_000_00)) return { ok: false, error: 'invalid_free_over' };
  return { ok: true, choices: { shippingMode: body.shipping_mode, shippingMinor, freeOverMinor, live } };
}

async function saveOwnedSettings(runtime: PassServiceRuntime, owner: PassOwner, body: SettingsBody): Promise<{ ok: true; revision: number } | { ok: false; status: number; error: string }> {
  const parsed = parseChoices(body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const saved = await saveCommerceSettings(runtime.db, {
    subject: owner.subject, siteId: body.site_id, organizationId: owner.organizationId, actorUserId: owner.userId, choices: parsed.choices,
  });
  if (!saved) return { ok: false, status: 403, error: 'forbidden' };
  return { ok: true, revision: saved.shippingRevision };
}

async function postJsonSettings(request: Request, runtime: PassServiceRuntime): Promise<Response> {
  const owner = await requireOwner(request, runtime);
  if (!owner.ok) return owner.response;
  const limited = await readLimited(request);
  if (!limited.ok) return limited.response;
  let value: unknown;
  try { value = JSON.parse(limited.text) as unknown; } catch { return json(400, { error: 'invalid_request' }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return json(400, { error: 'invalid_request' });
  const record = value as Record<string, unknown>;
  const allowed = new Set(['payments_mode', 'shipping_amount', 'shipping_free_over', 'shipping_mode', 'site_id']);
  if (Object.keys(record).some(key => !allowed.has(key))) return json(400, { error: 'invalid_request' });
  const body = settingsFromRecord(record, record.shipping_mode === 'flat');
  if (!body) return json(400, { error: 'invalid_request' });
  const saved = await saveOwnedSettings(runtime, owner.owner, body);
  if (!saved.ok) return json(saved.status, { error: saved.error });
  return json(200, { saved: true, shipping_revision: saved.revision });
}

async function postSettingsForm(request: Request, runtime: PassServiceRuntime): Promise<Response> {
  const limited = await readLimited(request);
  if (!limited.ok) return html(413, 'That form is too large.');
  const params = new URLSearchParams(limited.text);
  const token = params.get('owner_token') ?? '';
  if (params.getAll('owner_token').length !== 1 || !await sameSecret(token, runtime.ownerToken)) return html(401, 'The owner token was not accepted.');
  const owner = await ensureOwner(runtime.db, runtime.ownerEmail);
  if (!owner) return html(403, 'This pass service has no owner yet.');
  const body = settingsFromRecord({
    site_id: params.get('site_id') ?? '',
    shipping_mode: params.get('shipping_mode') ?? '',
    payments_mode: params.get('payments_mode') ?? '',
    shipping_amount: params.get('shipping_amount') ?? '',
    shipping_free_over: params.get('shipping_free_over') ?? '',
  }, true);
  if (!body) return html(400, settingsFormPage('Enter the store ID, shipping and payments mode.'));
  const saved = await saveOwnedSettings(runtime, owner, body);
  if (!saved.ok) return html(saved.status, settingsFormPage(saved.error === 'forbidden' ? 'That store is not connected here.' : 'Those settings were not accepted.'));
  return html(200, settingsFormPage(`Saved. Shipping revision ${saved.revision}. Commerce reads this once Payments is connected.`));
}

async function postConsent(request: Request, runtime: PassServiceRuntime, deps: PassServiceDeps, fromForm: boolean): Promise<Response> {
  const limited = await readLimited(request);
  if (!limited.ok) return fromForm ? html(413, 'That form is too large.') : limited.response;
  let connectionId = '';
  let action = '';
  let token = bearer(request) ?? '';
  if (fromForm) {
    const params = new URLSearchParams(limited.text);
    if (params.getAll('connection_id').length !== 1 || params.getAll('action').length !== 1 || params.getAll('owner_token').length !== 1) return html(400, 'Submit the approve form again.');
    connectionId = params.get('connection_id') ?? '';
    action = params.get('action') ?? '';
    token = params.get('owner_token') ?? '';
  } else {
    let value: unknown;
    try { value = JSON.parse(limited.text) as unknown; } catch { return json(400, { error: 'invalid_request' }); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return json(400, { error: 'invalid_request' });
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'action,connection_id') return json(400, { error: 'invalid_request' });
    if (typeof record.connection_id !== 'string' || typeof record.action !== 'string') return json(400, { error: 'invalid_request' });
    connectionId = record.connection_id;
    action = record.action;
  }
  if (!token || !await sameSecret(token, runtime.ownerToken)) return fromForm ? html(401, 'The owner token was not accepted.') : json(401, { error: 'invalid_owner_token' });
  if (action !== 'approve' && action !== 'deny') return fromForm ? html(400, 'Choose Approve or Deny.') : json(400, { error: 'invalid_request' });
  const owner = await ensureOwner(runtime.db, runtime.ownerEmail);
  if (!owner) return fromForm ? html(403, 'This pass service has no owner yet.') : json(403, { error: 'owner_unavailable' });
  const decided = await consentStoreConnection({
    db: runtime.db, merchant: merchantFrom(owner, runtime.config.issuer), organizationId: owner.organizationId,
    connectionId, action, proofFetch: deps.proofFetch ?? fetchStoreProofReceipt,
    extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
  });
  if (!decided.ok) return fromForm ? html(decided.status, 'The connection was not changed.') : json(decided.status, { error: decided.reason });
  if (fromForm) {
    const next = action === 'approve' ? 'Approved. Return to the store; it will finish on its own.' : 'Denied. Return to the store and start Connect again if this was a mistake.';
    return html(200, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Connection</title></head><body><p>${next}</p><p><a href="${escapeText(decided.redirect)}">Back to the store</a></p></body></html>`);
  }
  return json(200, { approved: action === 'approve' });
}

async function postJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const limited = await readLimited(request);
  if (!limited.ok) return limited;
  try { return { ok: true, value: JSON.parse(limited.text) as unknown }; }
  catch { return { ok: false, response: json(400, { error: 'invalid_request' }) }; }
}

async function allowSelfHostedDb(db: D1Database): Promise<boolean> {
  const count = await organizationCount(db);
  if (count === 0) return true;
  return (await selectOwner(db)) !== null;
}

export async function handlePassService(request: Request, env: PassServiceEnv, deps: PassServiceDeps = {}): Promise<Response> {
  const runtime = await readPassServiceRuntime(env);
  if (!runtime) return json(503, { error: 'pass_service_not_configured' });
  if (!migrated.has(runtime.db)) {
    await applyPendingMerchantMigrations(runtime.db);
    migrated.add(runtime.db);
  }
  const activeJwks = { keys: [runtime.signingKey.publicJwk] };
  const url = new URL(request.url);
  const proofFetch = deps.proofFetch ?? fetchStoreProofReceipt;
  if (url.pathname === passJwksPath(runtime.config.issuer)) {
    if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
    return json(200, activeJwks);
  }
  if (url.pathname === '/account/connect') {
    if (request.method === 'GET') {
      if (!await allowSelfHostedDb(runtime.db)) return html(403, 'This pass service owner is unavailable.');
      return showConnect(runtime, url);
    }
    if (request.method === 'POST') return postConsent(request, runtime, deps, true);
    return json(405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }
  if (url.pathname === '/account/settings') {
    if ([...url.searchParams.keys()].length > 0) return html(400, 'Open checkout settings without extra parameters.');
    if (request.method === 'GET') return html(200, settingsFormPage('Save shipping and test or live payments for a connected store.'));
    if (request.method === 'POST') return postSettingsForm(request, runtime);
    return json(405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }
  if (request.method !== 'GET' && request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (url.pathname === '/api/store-connections' && request.method === 'POST') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return startStoreConnection(runtime.db, body.value, runtime.baseUrl, {
      extraRegistered: runtime.extraRegistered,
      disableHostedServices: runtime.disableHostedServices,
    });
  }
  if (url.pathname === '/api/store-connections/lookup' && request.method === 'POST') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return lookupStoreConnection(runtime.db, body.value, {
      extraRegistered: runtime.extraRegistered,
      disableHostedServices: runtime.disableHostedServices,
    });
  }
  if (url.pathname === '/api/store-connections/token' && request.method === 'POST') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return exchangeStoreConnectionToken({
      db: runtime.db, body: body.value, jwtPrivateJwk: runtime.privateJwk, proofFetch, pass: runtime.config,
      extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
    });
  }
  if (url.pathname === '/api/store-connections/finish' && request.method === 'POST') {
    const owner = await selectOwner(runtime.db);
    if (!owner) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return finishStoreSetup({
      db: runtime.db, body: body.value, jwtPrivateJwk: runtime.privateJwk, proofFetch, baseUrl: runtime.baseUrl, pass: runtime.config,
      extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
      expectedOrganizationId: owner.organizationId,
    });
  }
  if (url.pathname === '/api/store-connections/consent' && request.method === 'POST') return postConsent(request, runtime, deps, false);
  if (url.pathname === '/api/store-passes' && request.method === 'POST') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return issueStorePass({
      db: runtime.db, authorization: request.headers.get('authorization'), body: body.value,
      privateJwkJson: runtime.privateJwk, pass: runtime.config,
    });
  }
  if (url.pathname === '/api/store-keys/cancel' && request.method === 'POST') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    const body = await postJson(request);
    if (!body.ok) return body.response;
    return cancelPluginKey({ db: runtime.db, authorization: request.headers.get('authorization'), body: body.value });
  }
  if (url.pathname === '/api/commerce-settings' && request.method === 'GET') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    return serveCommerceSettings({
      db: runtime.db, authorization: request.headers.get('authorization'), privateJwkJson: runtime.privateJwk,
      fetchStatus: deps.fetchStatus, freeOver: url.searchParams.get('shipping') === 'free-over',
      pass: runtime.config, jwks: activeJwks,
    });
  }
  if (url.pathname === '/api/commerce-settings' && request.method === 'POST') return postJsonSettings(request, runtime);
  if (url.pathname === '/api/store-connection' && request.method === 'GET') {
    if (!await allowSelfHostedDb(runtime.db)) return json(403, { error: 'owner_unavailable' });
    return serveStoreConnection({
      db: runtime.db, authorization: request.headers.get('authorization'), pass: runtime.config, jwks: activeJwks,
    });
  }
  return json(404, { error: 'not_found' });
}
