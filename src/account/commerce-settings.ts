import { shipRecipient, shipDestination, type ShipSandboxRegistration } from './ship-recipient.ts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { COMMERCE_SETTINGS_PASS, STORE_PASS_SERVICES } from './config.ts';
import { HOSTED_PASS_CONFIG, type PassServiceConfig } from './pass-config.ts';
import { prepareServiceAccess } from './jwt.ts';
import {
  hasForeignPendingConnections, isMissingPassServiceOwnerTableError, listPublicJwks, matchesPassServiceOwner,
  NO_FOREIGN_PENDING_SQL, PASS_SERVICE_OWNER_TABLE_GUARD, persistPublicJwk,
  SELF_HOSTED_BUSINESS_PREFIX, SELF_HOSTED_ORG_PREFIX,
} from './store.ts';
import { STORE_ACTIVE } from './store-passes.ts';

/**
 * The checkout settings Set up Commerce gives the owner to paste into Commerce's
 * installedCheckout setting. The shape is Commerce's registry-checkout/v1 schema,
 * which refuses any missing, extra or malformed key.
 */
export const CHECKOUT_SETTINGS_SCHEMA = 'dinkuskit.commerce.registry-checkout/v1';
export const CHECKOUT_PRICING_SCHEMA = 'dinkuskit.commerce.checkout-pricing/v1';
const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_BYTES = 16_384;
const now = () => Math.floor(Date.now() / 1000);
const audience = (service: 'payments' | 'coupons' | 'ship') => STORE_PASS_SERVICES.find(s => s.service === service)!.audience;

/** freeOverMinor: flat only, the goods amount at which shipping is free; null for none (checkout-free-shipping-over-20261027). */
export type CommerceChoices = { shippingMode: 'free' | 'flat'; shippingMinor: number; freeOverMinor?: number | null; live: boolean };
export type CommerceSettings = CommerceChoices & { shippingRevision: number };

export async function loadCommerceSettings(db: D1Database, siteId: string): Promise<CommerceSettings | null> {
  const row = await db.prepare('SELECT shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live FROM dinkuskit_commerce_settings WHERE site_id = ?')
    .bind(siteId).first<{ shipping_mode: 'free' | 'flat'; shipping_minor: number; shipping_free_over_minor: number | null; shipping_revision: number; live: number }>();
  return row ? {
    shippingMode: row.shipping_mode, shippingMinor: Number(row.shipping_minor),
    freeOverMinor: row.shipping_free_over_minor === null ? null : Number(row.shipping_free_over_minor),
    shippingRevision: Number(row.shipping_revision), live: Number(row.live) === 1,
  } : null;
}

export type SaveCommerceSettingsResult =
  | { ok: true; settings: CommerceSettings }
  | { ok: false; reason: 'owner_unavailable' | 'settings_missing' | 'forbidden' };

/**
 * Self-hosted checkout settings save with atomic single-organization owner diagnosis:
 * missing-marker exceptions and owner/isolation failures inside the write batch return
 * 'owner_unavailable' directly so concurrent marker recovery cannot convert them to 'forbidden'.
 * Partial-section saves ('shipping' or 'payments') are UPDATE-only so a disappeared settings row
 * can never be recreated via INSERT with a stale value for the unsubmitted section.
 */
export async function saveOwnedCommerceSettings(db: D1Database, input: {
  subject: string; siteId: string; organizationId: string; actorUserId: string; choices: CommerceChoices;
  section?: 'shipping' | 'payments';
}): Promise<SaveCommerceSettingsResult> {
  const { shippingMode, live } = input.choices;
  const shippingMinor = shippingMode === 'free' ? 0 : input.choices.shippingMinor;
  const freeOverMinor = shippingMode === 'free' ? null : input.choices.freeOverMinor ?? null;
  if ((shippingMode !== 'free' && shippingMode !== 'flat') || !Number.isSafeInteger(shippingMinor) || shippingMinor < 0 || shippingMinor > 100_000_00) {
    return { ok: false, reason: 'forbidden' };
  }
  if (freeOverMinor !== null && (!Number.isSafeInteger(freeOverMinor) || freeOverMinor < 1 || freeOverMinor > 100_000_00)) {
    return { ok: false, reason: 'forbidden' };
  }
  const singleOrgGuard = ` AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`;
  const authWhere = `EXISTS (SELECT 1 FROM dinkuskit_store_identity i WHERE i.site_id = ? AND i.account_subject = ?)
    AND EXISTS (SELECT 1 FROM dinkuskit_membership m JOIN dinkuskit_account a ON a.user_id = m.user_id
      JOIN dinkuskit_organization o ON o.organization_id = m.organization_id
      JOIN dinkuskit_user_selection s ON s.user_id = m.user_id AND s.organization_id = m.organization_id
      WHERE m.organization_id = ? AND m.user_id = ? AND o.owner_user_id = ? AND m.role = 'owner' AND m.status = 'active'
        AND a.disabled = 0 AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted') AND o.authority_subject = ?${singleOrgGuard})`;
  const authArgs = [
    input.siteId, input.subject,
    input.organizationId, input.actorUserId, input.actorUserId, input.subject,
    input.organizationId, input.organizationId,
  ];
  type SettingsRow = {
    shipping_mode: 'free' | 'flat';
    shipping_minor: number;
    shipping_free_over_minor: number | null;
    shipping_revision: number;
    live: number;
  };
  let results: [
    { meta?: { changes?: number } },
    { results?: { reason?: 'owner_unavailable' | 'settings_missing' | 'forbidden' }[] },
    { results?: SettingsRow[] },
  ];
  try {
    const writeStmt = input.section === 'shipping'
      ? db.prepare(`UPDATE dinkuskit_commerce_settings
          SET shipping_revision = shipping_revision
                + (shipping_mode IS NOT ? OR shipping_minor IS NOT ? OR shipping_free_over_minor IS NOT ?),
              shipping_mode = ?, shipping_minor = ?, shipping_free_over_minor = ?,
              updated_by_user_id = ?, updated_at = ?
          WHERE site_id = ? AND ${authWhere}`)
          .bind(
            shippingMode, shippingMinor, freeOverMinor,
            shippingMode, shippingMinor, freeOverMinor,
            input.actorUserId, now(),
            input.siteId,
            ...authArgs,
          )
      : input.section === 'payments'
        ? db.prepare(`UPDATE dinkuskit_commerce_settings
            SET live = ?, updated_by_user_id = ?, updated_at = ?
            WHERE site_id = ? AND ${authWhere}`)
            .bind(live ? 1 : 0, input.actorUserId, now(), input.siteId, ...authArgs)
        : db.prepare(`INSERT INTO dinkuskit_commerce_settings
            (site_id, shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live, updated_by_user_id, updated_at)
          SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${authWhere}
          ON CONFLICT(site_id) DO UPDATE SET
            shipping_revision = dinkuskit_commerce_settings.shipping_revision
              + (dinkuskit_commerce_settings.shipping_mode IS NOT excluded.shipping_mode OR dinkuskit_commerce_settings.shipping_minor IS NOT excluded.shipping_minor
                OR dinkuskit_commerce_settings.shipping_free_over_minor IS NOT excluded.shipping_free_over_minor),
            shipping_mode = excluded.shipping_mode, shipping_minor = excluded.shipping_minor,
            shipping_free_over_minor = excluded.shipping_free_over_minor,
            live = excluded.live,
            updated_by_user_id = excluded.updated_by_user_id, updated_at = excluded.updated_at`)
            .bind(input.siteId, shippingMode, shippingMinor, freeOverMinor, live ? 1 : 0, input.actorUserId, now(), ...authArgs);
    const diagStmt = db.prepare(`SELECT CASE
      WHEN NOT (
        ${PASS_SERVICE_OWNER_TABLE_GUARD}
        AND ${NO_FOREIGN_PENDING_SQL}
        AND EXISTS (
          SELECT 1 FROM dinkuskit_organization o
          WHERE o.organization_id = ? AND o.owner_user_id = ?
            AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
        )
      ) THEN 'owner_unavailable'
      WHEN ? = 1 AND NOT EXISTS (SELECT 1 FROM dinkuskit_commerce_settings WHERE site_id = ?) THEN 'settings_missing'
      ELSE 'forbidden'
    END AS reason`)
      .bind(input.organizationId, input.organizationId, input.organizationId, input.actorUserId, input.section ? 1 : 0, input.siteId);
    const readBackStmt = db.prepare(
      'SELECT shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live FROM dinkuskit_commerce_settings WHERE site_id = ?',
    ).bind(input.siteId);
    results = await db.batch([writeStmt, diagStmt, readBackStmt]) as [
      { meta?: { changes?: number } },
      { results?: { reason?: 'owner_unavailable' | 'settings_missing' | 'forbidden' }[] },
      { results?: SettingsRow[] },
    ];
  } catch (error) {
    if (isMissingPassServiceOwnerTableError(error)) return { ok: false, reason: 'owner_unavailable' };
    throw error;
  }
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    const reason = results[1]?.results?.[0]?.reason;
    return { ok: false, reason: reason === 'owner_unavailable' || reason === 'settings_missing' ? reason : 'forbidden' };
  }
  const row = results[2]?.results?.[0];
  if (!row) return { ok: false, reason: 'forbidden' };
  return {
    ok: true,
    settings: {
      shippingMode: row.shipping_mode,
      shippingMinor: Number(row.shipping_minor),
      freeOverMinor: row.shipping_free_over_minor === null ? null : Number(row.shipping_free_over_minor),
      shippingRevision: Number(row.shipping_revision),
      live: Number(row.live) === 1,
    },
  };
}

/**
 * Saves the owner's choices for a store. The shipping revision goes up only when the
 * charge or its free-shipping amount changes. Returns null unless the actor is the active owner of the store's business.
 */
export async function saveCommerceSettings(db: D1Database, input: {
  subject: string; siteId: string; organizationId: string; actorUserId: string; choices: CommerceChoices;
  section?: 'shipping' | 'payments';
  /** When true (self-hosted pass service), atomically requires dinkuskit_organization to hold only this single organization. */
  singleOrganization?: boolean;
}): Promise<CommerceSettings | null> {
  if (input.singleOrganization) {
    const outcome = await saveOwnedCommerceSettings(db, input);
    return outcome.ok ? outcome.settings : null;
  }
  const { shippingMode, live } = input.choices;
  const shippingMinor = shippingMode === 'free' ? 0 : input.choices.shippingMinor;
  const freeOverMinor = shippingMode === 'free' ? null : input.choices.freeOverMinor ?? null;
  if ((shippingMode !== 'free' && shippingMode !== 'flat') || !Number.isSafeInteger(shippingMinor) || shippingMinor < 0 || shippingMinor > 100_000_00) return null;
  if (freeOverMinor !== null && (!Number.isSafeInteger(freeOverMinor) || freeOverMinor < 1 || freeOverMinor > 100_000_00)) return null;
  // Update only the submitted half, atomically: two tabs saved concurrently cannot
  // overwrite each other's current values with an earlier read or hidden field.
  const shippingUpdate = input.section === 'payments' ? '' : `
      shipping_revision = dinkuskit_commerce_settings.shipping_revision
        + (dinkuskit_commerce_settings.shipping_mode IS NOT excluded.shipping_mode OR dinkuskit_commerce_settings.shipping_minor IS NOT excluded.shipping_minor
          OR dinkuskit_commerce_settings.shipping_free_over_minor IS NOT excluded.shipping_free_over_minor),
      shipping_mode = excluded.shipping_mode, shipping_minor = excluded.shipping_minor,
      shipping_free_over_minor = excluded.shipping_free_over_minor,`;
  const paymentsUpdate = input.section === 'shipping' ? '' : 'live = excluded.live,';
  const result = await db.prepare(`INSERT INTO dinkuskit_commerce_settings
      (site_id, shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live, updated_by_user_id, updated_at)
    SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM dinkuskit_store_identity i WHERE i.site_id = ? AND i.account_subject = ?)
      AND EXISTS (SELECT 1 FROM dinkuskit_membership m JOIN dinkuskit_account a ON a.user_id = m.user_id
        JOIN dinkuskit_organization o ON o.organization_id = m.organization_id
        JOIN dinkuskit_user_selection s ON s.user_id = m.user_id AND s.organization_id = m.organization_id
        WHERE m.organization_id = ? AND m.user_id = ? AND o.owner_user_id = ? AND m.role = 'owner' AND m.status = 'active'
          AND a.disabled = 0 AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted') AND o.authority_subject = ?)
    ON CONFLICT(site_id) DO UPDATE SET
      ${shippingUpdate}
      ${paymentsUpdate}
      updated_by_user_id = excluded.updated_by_user_id, updated_at = excluded.updated_at`)
    .bind(input.siteId, shippingMode, shippingMinor, freeOverMinor, live ? 1 : 0, input.actorUserId, now(),
      input.siteId, input.subject, input.organizationId, input.actorUserId, input.actorUserId, input.subject)
    .run() as { meta?: { changes?: number } };
  if ((result.meta?.changes ?? 0) === 0) return null;
  return loadCommerceSettings(db, input.siteId);
}

export type PaymentsBinding =
  | { providerId: 'stripe'; bindingRef: string; stripeAccountId: string; ready: boolean }
  | { providerId: 'authorize_net'; bindingRef: string; ready: boolean };
export type PaymentsStatusFetch = (input: { url: string; token: string; siteId: string }) => Promise<{ status: number; body: unknown }>;
export type PaymentsBindingResult =
  | { ok: true; binding: PaymentsBinding }
  | { ok: false; reason: 'payments_not_connected' | 'payments_not_set_up' | 'payments_unreachable' | 'signing_unavailable' | 'owner_unavailable' };

/** Reads the store's Payments account from Payments' own status, with a payments:admin pass this site signs. */
async function fetchPaymentsStatus(input: { url: string; token: string; siteId: string }): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
  try {
    const response = await fetch(input.url, {
      method: 'GET', redirect: 'manual', signal: controller.signal,
      headers: { authorization: `Bearer ${input.token}`, 'x-dinkus-site': input.siteId, accept: 'application/json' },
    });
    const text = await response.text();
    if (text.length > STATUS_MAX_BYTES) throw new Error('payments_status_too_large');
    return { status: response.status, body: JSON.parse(text) };
  } finally {
    clearTimeout(timer);
  }
}

export async function readPaymentsBinding(input: {
  db: D1Database; subject: string; siteId: string; privateJwkJson?: string; fetchStatus?: PaymentsStatusFetch;
  pass?: PassServiceConfig;
  /** When set (self-hosted pass service), atomically verifies single-org ownership before signing a payments:admin pass. */
  expectedOrganizationId?: string;
  /** When set (self-hosted pass service), atomically requires this configured owner user ID to remain the active owner. */
  expectedOwnerUserId?: string;
}): Promise<PaymentsBindingResult> {
  if (input.expectedOrganizationId) {
    let grant: { revoked: number; org_valid: number } | null;
    try {
      grant = await input.db.prepare(`SELECT g.revoked,
          EXISTS (
            SELECT 1 FROM dinkuskit_organization o
            JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
            JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
            WHERE o.organization_id = ? AND o.authority_subject = i.account_subject
              ${input.expectedOwnerUserId ? 'AND o.owner_user_id = ? AND m.user_id = ?' : ''}
              AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
              AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active'
              AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
              AND ${PASS_SERVICE_OWNER_TABLE_GUARD}
              AND ${NO_FOREIGN_PENDING_SQL}
          ) AS org_valid
        FROM dinkuskit_service_grant g JOIN dinkuskit_store_identity i ON i.site_id = g.site_id
        WHERE g.site_id = ? AND g.service = 'payments' AND i.account_subject = ?`)
        .bind(
          input.expectedOrganizationId,
          ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId, input.expectedOwnerUserId] : []),
          input.expectedOrganizationId, input.expectedOrganizationId, input.siteId, input.subject,
        )
        .first<{ revoked: number; org_valid: number }>();
    } catch (error) {
      if (isMissingPassServiceOwnerTableError(error)) return { ok: false, reason: 'owner_unavailable' };
      throw error;
    }
    if (!grant) return { ok: false, reason: 'payments_not_connected' };
    if (Number(grant.org_valid) !== 1) return { ok: false, reason: 'owner_unavailable' };
    if (grant.revoked !== 0) return { ok: false, reason: 'payments_not_connected' };
  } else {
    const grant = await input.db.prepare(`SELECT g.revoked FROM dinkuskit_service_grant g JOIN dinkuskit_store_identity i ON i.site_id = g.site_id
      WHERE g.site_id = ? AND g.service = 'payments' AND i.account_subject = ?`).bind(input.siteId, input.subject).first<{ revoked: number }>();
    if (!grant || grant.revoked !== 0) return { ok: false, reason: 'payments_not_connected' };
  }
  const issued = await prepareServiceAccess({ subject: input.subject, siteId: input.siteId, service: 'payments', privateJwkJson: input.privateJwkJson, backdateSeconds: 2, pass: input.pass });
  if (!issued.ok) return { ok: false, reason: 'signing_unavailable' };
  if (!input.pass) await persistPublicJwk(input.db, issued.kid, issued.publicJwk);
  let answer: { status: number; body: unknown };
  try {
    answer = await (input.fetchStatus ?? fetchPaymentsStatus)({ url: `${(input.pass ?? HOSTED_PASS_CONFIG).paymentsOrigin}/v1/status`, token: issued.token, siteId: input.siteId });
  } catch {
    return { ok: false, reason: 'payments_unreachable' };
  }
  if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') return { ok: false, reason: 'payments_unreachable' };
  const status = answer.body as Record<string, unknown>;
  const evidence = status.connectionEvidence as Record<string, unknown> | undefined;
  const bindingRef = status.bindingRef;
  if (typeof bindingRef !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(bindingRef) || !evidence || typeof evidence !== 'object') {
    return { ok: false, reason: 'payments_not_set_up' };
  }
  const ready = status.state === 'ready';
  if (evidence.provider === 'stripe' && typeof evidence.accountRef === 'string' && /^acct_[A-Za-z0-9]{1,200}$/.test(evidence.accountRef)) {
    return { ok: true, binding: { providerId: 'stripe', bindingRef, stripeAccountId: evidence.accountRef, ready } };
  }
  if (evidence.provider === 'authorize_net') return { ok: true, binding: { providerId: 'authorize_net', bindingRef, ready } };
  return { ok: false, reason: 'payments_not_set_up' };
}

/**
 * The exact JSON text for Commerce's installedCheckout setting. Coupons and Ship appear only while on.
 * A free-shipping amount appears only for a Commerce that asked for it (freeOver), since an older
 * Commerce refuses settings with a key it does not know.
 */
export function checkoutSettingsJson(input: {
  siteId: string; siteOrigin: string; binding: PaymentsBinding; settings: CommerceSettings; coupons: boolean; ship: boolean; registration?: ShipSandboxRegistration;
  freeOver?: boolean;
  pass?: PassServiceConfig;
}): string {
  const { binding, settings } = input;
  const configured = input.pass ?? HOSTED_PASS_CONFIG;
  const selfHosted = input.pass !== undefined
    && (input.pass.shipOrigin !== HOSTED_PASS_CONFIG.shipOrigin || input.pass.issuer !== HOSTED_PASS_CONFIG.issuer);
  const recipient = selfHosted ? null : shipRecipient(input.siteId, input.registration);
  if (recipient && settings.live) throw new Error('ship_test_required');
  const value = {
    schema: CHECKOUT_SETTINGS_SCHEMA,
    enabled: true,
    commerceOrigin: input.siteOrigin,
    siteId: input.siteId,
    issuer: configured.issuer,
    paymentsOrigin: configured.paymentsOrigin,
    audience: audience('payments'),
    bindingRef: binding.bindingRef,
    providerId: binding.providerId,
    ...(binding.providerId === 'stripe' ? { stripeAccountId: binding.stripeAccountId } : {}),
    mode: settings.live ? 'live' : 'test',
    pricingSchema: CHECKOUT_PRICING_SCHEMA,
    shipping: {
      configurationId: `shipping-${input.siteId}`,
      revision: settings.shippingRevision,
      mode: settings.shippingMode,
      ...(settings.shippingMode === 'flat' ? { amount: { currency: 'USD', minor: String(settings.shippingMinor) } } : {}),
      ...(input.freeOver && settings.shippingMode === 'flat' && settings.freeOverMinor ? { freeOver: { currency: 'USD', minor: String(settings.freeOverMinor) } } : {}),
    },
    ...(input.coupons ? { coupons: { origin: configured.couponsOrigin, audience: audience('coupons') } } : {}),
    ...(input.ship ? { ship: shipDestination(recipient, configured.shipOrigin) } : {}),
  };
  return JSON.stringify(value, null, 2);
}

/** Parses a dollar amount such as "5" or "5.00" into cents; null if it is not a plain amount. */
export function dollarsToMinor(text: string): number | null {
  const match = /^\s*\$?(\d{1,6})(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '0').padEnd(2, '0'));
}

function answer(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/**
 * GET /api/commerce-settings: the checkout settings Commerce used to have pasted, read by
 * Commerce itself with a 5-minute commerce:settings pass from its own store key
 * (store-connect-checkout-settings-083). The answer is the same registry-checkout/v1 JSON,
 * so Commerce checks it exactly as it checked a paste, including that it names its own site.
 */
export async function serveCommerceSettings(input: {
  db: D1Database; authorization: string | null; privateJwkJson?: string; registration?: ShipSandboxRegistration; fetchStatus?: PaymentsStatusFetch;
  /** Commerce 0.7.0 and later ask with ?shipping=free-over. */
  freeOver?: boolean;
  pass?: PassServiceConfig;
  /** When provided, verifies passes strictly against this active key set instead of all persisted JWKS rows. */
  jwks?: { keys: JsonWebKey[] };
  /** When set (self-hosted pass service), enforces single-organization authority in SQL. */
  expectedSubject?: string;
  expectedOrganizationId?: string;
  expectedOwnerUserId?: string;
}): Promise<Response> {
  const refuse = (status: number, error: string) => answer(status, JSON.stringify({ error }));
  const token = input.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return refuse(401, 'invalid_pass');
  let siteId: string, subject: string;
  try {
    const jwks = input.jwks ?? await listPublicJwks(input.db);
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks as Parameters<typeof createLocalJWKSet>[0]), {
      issuer: input.pass?.issuer ?? HOSTED_PASS_CONFIG.issuer, audience: COMMERCE_SETTINGS_PASS.audience, algorithms: ['ES256'], requiredClaims: ['exp', 'iat', 'sub'],
    });
    if (typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(COMMERCE_SETTINGS_PASS.scope) || typeof payload.site_id !== 'string') throw new Error('scope');
    siteId = payload.site_id;
    subject = payload.sub!;
  } catch {
    return refuse(401, 'invalid_pass');
  }
  if (input.expectedSubject && subject !== input.expectedSubject) return refuse(403, 'owner_unavailable');
  // Atomically read store active state, commerce settings, and all service grants before AND after
  // /v1/status so a concurrent save (Live -> Test) + Payments binding change can never be spliced together.
  const selfHostedOrgValid = `EXISTS (SELECT 1 FROM dinkuskit_organization o WHERE o.organization_id = ?${input.expectedOwnerUserId ? ' AND o.owner_user_id = ?' : ''} AND o.authority_subject = i.account_subject AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1) AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`;
  const hostedOrgFence = ` AND i.account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%' AND NOT EXISTS (SELECT 1 FROM dinkuskit_organization o WHERE o.authority_subject = i.account_subject AND o.organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%')`;
  type CheckoutSnapshotRow = {
    site_origin: string; active: number; org_valid: number;
    shipping_mode: 'free' | 'flat' | null; shipping_minor: number | null;
    shipping_free_over_minor: number | null; shipping_revision: number | null; live: number | null;
    updated_at: number | null;
    payments_granted_at: number | null; payments_key_hash: string | null;
    coupons_on: number; ship_on: number;
  };
  type SnapshotReadResult =
    | { ok: true; row: CheckoutSnapshotRow | null }
    | { ok: false; reason: 'owner_unavailable' };
  const readSnapshot = async (): Promise<SnapshotReadResult> => {
    try {
      const row = await input.db.prepare(`SELECT i.site_origin, ${STORE_ACTIVE} AS active,
          ${input.expectedOrganizationId ? `(${selfHostedOrgValid})` : '1'} AS org_valid,
          s.shipping_mode, s.shipping_minor, s.shipping_free_over_minor, s.shipping_revision, s.live, s.updated_at,
          (SELECT g.granted_at FROM dinkuskit_service_grant g WHERE g.site_id = i.site_id AND g.service = 'payments' AND g.revoked = 0) AS payments_granted_at,
          (SELECT k.key_hash FROM dinkuskit_plugin_key k WHERE k.site_id = i.site_id AND k.plugin = 'payments') AS payments_key_hash,
          EXISTS (SELECT 1 FROM dinkuskit_service_grant g WHERE g.site_id = i.site_id AND g.service = 'coupons' AND g.revoked = 0) AS coupons_on,
          EXISTS (SELECT 1 FROM dinkuskit_service_grant g WHERE g.site_id = i.site_id AND g.service = 'ship' AND g.revoked = 0) AS ship_on
        FROM dinkuskit_store_identity i
        LEFT JOIN dinkuskit_commerce_settings s ON s.site_id = i.site_id
        WHERE i.site_id = ? AND i.account_subject = ?${input.expectedOrganizationId ? '' : hostedOrgFence}`)
        .bind(
          ...(input.expectedOrganizationId
            ? [
              input.expectedOrganizationId,
              ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId] : []),
              input.expectedOrganizationId,
              input.expectedOrganizationId,
            ]
            : []),
          siteId,
          subject,
        )
        .first<CheckoutSnapshotRow>();
      return { ok: true, row };
    } catch (error) {
      if (input.expectedOrganizationId && isMissingPassServiceOwnerTableError(error)) {
        return { ok: false, reason: 'owner_unavailable' };
      }
      throw error;
    }
  };
  const validateSnapshot = async (result: SnapshotReadResult): Promise<Response | null> => {
    if (!result.ok) return refuse(403, 'owner_unavailable');
    const snapshot = result.row;
    if (!snapshot) {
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
          return refuse(403, 'owner_unavailable');
        }
      }
      return refuse(401, 'invalid_pass');
    }
    if (input.expectedOrganizationId && Number(snapshot.org_valid) !== 1) return refuse(403, 'owner_unavailable');
    if (Number(snapshot.active) !== 1) return refuse(403, 'store_suspended');
    if (snapshot.shipping_mode === null || snapshot.shipping_minor === null || snapshot.shipping_revision === null || snapshot.live === null) {
      return refuse(409, 'commerce_not_set_up');
    }
    if (snapshot.payments_granted_at === null) return refuse(409, 'payments_not_connected');
    return null;
  };
  const sameSnapshot = (a: CheckoutSnapshotRow, b: CheckoutSnapshotRow): boolean =>
    a.site_origin === b.site_origin
    && a.shipping_mode === b.shipping_mode
    && Number(a.shipping_minor) === Number(b.shipping_minor)
    && (a.shipping_free_over_minor === null ? null : Number(a.shipping_free_over_minor))
      === (b.shipping_free_over_minor === null ? null : Number(b.shipping_free_over_minor))
    && Number(a.shipping_revision) === Number(b.shipping_revision)
    && Number(a.live) === Number(b.live)
    && Number(a.updated_at) === Number(b.updated_at)
    && Number(a.payments_granted_at) === Number(b.payments_granted_at)
    && a.payments_key_hash === b.payments_key_hash
    && Number(a.coupons_on) === Number(b.coupons_on)
    && Number(a.ship_on) === Number(b.ship_on);

  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await readSnapshot();
    const beforeRefusal = await validateSnapshot(before);
    if (beforeRefusal) return beforeRefusal;
    const payments = await readPaymentsBinding({
      db: input.db, subject, siteId, privateJwkJson: input.privateJwkJson, fetchStatus: input.fetchStatus, pass: input.pass,
      expectedOrganizationId: input.expectedOrganizationId, expectedOwnerUserId: input.expectedOwnerUserId,
    });
    if (!payments.ok) {
      if (payments.reason === 'owner_unavailable') return refuse(403, 'owner_unavailable');
      return refuse(payments.reason === 'signing_unavailable' || payments.reason === 'payments_unreachable' ? 503 : 409, payments.reason);
    }
    const after = await readSnapshot();
    const afterRefusal = await validateSnapshot(after);
    if (afterRefusal) return afterRefusal;
    const beforeRow = before.ok ? before.row! : null;
    const afterRow = after.ok ? after.row! : null;
    if (!beforeRow || !afterRow || !sameSnapshot(beforeRow, afterRow)) continue;
    const settings: CommerceSettings = {
      shippingMode: afterRow.shipping_mode!,
      shippingMinor: Number(afterRow.shipping_minor),
      freeOverMinor: afterRow.shipping_free_over_minor === null ? null : Number(afterRow.shipping_free_over_minor),
      shippingRevision: Number(afterRow.shipping_revision),
      live: Number(afterRow.live) === 1,
    };
    try {
      return answer(200, checkoutSettingsJson({
        registration: input.registration, siteId, siteOrigin: afterRow.site_origin, binding: payments.binding, settings,
        coupons: Number(afterRow.coupons_on) === 1, ship: Number(afterRow.ship_on) === 1, freeOver: input.freeOver, pass: input.pass,
      }));
    } catch {
      return refuse(409, 'ship_test_required');
    }
  }
  return refuse(409, 'checkout_settings_changed');
}
