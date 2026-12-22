import { createLocalJWKSet, jwtVerify } from 'jose';
import {
  DINKUSKIT_PASSES, KEYED_PLUGINS, STORE_CONNECTION_PASS, OWNER_ENABLED_SERVICES, PLUGIN_KEY_SCOPES, STORE_KEY_PREFIX, STORE_PASS_LIMIT_PER_MINUTE,
  STORE_PASS_SERVICES, type KeyedPlugin, type OwnerEnabledService, type StorePassService,
} from './config.ts';
import { HOSTED_PASS_CONFIG, type PassServiceConfig } from './pass-config.ts';
import { shipRecipient, shipClaims, SHIP_SANDBOX_AUDIENCE, type ShipSandboxRegistration } from './ship-recipient.ts';
import { signServicePass } from './jwt.ts';
import {
  hasForeignPendingConnections, isMissingPassServiceOwnerTableError, listPublicJwks, matchesPassServiceOwner,
  NO_FOREIGN_PENDING_SQL, PASS_SERVICE_OWNER_TABLE_GUARD, persistPublicJwk, revokeServiceGrant,
  SELF_HOSTED_BUSINESS_PREFIX, SELF_HOSTED_ORG_PREFIX,
} from './store.ts';

/**
 * Store keys and the passes plugins trade them for. Each plugin gets its own key at
 * Connect, limited to the passes that plugin needs; the older pasted key, one per store,
 * still covers every service until the Connect releases ship. A pass is refused for a
 * suspended store, a service the owner has not turned on, and an operator cut-off.
 */
const KEY_PATTERN = /^dk_store_[A-Za-z0-9_-]{43}$/;
const now = () => Math.floor(Date.now() / 1000);

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hashKey(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
/** Names one stored key inside a pass without putting the stored hash itself in the pass. */
const keyRef = (keyHash: string) => hashKey(`store-connection:${keyHash}`);

/** The store's owner, signed in to the business that owns the store, with a usable login. */
const OWNER_OF_STORE = `EXISTS (SELECT 1 FROM dinkuskit_store_identity i WHERE i.site_id = ? AND i.account_subject = ?)
  AND EXISTS (SELECT 1 FROM dinkuskit_membership m JOIN dinkuskit_account a ON a.user_id = m.user_id
    JOIN dinkuskit_organization o ON o.organization_id = m.organization_id
    JOIN dinkuskit_user_selection s ON s.user_id = m.user_id AND s.organization_id = m.organization_id
    WHERE m.organization_id = ? AND m.user_id = ? AND m.role = 'owner' AND m.status = 'active'
      AND a.disabled = 0 AND o.status = 'active' AND o.authority_subject = ?)`;
/** The business that owns store i is admitted and active, and its owner can still sign in. */
export const STORE_ACTIVE = `EXISTS (SELECT 1 FROM dinkuskit_organization o JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
  JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
  WHERE o.authority_subject = i.account_subject AND o.status = 'active' AND o.admission_status <> 'pending_operator'
    AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active')`;
type OwnerInput = { subject: string; siteId: string; organizationId: string; actorUserId: string };
const ownerArgs = (input: OwnerInput) => [input.siteId, input.subject, input.organizationId, input.actorUserId, input.subject];

/** A fresh store key for a plugin's Connect; only its hash is ever stored. */
export function newStoreKey(): string {
  return `${STORE_KEY_PREFIX}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/**
 * Disconnect on Your Stores: the plugin's key stops working at once, and an approved
 * Connect for that plugin not yet picked up dies with it, so it cannot hand over a new key.
 * DinkusKit.com remembers the disconnect, so that plugin's Finish setup cannot bring it back
 * without the owner's Approve (connect-finish-setup-disconnect-137). Disconnecting Ship
 * also turns Ship off (store-connect-ship-on-at-setup-126).
 */
export async function disconnectPlugin(db: D1Database, input: OwnerInput & { plugin: KeyedPlugin }): Promise<boolean> {
  if (!KEYED_PLUGINS.includes(input.plugin)) return false;
  const [deletedKey, deniedConnections] = await db.batch([
    db.prepare(`DELETE FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ? AND ${OWNER_OF_STORE}`)
      .bind(input.siteId, input.plugin, ...ownerArgs(input)),
    // A Connect or Finish setup still in progress dies too, so nothing started before the Disconnect can bring the plugin back.
    db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied'
      WHERE site_id = ? AND service = ? AND status IN ('pending', 'approved') AND ${OWNER_OF_STORE}`)
      .bind(input.siteId, input.plugin, ...ownerArgs(input)),
    db.prepare(`INSERT INTO dinkuskit_plugin_disconnect (site_id, plugin, disconnected_at) SELECT ?, ?, ? WHERE ${OWNER_OF_STORE}
      ON CONFLICT(site_id, plugin) DO UPDATE SET disconnected_at = excluded.disconnected_at`)
      .bind(input.siteId, input.plugin, now(), ...ownerArgs(input)),
  ]) as { meta?: { changes?: number } }[];
  // Disconnect is how Ship turns off (store-connect-ship-on-at-setup-126), with or without a key left to delete.
  const shipOff = input.plugin === 'ship' && await revokeServiceGrant(db, input.subject, input.siteId, 'ship', input.actorUserId, input.organizationId);
  return (deletedKey?.meta?.changes ?? 0) > 0 || (deniedConnections?.meta?.changes ?? 0) > 0 || shipOff;
}

/**
 * POST /api/store-keys/cancel, from a plugin's uninstall (connect-uninstall-cancels-key-134):
 * the plugin's own key, as Bearer, cancels only itself. The store, the other plugins' keys
 * and any service grant stay, and nothing is remembered, so installing the plugin again
 * finishes setup as before. An approved Connect for that plugin not yet picked up dies too.
 */
export async function cancelPluginKey(input: {
  db: D1Database; authorization: string | null; body: unknown;
  /** When set (self-hosted pass service), atomically scopes key cancellation to this sole organization in D1. */
  expectedSubject?: string;
  expectedOrganizationId?: string;
  expectedOwnerUserId?: string;
}): Promise<Response> {
  const key = input.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!key || !KEY_PATTERN.test(key)) return json(401, { error: 'invalid_store_key' });
  const fields = input.body as Record<string, unknown> | null;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).join(',') !== 'site_id' || typeof fields.site_id !== 'string') {
    return json(400, { error: 'invalid_request' });
  }
  const hash = await hashKey(key);
  const row = await input.db.prepare('SELECT site_id, plugin FROM dinkuskit_plugin_key WHERE key_hash = ?').bind(hash)
    .first<{ site_id: string; plugin: KeyedPlugin }>();
  if (!row) return json(401, { error: 'invalid_store_key' });
  const scoped = Boolean(input.expectedSubject && input.expectedOrganizationId);
  if (scoped) {
    const identity = await input.db.prepare('SELECT account_subject FROM dinkuskit_store_identity WHERE site_id = ?').bind(row.site_id)
      .first<{ account_subject: string }>();
    if (!identity || identity.account_subject !== input.expectedSubject) return json(403, { error: 'owner_unavailable' });
  }
  if (row.site_id !== fields.site_id) return json(403, { error: 'site_mismatch' });
  const scopeGuard = scoped
    ? ` AND EXISTS (SELECT 1 FROM dinkuskit_store_identity i
        JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
        JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
        JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
        WHERE i.site_id = ? AND i.account_subject = ? AND o.organization_id = ?
          ${input.expectedOwnerUserId ? 'AND o.owner_user_id = ? AND m.user_id = ?' : ''}
          AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
          AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active'
          AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
          AND ${PASS_SERVICE_OWNER_TABLE_GUARD}
          AND ${NO_FOREIGN_PENDING_SQL})`
    : ` AND EXISTS (SELECT 1 FROM dinkuskit_store_identity i
        JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
        JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
        JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
        WHERE i.site_id = ? AND i.account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%'
          AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%'
          AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
          AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active')`;
  const scopeArgs = scoped
    ? [
      row.site_id, input.expectedSubject!, input.expectedOrganizationId!,
      ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId, input.expectedOwnerUserId] : []),
      input.expectedOrganizationId!, input.expectedOrganizationId!,
    ]
    : [row.site_id];
  // One transaction, and only while this exact key is still current: a key the owner already
  // disconnected (or replaced) cancels nothing, so it cannot deny a Connect approved since.
  let deleted: { meta?: { changes?: number } } | undefined;
  try {
    [, deleted] = await input.db.batch([
      input.db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied' WHERE site_id = ? AND service = ? AND status = 'approved'
        AND EXISTS (SELECT 1 FROM dinkuskit_plugin_key WHERE key_hash = ? AND site_id = ? AND plugin = ?)${scopeGuard}`)
        .bind(row.site_id, row.plugin, hash, row.site_id, row.plugin, ...scopeArgs),
      input.db.prepare(`DELETE FROM dinkuskit_plugin_key WHERE key_hash = ? AND site_id = ? AND plugin = ?${scopeGuard}`)
        .bind(hash, row.site_id, row.plugin, ...scopeArgs),
    ]) as { meta?: { changes?: number } }[];
  } catch (error) {
    if (scoped && isMissingPassServiceOwnerTableError(error)) return json(403, { error: 'owner_unavailable' });
    throw error;
  }
  if ((deleted?.meta?.changes ?? 0) === 0) {
    const stillExists = await input.db.prepare('SELECT 1 AS yes FROM dinkuskit_plugin_key WHERE key_hash = ? AND site_id = ? AND plugin = ?')
      .bind(hash, row.site_id, row.plugin).first<{ yes: number }>();
    if (stillExists) {
      if (scoped) return json(403, { error: 'owner_unavailable' });
      const selfHostedStore = await input.db.prepare(`SELECT 1 AS yes FROM dinkuskit_store_identity i
        LEFT JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
        WHERE i.site_id = ? AND (i.account_subject LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%' OR o.organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%')`)
        .bind(row.site_id).first<{ yes: number }>();
      if (!selfHostedStore) return json(403, { error: 'store_suspended' });
    }
    return json(401, { error: 'invalid_store_key' });
  }
  return json(200, { cancelled: true });
}

/**
 * GET /api/store-connection with a store:connection pass (connect-shows-siblings-133): the
 * business the store is connected to and its connected DinkusKit plugins, so each plugin's
 * page can say so without the owner leaving EmDash. The pass names the key that traded for
 * it, and reads nothing once that key is cancelled, disconnected or replaced.
 */
export async function serveStoreConnection(input: {
  db: D1Database; authorization: string | null; pass?: PassServiceConfig;
  /** When provided, verifies passes strictly against this active key set instead of all persisted JWKS rows. */
  jwks?: { keys: JsonWebKey[] };
  /** When set (self-hosted pass service), enforces single-organization authority in SQL. */
  expectedSubject?: string;
  expectedOrganizationId?: string;
  expectedOwnerUserId?: string;
}): Promise<Response> {
  const token = input.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return json(401, { error: 'invalid_pass' });
  let siteId: string, subject: string, plugin: KeyedPlugin, ref: string;
  try {
    const jwks = input.jwks ?? await listPublicJwks(input.db);
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks as Parameters<typeof createLocalJWKSet>[0]), {
      issuer: input.pass?.issuer ?? HOSTED_PASS_CONFIG.issuer, audience: STORE_CONNECTION_PASS.audience, algorithms: ['ES256'], requiredClaims: ['exp', 'iat', 'sub'],
    });
    if (typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(STORE_CONNECTION_PASS.scope) || typeof payload.site_id !== 'string') throw new Error('scope');
    if (typeof payload.plugin !== 'string' || !KEYED_PLUGINS.includes(payload.plugin as KeyedPlugin) || typeof payload.key_ref !== 'string') throw new Error('plugin');
    siteId = payload.site_id;
    plugin = payload.plugin as KeyedPlugin;
    ref = payload.key_ref;
    subject = payload.sub!;
  } catch {
    return json(401, { error: 'invalid_pass' });
  }
  if (input.expectedSubject && subject !== input.expectedSubject) return json(403, { error: 'owner_unavailable' });
  const orgFence = input.expectedOrganizationId
    ? ` AND o.organization_id = ?${input.expectedOwnerUserId ? ' AND o.owner_user_id = ?' : ''} AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`
    : ` AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%' AND i.account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%'`;
  let store: { site_origin: string; name: string; active: number } | null;
  try {
    store = await input.db.prepare(`SELECT i.site_origin, o.name, ${STORE_ACTIVE} AS active FROM dinkuskit_store_identity i
      JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
      WHERE i.site_id = ? AND i.account_subject = ?${orgFence}`)
      .bind(siteId, subject, ...(input.expectedOrganizationId
        ? [
          input.expectedOrganizationId,
          ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId] : []),
          input.expectedOrganizationId,
          input.expectedOrganizationId,
        ]
        : []))
      .first<{ site_origin: string; name: string; active: number }>();
  } catch (error) {
    if (input.expectedOrganizationId && isMissingPassServiceOwnerTableError(error)) return json(403, { error: 'owner_unavailable' });
    throw error;
  }
  if (!store) {
    if (input.expectedOrganizationId) {
      const countRow = await input.db.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').first<{ count: number }>();
      const ownerMatches = !input.expectedOwnerUserId || Boolean(await input.db.prepare(
        'SELECT 1 AS yes FROM dinkuskit_organization WHERE organization_id = ? AND owner_user_id = ?',
      ).bind(input.expectedOrganizationId, input.expectedOwnerUserId).first<{ yes: number }>());
      if (
        Number(countRow?.count ?? 0) !== 1
        || !ownerMatches
        || !await matchesPassServiceOwner(input.db, input.expectedOrganizationId)
        || await hasForeignPendingConnections(input.db, input.expectedOrganizationId)
      ) {
        return json(403, { error: 'owner_unavailable' });
      }
    }
    return json(401, { error: 'invalid_pass' });
  }
  if (Number(store.active) !== 1) return json(403, { error: 'store_suspended' });
  const keys = await input.db.prepare('SELECT plugin, key_hash FROM dinkuskit_plugin_key WHERE site_id = ?').bind(siteId).all<{ plugin: KeyedPlugin; key_hash: string }>();
  const connected = new Set((keys.results ?? []).map(row => row.plugin));
  // Only while the key that traded for this pass is still that plugin's key: a pass from a key since
  // cancelled (uninstall), disconnected (the owner) or replaced (a reinstall or a new Approve) reads nothing.
  const issuer = (keys.results ?? []).find(row => row.plugin === plugin);
  if (!issuer || await keyRef(issuer.key_hash) !== ref) return json(401, { error: 'invalid_pass' });
  return json(200, { business: store.name, site_origin: store.site_origin, plugins: KEYED_PLUGINS.filter(plugin => connected.has(plugin)) });
}

/**
 * Turns Coupons or Ship on or off for a store. Turning on is the owner's consent and
 * creates or revives that service's grant; an operator cut-off stays until restored.
 */
export async function setOwnerService(db: D1Database, input: OwnerInput & { service: OwnerEnabledService; on: boolean }): Promise<'on' | 'off' | 'cut_off' | 'forbidden'> {
  if (!OWNER_ENABLED_SERVICES.includes(input.service)) return 'forbidden';
  if (!input.on) {
    await revokeServiceGrant(db, input.subject, input.siteId, input.service, input.actorUserId, input.organizationId);
  } else {
    await db.prepare(`INSERT INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at)
      SELECT ?, ?, 0, ?, NULL WHERE ${OWNER_OF_STORE}
      ON CONFLICT(site_id, service) DO UPDATE SET revoked = 0, granted_at = excluded.granted_at, revoked_at = NULL, revoked_by = NULL
        WHERE dinkuskit_service_grant.revoked = 1 AND dinkuskit_service_grant.revoked_by IS NOT 'operator'`)
      .bind(input.siteId, input.service, now(), ...ownerArgs(input)).run();
  }
  const grant = await db.prepare(`SELECT g.revoked, g.revoked_by FROM dinkuskit_service_grant g
    JOIN dinkuskit_store_identity i ON i.site_id = g.site_id
    WHERE g.site_id = ? AND g.service = ? AND i.account_subject = ?`)
    .bind(input.siteId, input.service, input.subject).first<{ revoked: number; revoked_by: string | null }>();
  if (!grant) return input.on ? 'forbidden' : 'off';
  if (grant.revoked === 1 && grant.revoked_by === 'operator') return 'cut_off';
  return grant.revoked === 1 ? 'off' : 'on';
}

export type StoreServiceState = 'on' | 'off' | 'cut_off';
type KeyUse = { createdAt: number; lastUsedAt: number | null };
export type StoreSetup = {
  siteId: string; siteOrigin: string;
  services: Record<StorePassService, StoreServiceState>;
  /** Each plugin's own key from Connect, or null while that plugin is not connected. */
  plugins: Record<KeyedPlugin, KeyUse | null>;
};

/** Every store the business owns, with which Commerce services are on and which plugins are connected. */
export async function listStoreSetup(db: D1Database, subject: string): Promise<StoreSetup[]> {
  const stores = await db.prepare(`SELECT i.site_id, i.site_origin FROM dinkuskit_store_identity i
    WHERE i.account_subject = ? ORDER BY i.created_at, i.site_id`).bind(subject)
    .all<{ site_id: string; site_origin: string }>();
  const rows: StoreSetup[] = [];
  for (const store of stores.results ?? []) {
    const grants = await db.prepare('SELECT service, revoked, revoked_by FROM dinkuskit_service_grant WHERE site_id = ?')
      .bind(store.site_id).all<{ service: string; revoked: number; revoked_by: string | null }>();
    const keys = await db.prepare('SELECT plugin, created_at, last_used_at FROM dinkuskit_plugin_key WHERE site_id = ?')
      .bind(store.site_id).all<{ plugin: KeyedPlugin; created_at: number; last_used_at: number | null }>();
    const plugins = Object.fromEntries(KEYED_PLUGINS.map(plugin => [plugin, null])) as StoreSetup['plugins'];
    for (const row of keys.results ?? []) plugins[row.plugin] = { createdAt: row.created_at, lastUsedAt: row.last_used_at };
    const services = Object.fromEntries(STORE_PASS_SERVICES.map(s => [s.service, 'off'])) as StoreSetup['services'];
    for (const grant of grants.results ?? []) {
      if (!(grant.service in services)) continue;
      services[grant.service as StorePassService] = grant.revoked !== 1 ? 'on' : grant.revoked_by === 'operator' ? 'cut_off' : 'off';
    }
    rows.push({ siteId: store.site_id, siteOrigin: store.site_origin, services, plugins });
  }
  return rows;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** POST /api/store-passes: trades a store key for a 5-minute pass for one service, or for Commerce's settings read. */
export async function issueStorePass(input: {
  db: D1Database; authorization: string | null; body: unknown; privateJwkJson?: string; registration?: ShipSandboxRegistration;
  pass?: PassServiceConfig;
  /** When set (self-hosted pass service), atomically scopes pass issuance to this sole organization in D1. */
  expectedSubject?: string;
  expectedOrganizationId?: string;
  expectedOwnerUserId?: string;
}): Promise<Response> {
  const key = input.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!key || !KEY_PATTERN.test(key)) return json(401, { error: 'invalid_store_key' });
  const body = input.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'invalid_request' });
  const fields = body as Record<string, unknown>;
  if (typeof fields.site_id !== 'string') return json(400, { error: 'invalid_request' });
  const isolated = fields.audience === SHIP_SANDBOX_AUDIENCE;
  const selfHosted = input.pass !== undefined
    && (input.pass.shipOrigin !== HOSTED_PASS_CONFIG.shipOrigin || input.pass.issuer !== HOSTED_PASS_CONFIG.issuer);
  const recipient = selfHosted ? null : shipRecipient(fields.site_id, input.registration);
  const expectedKeys = isolated ? 'audience,generation,scope,site_id' : 'audience,scope,site_id';
  if (Object.keys(fields).sort().join(',') !== expectedKeys) return json(400, { error: 'invalid_request' });
  if (isolated && (!recipient || fields.generation !== recipient.generation || fields.scope !== 'ship:orders')) return json(403, { error: 'ship_recipient_mismatch' });
  // A pass for DinkusKit.com itself (checkout settings, the connected-to read) needs no service grant.
  const ownPass = isolated ? undefined : DINKUSKIT_PASSES.find(pass => pass.scope === fields.scope && pass.audience === fields.audience);
  const settingsPass = Boolean(ownPass);
  const service = isolated ? { service: 'ship', scope: 'ship:orders', audience: SHIP_SANDBOX_AUDIENCE } as const
    : settingsPass ? null : STORE_PASS_SERVICES.find(s => s.scope === fields.scope && s.audience === fields.audience);
  if (service?.service === 'ship' && recipient && !isolated) return json(403, { error: 'ship_recipient_mismatch' });
  if (!service && !settingsPass) return json(400, { error: 'invalid_request' });

  const hash = await hashKey(key);
  const scoped = Boolean(input.expectedSubject && input.expectedOrganizationId);
  const keyScopeGuard = scoped
    ? ` AND EXISTS (SELECT 1 FROM dinkuskit_store_identity i JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
        WHERE i.site_id = dinkuskit_plugin_key.site_id AND i.account_subject = ? AND o.organization_id = ?
          ${input.expectedOwnerUserId ? 'AND o.owner_user_id = ?' : ''}
          AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL})`
    : ` AND NOT EXISTS (SELECT 1 FROM dinkuskit_store_identity i
        LEFT JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
        WHERE i.site_id = dinkuskit_plugin_key.site_id
          AND (i.account_subject LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%' OR o.organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%'))`;
  // Only a plugin's own key from Connect: a key pasted before Connect no longer works (store-connect-no-paste-082).
  // Compute the minute bucket from SQLite's live clock monotonically so delayed requests never rewind window_start,
  // and keep last_used_at >= created_at even when a same-second reconnect advanced created_at into the next second.
  let used: { site_id: string; plugin: KeyedPlugin; window_count: number } | null;
  try {
    used = await input.db.prepare(`UPDATE dinkuskit_plugin_key SET
        window_count = CASE
          WHEN MAX(window_start, CAST(unixepoch() / 60 AS INTEGER)) = window_start THEN window_count + 1
          ELSE 1
        END,
        window_start = MAX(window_start, CAST(unixepoch() / 60 AS INTEGER)),
        last_used_at = MAX(unixepoch(), created_at, COALESCE(last_used_at, 0))
      WHERE key_hash = ?${keyScopeGuard} RETURNING site_id, plugin, window_count`)
      .bind(hash, ...(scoped
        ? [
          input.expectedSubject!, input.expectedOrganizationId!,
          ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId] : []),
          input.expectedOrganizationId!, input.expectedOrganizationId!,
        ]
        : []))
      .first<{ site_id: string; plugin: KeyedPlugin; window_count: number }>();
  } catch (error) {
    if (scoped && isMissingPassServiceOwnerTableError(error)) return json(403, { error: 'owner_unavailable' });
    throw error;
  }
  if (!used) {
    if (scoped) {
      const foreignKey = await input.db.prepare('SELECT 1 AS yes FROM dinkuskit_plugin_key WHERE key_hash = ?').bind(hash).first<{ yes: number }>();
      if (foreignKey) return json(403, { error: 'owner_unavailable' });
    }
    return json(401, { error: 'invalid_store_key' });
  }
  if (used.window_count > STORE_PASS_LIMIT_PER_MINUTE) return json(429, { error: 'rate_limited' });
  if (used.site_id !== fields.site_id) return json(403, { error: 'site_mismatch' });
  // The isolated Ship sandbox takes orders from Commerce's key only: it shares the ship:orders
  // scope, so Ship's own key is refused by name (docs/ship-sandbox-issuer.md).
  if (isolated && used.plugin !== 'commerce') return json(403, { error: 'scope_not_allowed' });
  // A plugin's key gets only its plugin's passes; only Commerce's reads checkout settings.
  if (!PLUGIN_KEY_SCOPES[used.plugin].includes(fields.scope as string)) return json(403, { error: 'scope_not_allowed' });

  const storeScopeGuard = scoped
    ? ` AND i.account_subject = ? AND EXISTS (SELECT 1 FROM dinkuskit_organization o WHERE o.organization_id = ?${input.expectedOwnerUserId ? ' AND o.owner_user_id = ?' : ''} AND o.authority_subject = i.account_subject AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1) AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`
    : ` AND i.account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%' AND NOT EXISTS (SELECT 1 FROM dinkuskit_organization o WHERE o.authority_subject = i.account_subject AND o.organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%')`;
  // Atomically verify this exact key is still current alongside store, business, service-grant, and checkout test-mode state.
  let store: { account_subject: string; site_origin: string; revoked: number | null; revoked_by: string | null; commerce_live: number | null; store_active: number } | null;
  try {
    store = await input.db.prepare(`SELECT i.account_subject, i.site_origin, g.revoked, g.revoked_by,
        cs.live AS commerce_live, ${STORE_ACTIVE} AS store_active
      FROM dinkuskit_store_identity i
      JOIN dinkuskit_plugin_key k ON k.site_id = i.site_id AND k.key_hash = ? AND k.plugin = ?
      LEFT JOIN dinkuskit_service_grant g ON g.site_id = i.site_id AND g.service = ?
      LEFT JOIN dinkuskit_commerce_settings cs ON cs.site_id = i.site_id
      WHERE i.site_id = ?${storeScopeGuard}`)
      .bind(hash, used.plugin, service?.service ?? '', used.site_id, ...(scoped
        ? [
          input.expectedSubject!, input.expectedOrganizationId!,
          ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId] : []),
          input.expectedOrganizationId!, input.expectedOrganizationId!,
        ]
        : []))
      .first<{ account_subject: string; site_origin: string; revoked: number | null; revoked_by: string | null; commerce_live: number | null; store_active: number }>();
  } catch (error) {
    if (scoped && isMissingPassServiceOwnerTableError(error)) return json(403, { error: 'owner_unavailable' });
    throw error;
  }
  if (!store) {
    const stillCurrent = await input.db.prepare('SELECT 1 AS yes FROM dinkuskit_plugin_key WHERE key_hash = ? AND site_id = ? AND plugin = ?')
      .bind(hash, used.site_id, used.plugin).first<{ yes: number }>();
    if (!stillCurrent) return json(401, { error: 'invalid_store_key' });
    return scoped ? json(403, { error: 'owner_unavailable' }) : json(403, { error: 'store_suspended' });
  }
  if (Number(store.store_active) !== 1) return json(403, { error: 'store_suspended' });
  if (service && store.revoked === 1 && store.revoked_by === 'operator') return json(403, { error: 'service_cut_off' });
  if (service && store.revoked !== 0) return json(403, { error: 'service_not_enabled' });

  if (isolated && (store.commerce_live === null || Number(store.commerce_live) !== 0)) return json(403, { error: 'ship_test_required' });
  const signed = await signServicePass({
    subject: store.account_subject, siteId: used.site_id, audience: service?.audience ?? ownPass!.audience,
    scope: service?.scope ?? ownPass!.scope, privateJwkJson: input.privateJwkJson, pass: input.pass,
    // The store's web address as Connect checked it, so Payments can send shoppers back to the store.
    claims: { site_origin: store.site_origin, ...(isolated ? shipClaims(recipient) : {}),
      // The connected-to read stops the moment this exact key is cancelled, disconnected or replaced.
      ...(ownPass === STORE_CONNECTION_PASS ? { plugin: used.plugin, key_ref: await keyRef(hash) } : {}) }, backdateSeconds: 2,
  });
  if (!signed.ok) return json(503, { error: 'signing_unavailable' });
  if (!input.pass) await persistPublicJwk(input.db, signed.kid, signed.publicJwk);
  return json(200, { access_token: signed.token, token_type: 'Bearer', expires_in: signed.expiresIn });
}
