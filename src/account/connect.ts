import {
  ACCOUNT_ISSUER, CONNECTION_MAX_LIFETIME_MS, STORE_CONNECTION_PROTOCOL_VERSION,
  TOKEN_TTL_MAX_SECONDS, TOKEN_TTL_SECONDS, isRegisteredClient, resolveRegisteredInstallation,
  type RegisteredStoreService, type StoreService,
} from './config.ts';
import {
  approveConnectionAndBind, commerceConnected, denyOwnedStoreConnection, endRefusedFinish,
  insertStoreConnection, isMissingPassServiceOwnerTableError, loadActiveBinding,
  loadMerchantAccountBySubject, loadStoreConnection, NO_FOREIGN_PENDING_SQL,
  PASS_SERVICE_OWNER_TABLE_GUARD, persistPublicJwk, redeemStoreConnection,
  SELF_HOSTED_BUSINESS_PREFIX, SELF_HOSTED_ORG_PREFIX,
  type BootstrapOwnerInput, type StoreConnection,
} from './store.ts';
import { compareProofReceipt, parseCanonicalSiteOrigin, type ProofFetchFn, type StoreProofReceipt } from './proof-fetch.ts';
import { prepareServiceAccess, validateSigningKey } from './jwt.ts';
import type { PassServiceConfig } from './pass-config.ts';
import { hashKey, newStoreKey } from './store-passes.ts';
import type { ResolvedMerchant } from './session.ts';
import { authorizeOrganization } from './organizations.ts';
import type { MerchantEmailBinding } from './config.ts';

const S256 = 'S256';
const json = (status: number, body: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', ...extra },
});
const randomId = () => crypto.randomUUID();
const isChallenge = (value: string) => /^[A-Za-z0-9_-]{43,128}$/.test(value);

/**
 * The registered installation, or null. A self-hosted pass service registers only the one
 * store it is configured for, so there Ship at any other address still needs Commerce first.
 */
function findRegistered(
  clientId: unknown,
  service: unknown,
  siteOrigin: string,
  callbackUri: unknown,
  extra: readonly RegisteredStoreService[] | undefined,
  disableHostedServices: readonly StoreService[] | undefined,
  selfHosted: boolean,
): RegisteredStoreService | null {
  const registered = resolveRegisteredInstallation(clientId, service, siteOrigin, callbackUri, {
    extraRegistered: extra,
    disableHostedServices,
  });
  if (!registered?.registersStore || !selfHosted) return registered;
  return { ...registered, registersStore: extra?.some(item => item.registersStore && item.exactOrigin === siteOrigin) ?? false };
}

function isClientWithExtra(clientId: unknown, service: unknown, extra?: readonly RegisteredStoreService[]): boolean {
  if (isRegisteredClient(clientId, service)) return true;
  return extra?.some(item => item.clientId === clientId && item.service === service) ?? false;
}
async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
export function verificationUri(baseUrl: string, connectionId: string): string {
  return `${baseUrl.replace(/\/$/, '')}/account/connect?connection_id=${encodeURIComponent(connectionId)}`;
}

export async function startStoreConnection(
  db: D1Database,
  body: unknown,
  baseUrl: string,
  options: {
    allowExactOrigin?: string;
    extraRegistered?: readonly RegisteredStoreService[];
    disableHostedServices?: readonly StoreService[];
    /** When set (self-hosted pass service), stamps organization_id and guards atomically against foreign orgs or live pending connections. */
    expectedOrganizationId?: string;
    /** When set (self-hosted pass service), requires this configured owner user ID when an organization already exists. */
    expectedOwnerUserId?: string;
  } = {},
): Promise<Response> {
  if (!body || typeof body !== 'object') return json(400, { error: 'invalid_request' });
  const input = body as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(input, 'site_id')) return json(400, { error: 'site_id_not_allowed' });
  if (input.protocol_version !== STORE_CONNECTION_PROTOCOL_VERSION) return json(400, { error: 'unsupported_protocol' });
  if (!isClientWithExtra(input.client_id, input.service, options.extraRegistered)) return json(400, { error: 'invalid_client' });
  if (input.code_challenge_method !== S256 || typeof input.code_challenge !== 'string' || !isChallenge(input.code_challenge)) return json(400, { error: 'invalid_pkce' });
  if (typeof input.site_origin !== 'string' || typeof input.callback_uri !== 'string') return json(400, { error: 'invalid_request' });
  const origin = parseCanonicalSiteOrigin(input.site_origin, options);
  if (!origin.ok) return json(400, { error: origin.reason });
  if (options.allowExactOrigin && origin.origin !== options.allowExactOrigin) return json(400, { error: 'test_origin_not_admitted' });
  const registered = findRegistered(input.client_id, input.service, origin.origin, input.callback_uri, options.extraRegistered, options.disableHostedServices, Boolean(options.expectedOrganizationId));
  if (!registered) return json(400, { error: 'invalid_callback' });
  const expectedCallback = `${origin.origin}${registered.callbackPath}`;
  const existing = await db.prepare('SELECT site_id FROM dinkuskit_store_identity WHERE site_origin = ?').bind(origin.origin).first<{ site_id: string }>();
  // Commerce or Ship registers the store; Payments connects only once Commerce has.
  if (!registered.registersStore && (!existing || !await commerceConnected(db, existing.site_id))) return json(409, { error: 'connect_commerce_first' });
  const siteId = existing?.site_id ?? randomId();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(siteId)) return json(400, { error: 'invalid_site_id' });
  const now = Date.now(), connectionId = randomId(), challenge = randomId();
  const configuredStoreOrigin = options.extraRegistered?.find(item => item.exactOrigin)?.exactOrigin;
  const inserted = await insertStoreConnection(db, {
    connectionId, protocolVersion: STORE_CONNECTION_PROTOCOL_VERSION, clientId: registered.clientId, service: registered.service,
    siteId, siteOrigin: origin.origin, callbackUri: expectedCallback, codeChallenge: input.code_challenge, challenge,
    expiresAt: now + CONNECTION_MAX_LIFETIME_MS, intervalSeconds: 5, status: 'pending', accountSubject: null,
    consentedAt: null, redeemedAt: null, createdAt: Math.floor(now / 1000),
    organizationId: options.expectedOrganizationId ?? null,
  }, options.expectedOrganizationId
    ? { singleOrganizationId: options.expectedOrganizationId, expectedOwnerUserId: options.expectedOwnerUserId, configuredStoreOrigin }
    : undefined);
  if (inserted === 'too_many_pending') return json(429, { error: 'too_many_pending_connections' }, { 'retry-after': '60' });
  if (inserted !== 'ok') return json(403, { error: 'owner_unavailable' });
  return json(200, {
    protocol_version: STORE_CONNECTION_PROTOCOL_VERSION, site_id: siteId, connection_id: connectionId, challenge,
    verification_uri: verificationUri(baseUrl, connectionId), expires_in: Math.floor(CONNECTION_MAX_LIFETIME_MS / 1000),
    expires_at: now + CONNECTION_MAX_LIFETIME_MS, interval: 5,
  });
}

export async function exchangeStoreConnectionToken(input: {
  db: D1Database; body: unknown; jwtPrivateJwk?: string; proofFetch?: ProofFetchFn; pass?: PassServiceConfig;
  extraRegistered?: readonly RegisteredStoreService[]; disableHostedServices?: readonly StoreService[];
  /** When set (self-hosted pass service), scopes redemption strictly to this sole organization in D1. */
  expectedOrganizationId?: string;
  /** When set (self-hosted pass service), requires this configured owner user ID to remain the active owner. */
  expectedOwnerUserId?: string;
}): Promise<Response> {
  if (!input.proofFetch) return json(503, { error: 'integration_unavailable' });
  if (!input.body || typeof input.body !== 'object') return json(400, { error: 'invalid_request' });
  const body = input.body as Record<string, unknown>;
  if (typeof body.client_id !== 'string' || typeof body.connection_id !== 'string' || typeof body.code_verifier !== 'string') return json(400, { error: 'invalid_request' });
  const connection = await loadStoreConnection(input.db, body.connection_id);
  if (!connection) return json(400, { error: 'invalid_grant' });
  const registered = findRegistered(connection.clientId, connection.service, connection.siteOrigin, connection.callbackUri, input.extraRegistered, input.disableHostedServices, Boolean(input.expectedOrganizationId));
  if (connection.protocolVersion !== STORE_CONNECTION_PROTOCOL_VERSION) return json(400, { error: 'unsupported_protocol' });
  if (!registered || body.client_id !== connection.clientId) return json(400, { error: 'invalid_client' });
  if (Date.now() >= connection.expiresAt) return json(400, { error: 'expired_token' });
  if (await sha256Base64Url(body.code_verifier) !== connection.codeChallenge) return json(400, { error: 'invalid_grant' });
  if (connection.status === 'pending') return json(400, { error: 'authorization_pending', interval: connection.intervalSeconds });
  if (connection.status === 'denied') return json(400, { error: 'access_denied' });
  if (connection.status === 'redeemed') return json(400, { error: 'already_redeemed' });
  if (connection.status !== 'approved' || !connection.accountSubject) return json(400, { error: 'invalid_grant' });
  if (input.expectedOrganizationId) {
    if (connection.organizationId !== input.expectedOrganizationId) return json(403, { error: 'owner_unavailable' });
  } else if (
    connection.organizationId?.startsWith(SELF_HOSTED_ORG_PREFIX)
    || connection.accountSubject.startsWith(SELF_HOSTED_BUSINESS_PREFIX)
  ) {
    return json(403, { error: 'organization_forbidden' });
  }
  const account = await loadMerchantAccountBySubject(input.db, connection.accountSubject);
  if (!account || account.disabled) return json(400, { error: 'account_disabled' });
  if (input.expectedOwnerUserId && account.userId !== input.expectedOwnerUserId) {
    return json(403, { error: 'owner_unavailable' });
  }
  if (connection.organizationId) {
    const membership = await authorizeOrganization(input.db, account.userId, connection.organizationId);
    if (!membership || membership.role !== 'owner' || membership.admissionStatus === 'pending_operator' || membership.authoritySubject !== connection.accountSubject) return json(403, { error: 'organization_forbidden' });
  }
  // Commerce and Ship only get their key; Inventory and Payments also need their grant on.
  if (registered.grants) {
    const grant = await loadActiveBinding(input.db, connection.siteId, connection.service);
    if (!grant || grant.revoked || grant.accountSubject !== connection.accountSubject || grant.siteOrigin !== connection.siteOrigin) return json(400, { error: 'grant_revoked' });
  }
  const prepared = registered.grants
    ? await prepareServiceAccess({ subject: connection.accountSubject, siteId: connection.siteId, service: registered.service, privateJwkJson: input.jwtPrivateJwk, ttlSeconds: TOKEN_TTL_SECONDS, pass: input.pass })
    : null;
  if (prepared && !prepared.ok) return json(503, { error: prepared.reason === 'missing' ? 'signing_key_unavailable' : 'invalid_signing_key' });
  // Self-hosted key-only exchanges (and any caller supplying a non-blank signing key) validate the signer before replacing a store key.
  // Hosted key-only calls with an omitted or blank signing key keep returning only the store key.
  const hasSigningKey = Boolean(input.jwtPrivateJwk?.trim());
  if (!registered.grants && (input.pass !== undefined || hasSigningKey)) {
    const validated = await validateSigningKey(input.jwtPrivateJwk);
    if (!validated.ok) return json(503, { error: validated.reason === 'missing' ? 'signing_key_unavailable' : 'invalid_signing_key' });
  }
  // The plugin's own store key goes back once, in this answer, and is never shown to anyone.
  const storeKey = registered.plugin ? newStoreKey() : null;
  // needsCommerce again here: Commerce may have been disconnected, or a self-hosted store's setting removed, since the Approve.
  const redeemed = await redeemStoreConnection(input.db, {
    connectionId: connection.connectionId, subject: connection.accountSubject, siteId: connection.siteId, siteOrigin: connection.siteOrigin,
    service: connection.service, grant: registered.grants, needsCommerce: !registered.registersStore, expectedOrganizationId: input.expectedOrganizationId,
    expectedOwnerUserId: input.expectedOwnerUserId,
    ...(storeKey && registered.plugin ? { key: { plugin: registered.plugin, hash: await hashKey(storeKey), createdByUserId: account.userId } } : {}),
  });
  if (redeemed === 'already_redeemed') return json(400, { error: 'already_redeemed' });
  if (redeemed === 'owner_unavailable') return json(403, { error: 'owner_unavailable' });
  if (redeemed === 'expired_token') return json(400, { error: 'expired_token' });
  if (redeemed === 'connect_commerce_first') return json(409, { error: 'connect_commerce_first' });
  if (redeemed !== 'ok') return json(400, { error: 'invalid_grant' });
  const key = storeKey ? { store_key: storeKey } : {};
  if (!prepared) return json(200, { ...key, site_id: connection.siteId });
  if (!input.pass) await persistPublicJwk(input.db, prepared.kid, prepared.publicJwk);
  return json(200, { access_token: prepared.token, token_type: 'Bearer', expires_in: prepared.expiresIn, site_id: connection.siteId, ...key });
}

export async function consentStoreConnection(input: {
  db: D1Database; merchant: ResolvedMerchant; organizationId: string; connectionId: string;
  action: 'approve' | 'deny'; proofFetch?: ProofFetchFn; extraRegistered?: readonly RegisteredStoreService[];
  disableHostedServices?: readonly StoreService[]; singleOrganization?: boolean;
  /** When set (self-hosted first approval on an ownerless D1), bootstraps the owner atomically inside approval. */
  bootstrapOwner?: BootstrapOwnerInput;
  /** Already-loaded connection row, avoiding a redundant lookup if another Connect pruned it after expiry. */
  preloadedConnection?: StoreConnection;
}): Promise<{ ok: true; redirect: string } | { ok: false; reason: string; status: number }> {
  let authoritySubject: string;
  if (input.bootstrapOwner) {
    if (
      input.action !== 'approve' || !input.singleOrganization
      || input.bootstrapOwner.organizationId !== input.organizationId
      || input.bootstrapOwner.userId !== input.merchant.userId
      || input.bootstrapOwner.businessSubject !== input.merchant.subject
    ) {
      return { ok: false, reason: 'owner_unavailable', status: 403 };
    }
    let existingMembership = await authorizeOrganization(input.db, input.merchant.userId, input.organizationId);
    if (!existingMembership) {
      const countRow = await input.db.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').first<{ count: number }>();
      const orgCount = Number(countRow?.count ?? 0);
      if (orgCount === 1) {
        // A concurrent first-owner approval may have just committed this same issuer's sole owner.
        existingMembership = await authorizeOrganization(input.db, input.merchant.userId, input.organizationId);
      }
      if (!existingMembership && orgCount !== 0) {
        return { ok: false, reason: 'owner_unavailable', status: 403 };
      }
    }
    if (existingMembership) {
      if (existingMembership.role !== 'owner' || existingMembership.admissionStatus === 'pending_operator') {
        return { ok: false, reason: 'organization_forbidden', status: 403 };
      }
      authoritySubject = existingMembership.authoritySubject;
    } else {
      authoritySubject = input.merchant.subject;
    }
  } else {
    const membership = await authorizeOrganization(input.db, input.merchant.userId, input.organizationId);
    if (!membership || membership.role !== 'owner' || membership.admissionStatus === 'pending_operator') return { ok: false, reason: 'organization_forbidden', status: 403 };
    authoritySubject = membership.authoritySubject;
  }
  const connection = input.preloadedConnection ?? await loadStoreConnection(input.db, input.connectionId);
  if (!connection) return { ok: false, reason: 'unknown_connection', status: 404 };
  if (connection.protocolVersion !== STORE_CONNECTION_PROTOCOL_VERSION) return { ok: false, reason: 'unsupported_protocol', status: 400 };
  if (input.singleOrganization && connection.organizationId !== input.organizationId) return { ok: false, reason: 'owner_unavailable', status: 403 };
  if (!input.singleOrganization && connection.organizationId?.startsWith(SELF_HOSTED_ORG_PREFIX)) return { ok: false, reason: 'organization_forbidden', status: 403 };
  if (connection.accountSubject && connection.accountSubject !== authoritySubject) return { ok: false, reason: 'not_owner', status: 403 };
  if (Date.now() >= connection.expiresAt) return { ok: false, reason: 'expired_token', status: 400 };
  if (connection.status !== 'pending') return { ok: false, reason: 'not_pending', status: 400 };
  if (input.action === 'deny') {
    const denied = await denyOwnedStoreConnection(
      input.db,
      connection.connectionId,
      authoritySubject,
      input.singleOrganization
        ? { mode: 'self-hosted', organizationId: input.organizationId, actorUserId: input.merchant.userId, expectedExpiresAt: connection.expiresAt }
        : { mode: 'hosted', organizationId: input.organizationId, actorUserId: input.merchant.userId, expectedExpiresAt: connection.expiresAt },
    );
    if (denied !== 'denied') {
      if (denied === 'owner_unavailable') return { ok: false, reason: 'owner_unavailable', status: 403 };
      if (denied === 'expired') return { ok: false, reason: 'expired_token', status: 400 };
      if (denied === 'not_pending') return { ok: false, reason: 'not_pending', status: 400 };
      return { ok: false, reason: 'not_owner', status: 403 };
    }
    return { ok: true, redirect: connection.callbackUri };
  }
  if (!input.proofFetch) return { ok: false, reason: 'integration_unavailable', status: 503 };
  const proof = await input.proofFetch({
    siteOrigin: connection.siteOrigin, connectionId: connection.connectionId, clientId: connection.clientId,
    service: connection.service, callbackUri: connection.callbackUri,
    extraRegistered: input.extraRegistered, disableHostedServices: input.disableHostedServices,
  });
  if (!proof.ok) return { ok: false, reason: proof.reason, status: 403 };
  const expected: StoreProofReceipt = {
    version: 2, connection_id: connection.connectionId, challenge: connection.challenge,
    client_id: connection.clientId, service: connection.service, site_id: connection.siteId, site_origin: connection.siteOrigin,
    callback_uri: connection.callbackUri, code_challenge: connection.codeChallenge, expires_at: connection.expiresAt,
  };
  const mismatch = compareProofReceipt(proof.receipt, expected);
  if (mismatch) return { ok: false, reason: mismatch, status: 403 };
  if (proof.receipt.expires_at > Date.now() + CONNECTION_MAX_LIFETIME_MS) return { ok: false, reason: 'proof_expires_too_far', status: 403 };
  if (Date.now() >= connection.expiresAt) return { ok: false, reason: 'expired_token', status: 400 };
  const registered = findRegistered(connection.clientId, connection.service, connection.siteOrigin, connection.callbackUri, input.extraRegistered, input.disableHostedServices, Boolean(input.singleOrganization));
  if (!registered) return { ok: false, reason: 'invalid_client', status: 400 };
  const approved = await approveConnectionAndBind(input.db, {
    connectionId: connection.connectionId, subject: authoritySubject, organizationId: input.organizationId,
    actorUserId: input.merchant.userId, siteId: connection.siteId, siteOrigin: connection.siteOrigin, service: connection.service,
    grant: registered.grants, registersStore: registered.registersStore, turnsOn: registered.turnsOn,
    singleOrganization: input.singleOrganization, bootstrapOwner: input.bootstrapOwner,
    preloadedConnection: connection,
  });
  if (!approved.ok) {
    const status = approved.reason === 'owner_unavailable' ? 403
      : approved.reason === 'expired_token' ? 400
      : 409;
    return { ok: false, reason: approved.reason, status };
  }
  return { ok: true, redirect: connection.callbackUri };
}
/** The store's business, when a plugin's Finish setup may join it without the owner's Approve. */
type JoinableStore = { siteId: string; organizationId: string; subject: string; ownerUserId: string; ownerEmail: string | null; businessName: string };
type Joinable =
  | { ok: true; store: JoinableStore }
  | { ok: false; reason: 'owner_approval_required' | 'grant_revoked' | 'connect_commerce_first' | 'owner_unavailable' };

/**
 * Finish setup (store-connect-approve-once-125): once the owner has approved one plugin, the
 * store's other DinkusKit plugins join with their own key and no second Approve. Refused, so
 * the plugin shows the usual Approve link, when DinkusKit.com does not know the store, no
 * plugin of the store is connected, the business is not active and approved, the owner
 * disconnected this plugin or turned its service off (connect-finish-setup-disconnect-137),
 * or an operator cut the service off.
 */
export async function joinableStore(
  db: D1Database,
  siteOrigin: string,
  registered: { service: string; plugin: string | null; registersStore: boolean },
  expectedOrganizationId?: string,
  expectedOwnerUserId?: string,
  requireEstablishedOwner = false,
): Promise<Joinable> {
  type JoinableStoreRow = {
    site_id: string; organization_id: string; authority_subject: string;
    owner_user_id: string; name: string; email: string | null; verified: number | null;
  };
  let store: JoinableStoreRow | null;
  if (expectedOrganizationId) {
    const ownerUserGuard = expectedOwnerUserId ? ' AND o.owner_user_id = ? AND m.user_id = ?' : '';
    const ownerUserArgs = expectedOwnerUserId ? [expectedOwnerUserId, expectedOwnerUserId] : [];
    const activeOrgExists = `EXISTS (
      SELECT 1 FROM dinkuskit_organization o
      JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
      JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
      WHERE o.organization_id = ?${ownerUserGuard}
        AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
        AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
        AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
    )`;
    const orgStateSql = requireEstablishedOwner
      ? activeOrgExists
      : `(NOT EXISTS (SELECT 1 FROM dinkuskit_organization) OR ${activeOrgExists})`;
    const ownerOkStmt = db.prepare(`SELECT (
      ${PASS_SERVICE_OWNER_TABLE_GUARD}
      AND ${NO_FOREIGN_PENDING_SQL}
      AND ${orgStateSql}
    ) AS owner_ok`).bind(expectedOrganizationId, expectedOrganizationId, expectedOrganizationId, ...ownerUserArgs);
    const storeStmt = db.prepare(`SELECT i.site_id, o.organization_id, o.authority_subject, o.owner_user_id, o.name, u.email, u.emailVerified AS verified
      FROM dinkuskit_store_identity i
      JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
      JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
      JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
      LEFT JOIN "user" u ON u.id = o.owner_user_id
      WHERE i.site_origin = ? AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
        AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
        AND o.organization_id = ?${ownerUserGuard} AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
        AND EXISTS (SELECT 1 FROM dinkuskit_plugin_key k WHERE k.site_id = i.site_id)`)
      .bind(siteOrigin, expectedOrganizationId, ...ownerUserArgs);
    let results: [{ results?: { owner_ok?: number }[] }, { results?: JoinableStoreRow[] }];
    try {
      results = await db.batch([ownerOkStmt, storeStmt]) as [
        { results?: { owner_ok?: number }[] },
        { results?: JoinableStoreRow[] },
      ];
    } catch (error) {
      if (isMissingPassServiceOwnerTableError(error)) return { ok: false, reason: 'owner_unavailable' };
      throw error;
    }
    if (Number(results[0]?.results?.[0]?.owner_ok ?? 0) !== 1) {
      return { ok: false, reason: 'owner_unavailable' };
    }
    if (!registered.plugin) return { ok: false, reason: 'owner_approval_required' };
    store = results[1]?.results?.[0] ?? null;
  } else {
    if (!registered.plugin) return { ok: false, reason: 'owner_approval_required' };
    store = await db.prepare(`SELECT i.site_id, o.organization_id, o.authority_subject, o.owner_user_id, o.name, u.email, u.emailVerified AS verified
      FROM dinkuskit_store_identity i
      JOIN dinkuskit_organization o ON o.authority_subject = i.account_subject
      JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
      JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
      LEFT JOIN "user" u ON u.id = o.owner_user_id
      WHERE i.site_origin = ? AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
        AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
        AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%' AND i.account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%'
        AND EXISTS (SELECT 1 FROM dinkuskit_plugin_key k WHERE k.site_id = i.site_id)`)
      .bind(siteOrigin)
      .first<JoinableStoreRow>();
  }
  if (!store) return { ok: false, reason: 'owner_approval_required' };
  if (!registered.registersStore && !await commerceConnected(db, store.site_id)) return { ok: false, reason: 'connect_commerce_first' };
  const [disconnected, grant] = await Promise.all([
    db.prepare('SELECT 1 AS yes FROM dinkuskit_plugin_disconnect WHERE site_id = ? AND plugin = ?').bind(store.site_id, registered.plugin).first(),
    db.prepare('SELECT revoked, revoked_by FROM dinkuskit_service_grant WHERE site_id = ? AND service = ?').bind(store.site_id, registered.service)
      .first<{ revoked: number; revoked_by: string | null }>(),
  ]);
  if (grant?.revoked === 1 && grant.revoked_by === 'operator') return { ok: false, reason: 'grant_revoked' };
  if (disconnected || grant?.revoked === 1) return { ok: false, reason: 'owner_approval_required' };
  return { ok: true, store: {
    siteId: store.site_id, organizationId: store.organization_id, subject: store.authority_subject, ownerUserId: store.owner_user_id,
    ownerEmail: store.email && Number(store.verified) === 1 ? store.email : null, businessName: store.name,
  } };
}

/**
 * POST /api/store-connections/lookup: whether this plugin's page shows Finish setup or Connect.
 * Body: protocol_version 2, client_id, service, site_origin, callback_uri. It names nothing
 * about the business; the plugin learns that only after it has its own key.
 */
export async function lookupStoreConnection(
  db: D1Database,
  body: unknown,
  options: {
    allowExactOrigin?: string;
    extraRegistered?: readonly RegisteredStoreService[];
    disableHostedServices?: readonly StoreService[];
    expectedOrganizationId?: string;
    expectedOwnerUserId?: string;
  } = {},
): Promise<Response> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'invalid_request' });
  const input = body as Record<string, unknown>;
  if (input.protocol_version !== STORE_CONNECTION_PROTOCOL_VERSION) return json(400, { error: 'unsupported_protocol' });
  if (!isClientWithExtra(input.client_id, input.service, options.extraRegistered)) return json(400, { error: 'invalid_client' });
  if (typeof input.site_origin !== 'string' || typeof input.callback_uri !== 'string') return json(400, { error: 'invalid_request' });
  const origin = parseCanonicalSiteOrigin(input.site_origin, options);
  if (!origin.ok) return json(400, { error: origin.reason });
  if (options.allowExactOrigin && origin.origin !== options.allowExactOrigin) return json(400, { error: 'test_origin_not_admitted' });
  const registered = findRegistered(input.client_id, input.service, origin.origin, input.callback_uri, options.extraRegistered, options.disableHostedServices, Boolean(options.expectedOrganizationId));
  if (!registered) return json(400, { error: 'invalid_callback' });
  const joinable = await joinableStore(db, origin.origin, registered, options.expectedOrganizationId, options.expectedOwnerUserId);
  if (!joinable.ok && joinable.reason === 'owner_unavailable') return json(403, { error: 'owner_unavailable' });
  return json(200, { finish_setup: joinable.ok });
}

const PLUGIN_NAMES: Record<string, string> = { commerce: 'Dinkus Commerce', payments: 'Dinkus Payments', ship: 'Dinkus Ship' };

/**
 * POST /api/store-connections/finish: Finish setup. Body is the token exchange's:
 * client_id, connection_id, code_verifier, for a connection this plugin just started.
 * DinkusKit.com runs the same store check as Approve, approves for the business that owns
 * the store, and answers exactly as /api/store-connections/token does. The owner gets an
 * email naming the plugin. 409 owner_approval_required means use the Approve link instead.
 */
export async function finishStoreSetup(input: {
  db: D1Database; body: unknown; jwtPrivateJwk?: string; proofFetch?: ProofFetchFn; noticeEmail?: MerchantEmailBinding; baseUrl: string;
  pass?: PassServiceConfig; extraRegistered?: readonly RegisteredStoreService[]; disableHostedServices?: readonly StoreService[];
  /** When set (e.g. by the self-hosted pass service), Finish setup refuses stores outside this single organization. */
  expectedOrganizationId?: string;
  /** When set (self-hosted pass service), requires this configured owner user ID to remain the active owner. */
  expectedOwnerUserId?: string;
}): Promise<Response> {
  if (!input.proofFetch) return json(503, { error: 'integration_unavailable' });
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) return json(400, { error: 'invalid_request' });
  const body = input.body as Record<string, unknown>;
  if (typeof body.client_id !== 'string' || typeof body.connection_id !== 'string' || typeof body.code_verifier !== 'string') return json(400, { error: 'invalid_request' });
  const connection = await loadStoreConnection(input.db, body.connection_id);
  if (!connection) return json(400, { error: 'invalid_grant' });
  if (connection.protocolVersion !== STORE_CONNECTION_PROTOCOL_VERSION) return json(400, { error: 'unsupported_protocol' });
  if (input.expectedOrganizationId) {
    if (connection.organizationId !== input.expectedOrganizationId) return json(403, { error: 'owner_unavailable' });
  } else if (connection.organizationId?.startsWith(SELF_HOSTED_ORG_PREFIX)) {
    return json(403, { error: 'organization_forbidden' });
  }
  const registered = findRegistered(connection.clientId, connection.service, connection.siteOrigin, connection.callbackUri, input.extraRegistered, input.disableHostedServices, Boolean(input.expectedOrganizationId));
  if (!registered || body.client_id !== connection.clientId) return json(400, { error: 'invalid_client' });
  if (Date.now() >= connection.expiresAt) return json(400, { error: 'expired_token' });
  // The verifier first: only the plugin that started this connection may finish it.
  if (await sha256Base64Url(body.code_verifier) !== connection.codeChallenge) return json(400, { error: 'invalid_grant' });
  if (connection.status !== 'pending') return json(400, { error: 'not_pending' });
  const joinable = await joinableStore(
    input.db, connection.siteOrigin, registered, input.expectedOrganizationId, input.expectedOwnerUserId,
    Boolean(input.expectedOrganizationId),
  );
  if (!joinable.ok) {
    if (joinable.reason === 'owner_unavailable') return json(403, { error: 'owner_unavailable' });
    return json(409, { error: joinable.reason });
  }
  const store = joinable.store;
  if (input.expectedOrganizationId && store.organizationId !== input.expectedOrganizationId) return json(403, { error: 'owner_unavailable' });
  if (input.expectedOwnerUserId && store.ownerUserId !== input.expectedOwnerUserId) return json(403, { error: 'owner_unavailable' });
  if (store.siteId !== connection.siteId) return json(409, { error: 'owner_approval_required' });
  const proof = await input.proofFetch({
    siteOrigin: connection.siteOrigin, connectionId: connection.connectionId, clientId: connection.clientId,
    service: connection.service, callbackUri: connection.callbackUri,
    extraRegistered: input.extraRegistered, disableHostedServices: input.disableHostedServices,
  });
  if (!proof.ok) return json(403, { error: proof.reason });
  const mismatch = compareProofReceipt(proof.receipt, {
    version: 2, connection_id: connection.connectionId, challenge: connection.challenge,
    client_id: connection.clientId, service: connection.service, site_id: connection.siteId, site_origin: connection.siteOrigin,
    callback_uri: connection.callbackUri, code_challenge: connection.codeChallenge, expires_at: connection.expiresAt,
  });
  if (mismatch) return json(403, { error: mismatch });
  if (proof.receipt.expires_at > Date.now() + CONNECTION_MAX_LIFETIME_MS) return json(403, { error: 'proof_expires_too_far' });
  if (registered.grants || input.pass !== undefined || Boolean(input.jwtPrivateJwk?.trim())) {
    const validatedKey = await validateSigningKey(input.jwtPrivateJwk);
    if (!validatedKey.ok) return json(503, { error: validatedKey.reason === 'missing' ? 'signing_key_unavailable' : 'invalid_signing_key' });
  }
  const approved = await approveConnectionAndBind(input.db, {
    connectionId: connection.connectionId, subject: store.subject, organizationId: store.organizationId, actorUserId: store.ownerUserId,
    siteId: connection.siteId, siteOrigin: connection.siteOrigin, service: connection.service,
    grant: registered.grants, registersStore: registered.registersStore, turnsOn: registered.turnsOn, ownerPresent: false,
    singleOrganization: Boolean(input.expectedOrganizationId),
    preloadedConnection: connection,
  });
  if (!approved.ok) {
    if (approved.reason === 'owner_unavailable') return json(403, { error: 'owner_unavailable' });
    if (approved.reason === 'expired_token') return json(400, { error: 'expired_token' });
    // The owner's Disconnect or Revoke won inside the approval write: a connection still waiting
    // can only be approved by the owner now; one the Disconnect denied is over.
    const after = await loadStoreConnection(input.db, connection.connectionId);
    return json(409, { error: after?.status === 'pending' ? 'owner_approval_required' : approved.reason });
  }
  const answer = await exchangeStoreConnectionToken({
    db: input.db, body, jwtPrivateJwk: input.jwtPrivateJwk, proofFetch: input.proofFetch, pass: input.pass,
    extraRegistered: input.extraRegistered, disableHostedServices: input.disableHostedServices,
    expectedOrganizationId: input.expectedOrganizationId,
    expectedOwnerUserId: input.expectedOwnerUserId,
  });
  // Refused after the approval, like Commerce disconnected in between: undo it, or it could be picked up later without the owner's notice.
  if (!answer.ok) await endRefusedFinish(input.db, { connectionId: connection.connectionId, siteId: connection.siteId, service: connection.service, madeGrant: approved.madeGrant === true });
  if (answer.ok && store.ownerEmail && input.noticeEmail) {
    const name = PLUGIN_NAMES[registered.plugin!] ?? registered.plugin!;
    const stores = `${input.baseUrl.replace(/\/$/, '')}/account/sites`;
    // Best effort: the plugin already has its key, and Your stores lists it either way.
    await input.noticeEmail.send({
      to: store.ownerEmail,
      from: { email: 'accounts@dinkuskit.com', name: 'DinkusKit' },
      subject: `${name} joined your store on DinkusKit`,
      text: `${name} joined ${connection.siteOrigin}, which ${store.businessName} already connected to DinkusKit.\n`
        + `If you didn't expect this, open Your stores and press Disconnect for ${name}:\n${stores}\n`,
    }).catch(() => undefined);
  }
  return answer;
}

export function connectionPreview(connection: StoreConnection) {
  return { protocolVersion: connection.protocolVersion, connectionId: connection.connectionId, service: connection.service, siteId: connection.siteId, siteOrigin: connection.siteOrigin, expiresAt: connection.expiresAt, status: connection.status, issuer: ACCOUNT_ISSUER, identityNote: 'This canonical site identity is shared across independently consented services.' };
}
export { TOKEN_TTL_MAX_SECONDS };
