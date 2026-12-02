import {
  consentStoreConnection, exchangeStoreConnectionToken, finishStoreSetup, lookupStoreConnection, startStoreConnection,
} from './connect.ts';
import {
  CURRENT_MERCHANT_SCHEMA_VERSION, resolveRegisteredInstallation, STORE_CONNECTION_PROTOCOL_VERSION,
} from './config.ts';
import { dollarsToMinor, loadCommerceSettings, saveOwnedCommerceSettings, serveCommerceSettings, type CommerceChoices } from './commerce-settings.ts';
import { DEFAULT_ORGANIZATION_NAME } from './organizations.ts';
import { canonicalAccountId } from './identity.ts';
import { passJwksPath, readPassServiceRuntime, type PassServiceEnv, type PassServiceRuntime } from './pass-config.ts';
import { fetchStoreProofReceipt, type ProofFetchFn } from './proof-fetch.ts';
import {
  applyPendingMerchantMigrations, backfillPassServiceOwner, claimPassServiceDatabase,
  matchesPassServiceOwner, PassServiceOwnerGuardError, settledMerchantSchemaVersion,
  verifyPassServiceOwnerState,
} from './migrate.ts';
import type { ResolvedMerchant } from './session.ts';
import {
  denyOwnedStoreConnection, hasForeignPendingConnections, loadStoreConnection,
  SELF_HOSTED_BUSINESS_PREFIX, SELF_HOSTED_ORG_PREFIX,
} from './store.ts';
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

type PassOwnerIds = { userId: string; organizationId: string; personSubject: string; businessSubject: string };

async function ownerIdsForIssuer(issuer: string): Promise<PassOwnerIds> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dinkuskit-pass-owner:v1:${issuer}`)));
  const tag = [...digest.slice(0, 12)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return {
    userId: `pass-owner-${tag}`,
    organizationId: `${SELF_HOSTED_ORG_PREFIX}${tag}`,
    personSubject: `pass-owner-person-${tag}`,
    businessSubject: `${SELF_HOSTED_BUSINESS_PREFIX}${tag}`,
  };
}

const migrated = new WeakMap<D1Database, string>();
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

async function selectOwner(db: D1Database, ids: PassOwnerIds): Promise<PassOwner | null> {
  // Strictly scoped to this issuer's dedicated single pass-service organization in one atomic SQL query.
  const row = await db.prepare(`SELECT o.organization_id, o.owner_user_id, o.authority_subject, u.email
    FROM dinkuskit_organization o
    JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
    JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
    JOIN dinkuskit_user_selection s ON s.user_id = o.owner_user_id AND s.organization_id = o.organization_id
    JOIN "user" u ON u.id = o.owner_user_id
    WHERE o.organization_id = ? AND o.owner_user_id = ? AND o.authority_subject = ?
      AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
      AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
      AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1`)
    .bind(ids.organizationId, ids.userId, ids.businessSubject)
    .first<{ organization_id: string; owner_user_id: string; authority_subject: string; email: string }>();
  return row ? { userId: row.owner_user_id, email: row.email, subject: row.authority_subject, organizationId: row.organization_id } : null;
}

async function runGuardedMigrations(db: D1Database, organizationId: string): Promise<boolean> {
  try {
    const result = await applyPendingMerchantMigrations(db, { passServiceOrganizationId: organizationId });
    return result.to === CURRENT_MERCHANT_SCHEMA_VERSION;
  } catch (error) {
    if (error instanceof PassServiceOwnerGuardError) return false;
    throw error;
  }
}

async function ensureDedicatedSchema(db: D1Database, ids: PassOwnerIds): Promise<boolean> {
  if (migrated.get(db) === ids.organizationId) {
    if (await settledMerchantSchemaVersion(db, true) === CURRENT_MERCHANT_SCHEMA_VERSION) return true;
    migrated.delete(db);
  }
  // Never run migrations against a mistakenly bound foreign (merchant or non-merchant) or multi-organization D1 database.
  // Filter SQLite/Cloudflare internal object prefixes in JS and inspect tables, views, and triggers.
  const objects = await db
    .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger')")
    .all<{ type: string; name: string }>();
  const userObjects = (objects.results ?? [])
    .filter(row => {
      const lower = row.name.toLowerCase();
      return !lower.startsWith('sqlite_') && !lower.startsWith('_cf_');
    });
  const tableNames = userObjects.filter(row => row.type === 'table').map(row => row.name.toLowerCase());
  if (userObjects.length === 0) {
    // Atomically claim the empty database with a singleton ownership marker before applying migrations.
    // If any foreign table/view/trigger raced in, SQLite rolls back the claim with zero tables left behind.
    const claimed = await claimPassServiceDatabase(db, ids.organizationId);
    if (claimed === 'failed') return false;
    // If a concurrent same-issuer request won the claim first, verify no foreign org or pending row
    // committed before running any pending migrations.
    if (claimed === 'existing_same_owner' && !await verifyPassServiceOwnerState(db, ids.organizationId)) {
      return false;
    }
    if (!await runGuardedMigrations(db, ids.organizationId)) return false;
    migrated.set(db, ids.organizationId);
    return true;
  }
  if (tableNames.includes('dinkuskit_pass_service_owner')) {
    if (!await verifyPassServiceOwnerState(db, ids.organizationId)) return false;
    // Owned by this exact issuer (including recovery from an interrupted initial migration).
    if (!await runGuardedMigrations(db, ids.organizationId)) return false;
    migrated.set(db, ids.organizationId);
    return true;
  }
  // Pre-existing database without a pass-service ownership marker: ONLY accept an already-established
  // pre-upgrade self-hosted DB whose sole organization row matches this exact issuer and has zero
  // live foreign pending connections. Never adopt a 0-org hosted database or any foreign/non-merchant database.
  if (!tableNames.includes('dinkuskit_organization') || !tableNames.includes('dinkuskit_store_connection')) return false;
  const existing = await db.prepare('SELECT organization_id FROM dinkuskit_organization LIMIT 2')
    .all<{ organization_id: string }>();
  const rows = existing.results ?? [];
  if (rows.length !== 1 || rows[0]!.organization_id !== ids.organizationId) {
    return false;
  }
  try {
    if (await hasForeignPendingConnections(db, ids.organizationId)) return false;
  } catch {
    return false;
  }
  const backfilled = await backfillPassServiceOwner(db, ids.organizationId);
  if (backfilled === 'failed') return false;
  if (backfilled === 'existing_same_owner' && !await verifyPassServiceOwnerState(db, ids.organizationId)) {
    return false;
  }
  if (!await runGuardedMigrations(db, ids.organizationId)) return false;
  migrated.set(db, ids.organizationId);
  return true;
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

function parseConnectQuery(url: URL): string | null {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'connection_id' || url.searchParams.getAll('connection_id').length !== 1) return null;
  const connectionId = url.searchParams.get('connection_id') ?? '';
  return /^[A-Za-z0-9_-]{1,128}$/.test(connectionId) ? connectionId : null;
}

async function showConnect(runtime: PassServiceRuntime, ownerIds: PassOwnerIds, connectionId: string): Promise<Response> {
  const connection = await loadStoreConnection(runtime.db, connectionId);
  if (!connection || connection.status !== 'pending' || Date.now() >= connection.expiresAt || connection.organizationId !== ownerIds.organizationId) {
    return html(404, 'This connection is not waiting for approval.');
  }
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
<label>Shipping <select name="shipping_mode"><option value="" selected>Keep current (choose Free or Flat amount on first save)</option><option value="free">Free</option><option value="flat">Flat amount</option></select></label>
<label>Flat amount in dollars <input name="shipping_amount" value=""></label>
<label>Free shipping over (dollars, optional) <input name="shipping_free_over"></label>
<label>Payments <select name="payments_mode"><option value="" selected>Keep current (choose Test or Live on first save)</option><option value="test">Test</option><option value="live">Live</option></select></label>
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

async function saveOwnedSettings(
  runtime: PassServiceRuntime,
  owner: PassOwner,
  body: SettingsBody,
  section?: 'shipping' | 'payments',
): Promise<{ ok: true; revision: number; live: boolean } | { ok: false; status: number; error: string }> {
  const parsed = parseChoices(body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const saved = await saveOwnedCommerceSettings(runtime.db, {
    subject: owner.subject, siteId: body.site_id, organizationId: owner.organizationId, actorUserId: owner.userId, choices: parsed.choices,
    section,
  });
  if (!saved.ok) return { ok: false, status: saved.reason === 'settings_missing' ? 400 : 403, error: saved.reason };
  return { ok: true, revision: saved.settings.shippingRevision, live: saved.settings.live };
}

async function postJsonSettings(request: Request, runtime: PassServiceRuntime, ownerIds: PassOwnerIds): Promise<Response> {
  const token = bearer(request);
  if (!token || !await sameSecret(token, runtime.ownerToken)) return json(401, { error: 'invalid_owner_token' });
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
  if (!await verifyDedicatedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
  const owner = await selectOwner(runtime.db, ownerIds);
  if (!owner) return json(403, { error: 'owner_unavailable' });
  const saved = await saveOwnedSettings(runtime, owner, body);
  if (!saved.ok) return json(saved.status, { error: saved.error });
  return json(200, { saved: true, shipping_revision: saved.revision });
}

async function postSettingsForm(request: Request, runtime: PassServiceRuntime, ownerIds: PassOwnerIds): Promise<Response> {
  const limited = await readLimited(request);
  if (!limited.ok) return html(413, 'That form is too large.');
  const params = new URLSearchParams(limited.text);
  const token = params.get('owner_token') ?? '';
  if (params.getAll('owner_token').length !== 1 || !await sameSecret(token, runtime.ownerToken)) return html(401, 'The owner token was not accepted.');
  if (!await verifyDedicatedDb(runtime.db, ownerIds)) return html(403, 'This pass service owner is unavailable.');
  const owner = await selectOwner(runtime.db, ownerIds);
  if (!owner) return html(403, 'This pass service has no owner yet.');
  const body = settingsFromRecord({
    site_id: params.get('site_id') ?? '',
    shipping_mode: params.get('shipping_mode') ?? '',
    payments_mode: params.get('payments_mode') ?? '',
    shipping_amount: params.get('shipping_amount') ?? '',
    shipping_free_over: params.get('shipping_free_over') ?? '',
  }, true);
  if (!body) return html(400, settingsFormPage('Enter the store ID, shipping and payments mode.'));
  if (body.shipping_mode === '' && body.payments_mode === '') {
    return html(400, settingsFormPage('Choose shipping or payments settings to save.'));
  }
  if (body.shipping_mode === '' || body.payments_mode === '') {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(body.site_id)) return html(400, settingsFormPage('Those settings were not accepted.'));
    if (body.shipping_mode === '' && (body.shipping_amount.trim() !== '' || body.shipping_free_over.trim() !== '')) {
      return html(400, settingsFormPage('Choose Flat amount shipping to change shipping amounts.'));
    }
    const existing = await loadCommerceSettings(runtime.db, body.site_id);
    if (!existing) {
      return html(400, settingsFormPage(
        body.shipping_mode === '' ? 'Choose Free or Flat amount shipping for the first save.' : 'Choose Test or Live payments for the first save.',
      ));
    }
    const section = body.payments_mode === '' ? 'shipping' : 'payments';
    const merged: SettingsBody = section === 'shipping'
      ? { ...body, payments_mode: existing.live ? 'live' : 'test' }
      : {
        ...body,
        shipping_mode: existing.shippingMode,
        shipping_amount: existing.shippingMode === 'flat' ? (existing.shippingMinor / 100).toFixed(2) : '',
        shipping_free_over: existing.freeOverMinor ? (existing.freeOverMinor / 100).toFixed(2) : '',
      };
    const saved = await saveOwnedSettings(runtime, owner, merged, section);
    if (!saved.ok) {
      const msg = saved.error === 'settings_missing'
        ? (body.shipping_mode === '' ? 'Choose Free or Flat amount shipping for the first save.' : 'Choose Test or Live payments for the first save.')
        : saved.error === 'forbidden'
          ? 'That store is not connected here.'
          : 'Those settings were not accepted.';
      return html(saved.status, settingsFormPage(msg));
    }
    return html(200, settingsFormPage(
      section === 'shipping'
        ? `Saved. Shipping revision ${saved.revision}. Payments mode stayed ${saved.live ? 'Live' : 'Test'}.`
        : `Saved. Payments mode is now ${saved.live ? 'Live' : 'Test'}. Shipping stayed unchanged.`,
    ));
  }
  const saved = await saveOwnedSettings(runtime, owner, body);
  if (!saved.ok) return html(saved.status, settingsFormPage(saved.error === 'forbidden' ? 'That store is not connected here.' : 'Those settings were not accepted.'));
  return html(200, settingsFormPage(`Saved. Shipping revision ${saved.revision}. Commerce reads this once Payments is connected.`));
}

async function postConsent(
  request: Request,
  runtime: PassServiceRuntime,
  ownerIds: PassOwnerIds,
  deps: PassServiceDeps,
  fromForm: boolean,
): Promise<Response> {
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
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) return fromForm ? html(400, 'Submit the approve form again.') : json(400, { error: 'invalid_request' });
  if (!await allowSelfHostedDb(runtime.db, ownerIds)) return fromForm ? html(403, 'This pass service owner is unavailable.') : json(403, { error: 'owner_unavailable' });
  // Validate that a matching pending connection issued by this Worker exists BEFORE any consent or owner bootstrap.
  const pending = await loadStoreConnection(runtime.db, connectionId);
  if (!pending) return fromForm ? html(404, 'The connection was not changed.') : json(404, { error: 'unknown_connection' });
  if (pending.protocolVersion !== STORE_CONNECTION_PROTOCOL_VERSION) return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'unsupported_protocol' });
  if (pending.organizationId !== ownerIds.organizationId) return fromForm ? html(403, 'This pass service owner is unavailable.') : json(403, { error: 'owner_unavailable' });
  if (Date.now() >= pending.expiresAt) return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'expired_token' });
  if (pending.status !== 'pending') return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'not_pending' });
  const registered = resolveRegisteredInstallation(pending.clientId, pending.service, pending.siteOrigin, pending.callbackUri, {
    extraRegistered: runtime.extraRegistered,
    disableHostedServices: runtime.disableHostedServices,
  });
  if (!registered) return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'invalid_client' });

  let owner = await selectOwner(runtime.db, ownerIds);
  if (action === 'deny' && !owner) {
    // Never bootstrap an owner on Deny: deny the pending connection directly on an ownerless D1.
    const orgs = await organizationCount(runtime.db);
    if (orgs === 1) owner = await selectOwner(runtime.db, ownerIds);
    if (!owner) {
      if (orgs !== 0 || await hasForeignPendingConnections(runtime.db, ownerIds.organizationId)) {
        return fromForm ? html(403, 'This pass service owner is unavailable.') : json(403, { error: 'owner_unavailable' });
      }
      let denied = await denyOwnedStoreConnection(runtime.db, pending.connectionId, ownerIds.businessSubject, {
        mode: 'self-hosted',
        organizationId: ownerIds.organizationId,
        actorUserId: ownerIds.userId,
        allowOwnerless: true,
        expectedExpiresAt: pending.expiresAt,
      });
      if (denied === 'owner_unavailable') {
        // A concurrent first-owner approval may have bootstrapped our sole owner after organizationCount returned 0.
        const bootstrapped = await selectOwner(runtime.db, ownerIds);
        if (bootstrapped) {
          denied = await denyOwnedStoreConnection(runtime.db, pending.connectionId, bootstrapped.subject, {
            mode: 'self-hosted',
            organizationId: bootstrapped.organizationId,
            actorUserId: bootstrapped.userId,
            expectedExpiresAt: pending.expiresAt,
          });
        }
      }
      if (denied !== 'denied') {
        if (denied === 'expired') return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'expired_token' });
        if (denied === 'not_pending') return fromForm ? html(400, 'The connection was not changed.') : json(400, { error: 'not_pending' });
        if (denied === 'owner_unavailable') {
          return fromForm ? html(403, 'This pass service owner is unavailable.') : json(403, { error: 'owner_unavailable' });
        }
        return fromForm ? html(403, 'The connection was not changed.') : json(403, { error: 'not_owner' });
      }
      if (fromForm) {
        return html(200, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Connection</title></head><body><p>Denied. Return to the store and start Connect again if this was a mistake.</p><p><a href="${escapeText(pending.callbackUri)}">Back to the store</a></p></body></html>`);
      }
      return json(200, { approved: false });
    }
  }

  const effectiveOwner: PassOwner = owner ?? {
    userId: ownerIds.userId,
    email: runtime.ownerEmail,
    subject: ownerIds.businessSubject,
    organizationId: ownerIds.organizationId,
  };
  const decided = await consentStoreConnection({
    db: runtime.db, merchant: merchantFrom(effectiveOwner, runtime.config.issuer), organizationId: effectiveOwner.organizationId,
    connectionId, action, proofFetch: deps.proofFetch ?? fetchStoreProofReceipt,
    extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
    singleOrganization: true,
    preloadedConnection: pending,
    bootstrapOwner: owner ? undefined : {
      userId: ownerIds.userId,
      email: runtime.ownerEmail,
      personSubject: ownerIds.personSubject,
      businessSubject: ownerIds.businessSubject,
      organizationId: ownerIds.organizationId,
      organizationName: DEFAULT_ORGANIZATION_NAME,
    },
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

async function verifyDedicatedDb(db: D1Database, ids: PassOwnerIds): Promise<boolean> {
  if (!await ensureDedicatedSchema(db, ids)) return false;
  if (!await matchesPassServiceOwner(db, ids.organizationId)) {
    // If a restore lost only dinkuskit_pass_service_owner while this binding was warm-cached,
    // evict the cache and re-run ensureDedicatedSchema once so an eligible sole-org DB backfills
    // identically to a cold Worker (while foreign/ambiguous/spoofed DBs still fail closed).
    migrated.delete(db);
    if (!await ensureDedicatedSchema(db, ids)) return false;
    if (!await matchesPassServiceOwner(db, ids.organizationId)) return false;
  }
  try {
    return !await hasForeignPendingConnections(db, ids.organizationId);
  } catch {
    return false;
  }
}

async function allowSelfHostedDb(db: D1Database, ids: PassOwnerIds): Promise<boolean> {
  if (!await verifyDedicatedDb(db, ids)) return false;
  if (await selectOwner(db, ids)) return true;
  const count = await organizationCount(db);
  if (count === 0) return true;
  // A concurrent first-owner approval may have committed our sole owner between selectOwner and organizationCount.
  return count === 1 && Boolean(await selectOwner(db, ids));
}

export async function handlePassService(request: Request, env: PassServiceEnv, deps: PassServiceDeps = {}): Promise<Response> {
  const runtime = await readPassServiceRuntime(env);
  if (!runtime) return json(503, { error: 'pass_service_not_configured' });
  const url = new URL(request.url);
  if (url.protocol !== 'https:') {
    const isPage = url.pathname === '/account/connect' || url.pathname === '/account/settings';
    return isPage ? html(403, 'HTTPS is required.') : json(403, { error: 'https_required' });
  }
  const activeJwks = { keys: [runtime.signingKey.publicJwk] };
  // Serve public JWKS purely from configured signing key without touching or migrating D1.
  if (url.pathname === passJwksPath(runtime.config.issuer)) {
    if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
    return json(200, activeJwks);
  }
  const ownerIds = await ownerIdsForIssuer(runtime.config.issuer);
  const proofFetch = deps.proofFetch ?? fetchStoreProofReceipt;
  if (url.pathname === '/account/connect') {
    if (request.method === 'GET') {
      const connectionId = parseConnectQuery(url);
      if (!connectionId) return html(400, 'Open the approve link from the store.');
      if (!await allowSelfHostedDb(runtime.db, ownerIds)) return html(403, 'This pass service owner is unavailable.');
      return showConnect(runtime, ownerIds, connectionId);
    }
    if (request.method === 'POST') return postConsent(request, runtime, ownerIds, deps, true);
    return json(405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }
  if (url.pathname === '/account/settings') {
    if ([...url.searchParams.keys()].length > 0) return html(400, 'Open checkout settings without extra parameters.');
    if (request.method === 'GET') return html(200, settingsFormPage('Save shipping and test or live payments for a connected store.'));
    if (request.method === 'POST') return postSettingsForm(request, runtime, ownerIds);
    return json(405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }
  if (request.method !== 'GET' && request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (url.pathname === '/api/store-connections' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return startStoreConnection(runtime.db, body.value, runtime.baseUrl, {
      extraRegistered: runtime.extraRegistered,
      disableHostedServices: runtime.disableHostedServices,
      expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/store-connections/lookup' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return lookupStoreConnection(runtime.db, body.value, {
      extraRegistered: runtime.extraRegistered,
      disableHostedServices: runtime.disableHostedServices,
      expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/store-connections/token' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return exchangeStoreConnectionToken({
      db: runtime.db, body: body.value, jwtPrivateJwk: runtime.privateJwk, proofFetch, pass: runtime.config,
      extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
      expectedOrganizationId: ownerIds.organizationId, expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/store-connections/finish' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await verifyDedicatedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    const owner = await selectOwner(runtime.db, ownerIds);
    if (!owner) return json(403, { error: 'owner_unavailable' });
    return finishStoreSetup({
      db: runtime.db, body: body.value, jwtPrivateJwk: runtime.privateJwk, proofFetch, baseUrl: runtime.baseUrl, pass: runtime.config,
      extraRegistered: runtime.extraRegistered, disableHostedServices: runtime.disableHostedServices,
      expectedOrganizationId: owner.organizationId, expectedOwnerUserId: owner.userId,
    });
  }
  if (url.pathname === '/api/store-connections/consent' && request.method === 'POST') return postConsent(request, runtime, ownerIds, deps, false);
  if (url.pathname === '/api/store-passes' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return issueStorePass({
      db: runtime.db, authorization: request.headers.get('authorization'), body: body.value,
      privateJwkJson: runtime.privateJwk, pass: runtime.config,
      expectedSubject: ownerIds.businessSubject, expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/store-keys/cancel' && request.method === 'POST') {
    const body = await postJson(request);
    if (!body.ok) return body.response;
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return cancelPluginKey({
      db: runtime.db, authorization: request.headers.get('authorization'), body: body.value,
      expectedSubject: ownerIds.businessSubject, expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/commerce-settings' && request.method === 'GET') {
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return serveCommerceSettings({
      db: runtime.db, authorization: request.headers.get('authorization'), privateJwkJson: runtime.privateJwk,
      fetchStatus: deps.fetchStatus, freeOver: url.searchParams.get('shipping') === 'free-over',
      pass: runtime.config, jwks: activeJwks,
      expectedSubject: ownerIds.businessSubject, expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  if (url.pathname === '/api/commerce-settings' && request.method === 'POST') return postJsonSettings(request, runtime, ownerIds);
  if (url.pathname === '/api/store-connection' && request.method === 'GET') {
    if (!await allowSelfHostedDb(runtime.db, ownerIds)) return json(403, { error: 'owner_unavailable' });
    return serveStoreConnection({
      db: runtime.db, authorization: request.headers.get('authorization'), pass: runtime.config, jwks: activeJwks,
      expectedSubject: ownerIds.businessSubject, expectedOrganizationId: ownerIds.organizationId,
      expectedOwnerUserId: ownerIds.userId,
    });
  }
  return json(404, { error: 'not_found' });
}
