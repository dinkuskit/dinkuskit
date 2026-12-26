import { ACCOUNT_ISSUER } from './config.ts';
import { canonicalAccountId } from './identity.ts';

export type MerchantAccountRow = { userId: string; subject: string; disabled: boolean; accountId: string };
export type SiteBinding = {
  siteId: string; siteOrigin: string; accountSubject: string; service: string;
  revoked: boolean; grantedAt: number; revokedAt: number | null;
  /** 'owner' or 'operator_restored': Connect may grant again. 'operator': refused until restored. */
  revokedBy: string | null;
};
export type StoreConnection = {
  connectionId: string; protocolVersion: number; clientId: string; service: string;
  siteId: string; siteOrigin: string; callbackUri: string; codeChallenge: string;
  challenge: string; expiresAt: number; intervalSeconds: number; status: string;
  accountSubject: string | null; consentedAt: number | null; redeemedAt: number | null;
  createdAt: number; organizationId?: string | null;
};
export type BootstrapOwnerInput = {
  userId: string;
  email: string;
  personSubject: string;
  businessSubject: string;
  organizationId: string;
  organizationName: string;
};
export const SELF_HOSTED_ORG_PREFIX = 'pass-owner-org-';
export const SELF_HOSTED_BUSINESS_PREFIX = 'pass-owner-business-';
/** Maximum concurrent live pending Connect rows per self-hosted issuer (bounds D1 storage & NO_FOREIGN_PENDING_SQL index scan). */
export const MAX_SELF_HOSTED_PENDING_CONNECTIONS = 64;
/** Maximum concurrent live pending Connect rows for one (site_origin, client_id) installation (3 plugins x 16 = 48 < 64, no plugin starves another and live rows are never evicted). */
export const MAX_SELF_HOSTED_PENDING_PER_INSTALLATION = 16;
/** Maximum concurrent live pending Connect rows across all unregistered site origins (reserving headroom for configured/registered stores). */
export const MAX_SELF_HOSTED_PENDING_UNREGISTERED = 16;
/** Exact integer Unix milliseconds from SQLite's live clock (avoids Julian-day float rounding). */
export const SQLITE_NOW_MS = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";
export const NO_FOREIGN_PENDING_SQL = `NOT EXISTS (
  SELECT 1 FROM dinkuskit_store_connection f
  WHERE f.status = 'pending' AND f.expires_at > ${SQLITE_NOW_MS}
    AND (f.organization_id IS NULL OR f.organization_id <> ?)
)`;
export const PASS_SERVICE_OWNER_TABLE_GUARD = `EXISTS (
  SELECT 1 FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'dinkuskit_pass_service_owner'
) AND EXISTS (
  SELECT 1 FROM dinkuskit_pass_service_owner WHERE singleton = 1 AND organization_id = ?
) AND (SELECT COUNT(*) FROM dinkuskit_pass_service_owner) = 1`;
const nowSeconds = () => Math.floor(Date.now() / 1000);

export function isMissingPassServiceOwnerTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*dinkuskit_pass_service_owner/i.test(message);
}

export async function matchesPassServiceOwner(db: D1Database, organizationId: string): Promise<boolean> {
  try {
    const owners = await db
      .prepare(`SELECT singleton, organization_id FROM dinkuskit_pass_service_owner
        WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'dinkuskit_pass_service_owner')
        LIMIT 2`)
      .all<{ singleton: number; organization_id: string }>();
    const rows = owners.results ?? [];
    return rows.length === 1 && rows[0]!.singleton === 1 && rows[0]!.organization_id === organizationId;
  } catch {
    return false;
  }
}

/**
 * Checks via the (status, expires_at) index whether any live pending connection belongs to
 * hosted DinkusKit (organization_id IS NULL) or another self-hosted issuer.
 */
export async function hasForeignPendingConnections(db: D1Database, organizationId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS foreign_row FROM dinkuskit_store_connection
    WHERE status = 'pending' AND expires_at > ${SQLITE_NOW_MS}
      AND (organization_id IS NULL OR organization_id <> ?)
    LIMIT 1`).bind(organizationId).first<{ foreign_row: number }>();
  return Boolean(row);
}

export async function ensureMerchantSubject(db: D1Database, userId: string): Promise<MerchantAccountRow> {
  const existing = await loadMerchantAccountByUserId(db, userId);
  if (existing) return existing;
  const subject = crypto.randomUUID(), now = nowSeconds();
  await db.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)')
    .bind(userId, subject, now, now).run();
  return { userId, subject, disabled: false, accountId: canonicalAccountId(ACCOUNT_ISSUER, subject) };
}
export async function loadMerchantAccountByUserId(db: D1Database, userId: string): Promise<MerchantAccountRow | null> {
  const row = await db.prepare('SELECT user_id, subject, disabled FROM dinkuskit_account WHERE user_id = ?')
    .bind(userId).first<{ user_id: string; subject: string; disabled: number }>();
  return row ? { userId: row.user_id, subject: row.subject, disabled: row.disabled === 1, accountId: canonicalAccountId(ACCOUNT_ISSUER, row.subject) } : null;
}
export async function loadMerchantAccountBySubject(db: D1Database, subject: string): Promise<MerchantAccountRow | null> {
  const row = await db.prepare(`SELECT o.owner_user_id AS user_id, o.authority_subject AS subject, a.disabled
    FROM dinkuskit_organization o JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
    JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
    WHERE o.authority_subject = ? AND o.status = 'active' AND o.admission_status <> 'pending_operator'
      AND m.role = 'owner' AND m.status = 'active'`).bind(subject)
    .first<{ user_id: string; subject: string; disabled: number }>();
  return row ? { userId: row.user_id, subject: row.subject, disabled: row.disabled === 1, accountId: canonicalAccountId(ACCOUNT_ISSUER, row.subject) } : null;
}
export async function isMerchantDisabled(db: D1Database, userId: string): Promise<boolean> {
  const row = await loadMerchantAccountByUserId(db, userId); return !row || row.disabled;
}
export async function disableMerchantAccount(db: D1Database, userId: string): Promise<void> {
  const now = nowSeconds();
  await db.batch([
    db.prepare('UPDATE dinkuskit_account SET disabled = 1, updated_at = ? WHERE user_id = ?').bind(now, userId),
    db.prepare('DELETE FROM session WHERE userId = ?').bind(userId),
  ]);
}

const bindingSelect = `SELECT i.site_id, i.site_origin, i.account_subject, g.service, g.revoked, g.granted_at, g.revoked_at, g.revoked_by
  FROM dinkuskit_store_identity i JOIN dinkuskit_service_grant g ON g.site_id = i.site_id`;
type BindingRow = { site_id: string; site_origin: string; account_subject: string; service: string; revoked: number; granted_at: number; revoked_at: number | null; revoked_by: string | null };
function mapBinding(row: BindingRow): SiteBinding {
  return { siteId: row.site_id, siteOrigin: row.site_origin, accountSubject: row.account_subject, service: row.service, revoked: row.revoked === 1, grantedAt: row.granted_at, revokedAt: row.revoked_at, revokedBy: row.revoked_by };
}
async function listBindings(db: D1Database, subject: string, activeOnly: boolean): Promise<SiteBinding[]> {
  const active = activeOnly ? ' AND g.revoked = 0' : '';
  const result = await db.prepare(`${bindingSelect} WHERE i.account_subject = ?${active}`).bind(subject).all<BindingRow>();
  return (result.results ?? []).map(mapBinding);
}
/** Service grants that are still on. A revoked grant is not a connected store. */
export async function listActiveBindings(db: D1Database, subject: string): Promise<SiteBinding[]> {
  return listBindings(db, subject, true);
}
/** Every service grant for the business, including ones the owner or an operator turned off. */
export async function listServiceGrants(db: D1Database, subject: string): Promise<SiteBinding[]> {
  return listBindings(db, subject, false);
}
export async function loadActiveBinding(db: D1Database, siteId: string, service: string): Promise<SiteBinding | null> {
  const row = await db.prepare(`${bindingSelect} WHERE i.site_id = ? AND g.service = ?`).bind(siteId, service).first<BindingRow>();
  return row ? mapBinding(row) : null;
}
export async function revokeBinding(db: D1Database, subject: string, siteId: string, actorUserId: string, organizationId: string): Promise<boolean> {
  return revokeServiceGrant(db, subject, siteId, 'inventory', actorUserId, organizationId);
}
export async function revokeServiceGrant(db: D1Database, subject: string, siteId: string, service: string, actorUserId: string, organizationId: string): Promise<boolean> {
  const results = await db.batch([
    db.prepare(`UPDATE dinkuskit_service_grant SET revoked = 1, revoked_at = ?, revoked_by = 'owner'
    WHERE site_id = ? AND service = ? AND revoked = 0
      AND EXISTS (SELECT 1 FROM dinkuskit_store_identity i WHERE i.site_id = dinkuskit_service_grant.site_id AND i.account_subject = ?)
      AND EXISTS (SELECT 1 FROM dinkuskit_membership m JOIN dinkuskit_account a ON a.user_id = m.user_id
        JOIN dinkuskit_organization o ON o.organization_id = m.organization_id
        JOIN dinkuskit_user_selection s ON s.user_id = m.user_id AND s.organization_id = m.organization_id
        WHERE m.organization_id = ? AND m.user_id = ? AND m.role = 'owner' AND m.status = 'active'
          AND a.disabled = 0 AND o.status IN ('active', 'pending_operator') AND o.authority_subject = ?)`)
      .bind(nowSeconds(), siteId, service, subject, organizationId, actorUserId, subject),
    denyUnredeemedConnections(db, siteId, service),
  ]) as { meta?: { changes?: number } }[];
  return (results[0]?.meta?.changes ?? 0) > 0;
}
/**
 * Approved connections not yet exchanged for a pass die with the grant they were
 * approved under, so a later reconnect cannot revive them. Batched right after the
 * revoking statement; changes() keeps it a no-op when that statement changed nothing.
 */
export function denyUnredeemedConnections(db: D1Database, siteId: string, service: string): ReturnType<D1Database['prepare']> {
  return db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied'
    WHERE site_id = ? AND service = ? AND status = 'approved' AND changes() > 0`).bind(siteId, service);
}

/**
 * Undoes a Finish setup approved but then refused at pickup, so nothing the owner was not told
 * about stays on: its connection ends, and so does the service grant if this attempt made it.
 * An approval since then has already ended the connection, and keeps its grant.
 */
export async function endRefusedFinish(db: D1Database, input: { connectionId: string; siteId: string; service: string; madeGrant: boolean }): Promise<void> {
  await db.batch([
    db.prepare("UPDATE dinkuskit_store_connection SET status = 'denied' WHERE connection_id = ? AND status = 'approved'").bind(input.connectionId),
    ...(input.madeGrant ? [
      db.prepare('DELETE FROM dinkuskit_service_grant WHERE changes() > 0 AND site_id = ? AND service = ? AND revoked = 0').bind(input.siteId, input.service),
    ] : []),
  ]);
}

export type InsertStoreConnectionResult = 'ok' | 'owner_unavailable' | 'too_many_pending';

export async function insertStoreConnection(
  db: D1Database,
  row: StoreConnection,
  options?: { singleOrganizationId?: string; expectedOwnerUserId?: string; configuredStoreOrigin?: string },
): Promise<InsertStoreConnectionResult> {
  if (options?.singleOrganizationId) {
    const orgId = options.singleOrganizationId;
    const ownerUserId = options.expectedOwnerUserId;
    const configuredOrigin = options.configuredStoreOrigin ?? null;
    const ownerUserClause = ownerUserId ? ' AND o.owner_user_id = ? AND m.user_id = ?' : '';
    const ownerUserArgs = ownerUserId ? [ownerUserId, ownerUserId] : [];
    const orgStateGuard = `(
      EXISTS (
        SELECT 1 FROM dinkuskit_organization o
        JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
        JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
        JOIN dinkuskit_user_selection s ON s.user_id = o.owner_user_id AND s.organization_id = o.organization_id
        WHERE o.organization_id = ?${ownerUserClause} AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
          AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
          AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
      )
      OR NOT EXISTS (SELECT 1 FROM dinkuskit_organization)
    )`;
    const ownerGuardSql = `${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${orgStateGuard} AND ${NO_FOREIGN_PENDING_SQL}`;
    const ownerGuardArgs = [orgId, orgId, ...ownerUserArgs, orgId];
    try {
      const pruneExpired = db.prepare(`DELETE FROM dinkuskit_store_connection
        WHERE status = 'pending' AND expires_at <= ${SQLITE_NOW_MS} AND organization_id = ?
          AND ${ownerGuardSql}`)
        .bind(orgId, ...ownerGuardArgs);
      const insertConn = db.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ${ownerGuardSql}
          AND (
            SELECT COUNT(*) < ?
              AND COALESCE(SUM(CASE WHEN p.client_id = ? AND p.site_origin = ? THEN 1 ELSE 0 END), 0) < ?
              AND (
                (? IS NOT NULL AND ? = ?)
                OR EXISTS (SELECT 1 FROM dinkuskit_store_identity si WHERE si.site_origin = ?)
                OR COALESCE(SUM(CASE
                  WHEN (? IS NULL OR p.site_origin <> ?)
                    AND NOT EXISTS (SELECT 1 FROM dinkuskit_store_identity si2 WHERE si2.site_origin = p.site_origin)
                  THEN 1 ELSE 0
                END), 0) < ?
              )
            FROM dinkuskit_store_connection p
            WHERE p.status = 'pending' AND p.expires_at > ${SQLITE_NOW_MS} AND p.organization_id = ?
          )`)
        .bind(
          row.connectionId, row.clientId, row.service, row.siteId, row.siteOrigin, row.callbackUri, row.codeChallenge,
          row.challenge, row.protocolVersion, row.expiresAt, row.intervalSeconds, row.status, row.accountSubject,
          row.consentedAt, row.redeemedAt, row.createdAt, orgId,
          ...ownerGuardArgs,
          MAX_SELF_HOSTED_PENDING_CONNECTIONS,
          row.clientId, row.siteOrigin, MAX_SELF_HOSTED_PENDING_PER_INSTALLATION,
          configuredOrigin, row.siteOrigin, configuredOrigin,
          row.siteOrigin,
          configuredOrigin, configuredOrigin,
          MAX_SELF_HOSTED_PENDING_UNREGISTERED,
          orgId,
        );
      const diagnose = db.prepare(`SELECT CASE
        WHEN (${ownerGuardSql}) THEN 'too_many_pending'
        ELSE 'owner_unavailable'
      END AS reason`).bind(...ownerGuardArgs);
      const results = await db.batch([pruneExpired, insertConn, diagnose]) as [
        { meta?: { changes?: number } },
        { meta?: { changes?: number } },
        { results?: { reason?: string }[] },
      ];
      if ((results[1]?.meta?.changes ?? 0) > 0) return 'ok';
      return results[2]?.results?.[0]?.reason === 'too_many_pending' ? 'too_many_pending' : 'owner_unavailable';
    } catch (error) {
      if (isMissingPassServiceOwnerTableError(error)) return 'owner_unavailable';
      throw error;
    }
  }
  const result = await db.prepare(`INSERT INTO dinkuskit_store_connection
    (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
     expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM sqlite_master WHERE LOWER(name) = 'dinkuskit_pass_service_owner'
    )
    AND NOT EXISTS (
      SELECT 1 FROM dinkuskit_organization WHERE organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%'
    )
    AND NOT EXISTS (
      SELECT 1 FROM dinkuskit_store_connection
      WHERE status = 'pending' AND expires_at > ${SQLITE_NOW_MS}
        AND organization_id LIKE '${SELF_HOSTED_ORG_PREFIX}%'
    )`)
    .bind(row.connectionId, row.clientId, row.service, row.siteId, row.siteOrigin, row.callbackUri, row.codeChallenge,
      row.challenge, row.protocolVersion, row.expiresAt, row.intervalSeconds, row.status, row.accountSubject,
      row.consentedAt, row.redeemedAt, row.createdAt, row.organizationId ?? null)
    .run() as { meta?: { changes?: number } };
  return (result.meta?.changes ?? 0) > 0 ? 'ok' : 'owner_unavailable';
}
type ConnectionRow = {
  connection_id: string; protocol_version: number; client_id: string; service: string; site_id: string; site_origin: string;
  callback_uri: string; code_challenge: string; challenge: string; expires_at: number; interval_seconds: number;
  status: string; account_subject: string | null; consented_at: number | null; redeemed_at: number | null;
  created_at: number; organization_id?: string | null;
};
function mapConnection(row: ConnectionRow): StoreConnection {
  return {
    connectionId: row.connection_id, protocolVersion: row.protocol_version, clientId: row.client_id, service: row.service,
    siteId: row.site_id, siteOrigin: row.site_origin, callbackUri: row.callback_uri, codeChallenge: row.code_challenge,
    challenge: row.challenge, expiresAt: row.expires_at, intervalSeconds: row.interval_seconds, status: row.status,
    accountSubject: row.account_subject, consentedAt: row.consented_at, redeemedAt: row.redeemed_at,
    createdAt: row.created_at, organizationId: row.organization_id ?? null,
  };
}
const connectionColumns = `connection_id, protocol_version, client_id, service, site_id, site_origin, callback_uri,
  code_challenge, challenge, expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id`;
export async function loadStoreConnection(db: D1Database, connectionId: string): Promise<StoreConnection | null> {
  const row = await db.prepare(`SELECT ${connectionColumns} FROM dinkuskit_store_connection WHERE connection_id = ?`)
    .bind(connectionId).first<ConnectionRow>();
  return row ? mapConnection(row) : null;
}
export async function claimPendingConnection(db: D1Database, connectionId: string, subject: string): Promise<StoreConnection | null> {
  const result = await db.prepare(`UPDATE dinkuskit_store_connection SET account_subject = ? WHERE connection_id = ? AND status = 'pending'
    AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS} AND protocol_version = 2
    AND (account_subject IS NULL OR account_subject = ?)
    AND (organization_id IS NULL OR organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%')
    AND NOT EXISTS (
      SELECT 1 FROM dinkuskit_store_identity si
      WHERE (si.site_id = dinkuskit_store_connection.site_id OR si.site_origin = dinkuskit_store_connection.site_origin)
        AND si.account_subject <> ?
    )`)
    .bind(subject, connectionId, Date.now(), subject, subject).run() as { meta?: { changes?: number } };
  if ((result.meta?.changes ?? 0) === 0) return null;
  const row = await loadStoreConnection(db, connectionId);
  return row?.accountSubject === subject ? row : null;
}

export type DenyConnectionOptions =
  | { mode: 'hosted'; organizationId: string; actorUserId: string; expectedExpiresAt?: number }
  | { mode: 'self-hosted'; organizationId: string; actorUserId: string; allowOwnerless?: boolean; expectedExpiresAt?: number };

export type DenyConnectionResult = 'denied' | 'owner_unavailable' | 'expired' | 'not_pending' | 'not_owner';

export async function denyOwnedStoreConnection(
  db: D1Database,
  connectionId: string,
  subject: string,
  options: DenyConnectionOptions,
): Promise<DenyConnectionResult> {
  const nowMs = Date.now();
  const expectedExpiresAt = options.expectedExpiresAt ?? null;
  const siteOwnershipGuard = `AND NOT EXISTS (
    SELECT 1 FROM dinkuskit_store_identity si
    WHERE (si.site_id = dinkuskit_store_connection.site_id OR si.site_origin = dinkuskit_store_connection.site_origin)
      AND si.account_subject <> ?
  )`;
  if (options.mode === 'self-hosted') {
    const orgCondition = options.allowOwnerless
      ? `NOT EXISTS (SELECT 1 FROM dinkuskit_organization)`
      : `EXISTS (
          SELECT 1 FROM dinkuskit_organization o
          JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
          JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
          JOIN dinkuskit_user_selection s ON s.user_id = o.owner_user_id AND s.organization_id = o.organization_id
          WHERE o.organization_id = ? AND o.authority_subject = ? AND m.user_id = ? AND o.owner_user_id = ?
            AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
            AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
            AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
        )`;
    const orgConditionArgs = options.allowOwnerless
      ? []
      : [options.organizationId, subject, options.actorUserId, options.actorUserId];
    try {
      const updateStmt = db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied', account_subject = COALESCE(account_subject, ?)
        WHERE connection_id = ? AND status = 'pending' AND protocol_version = 2 AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS}
          AND (account_subject IS NULL OR account_subject = ?) AND organization_id = ?
          AND ${PASS_SERVICE_OWNER_TABLE_GUARD}
          ${siteOwnershipGuard}
          AND ${orgCondition}
          AND ${NO_FOREIGN_PENDING_SQL}`)
        .bind(
          subject, connectionId, nowMs, subject, options.organizationId,
          options.organizationId,
          subject,
          ...orgConditionArgs,
          options.organizationId,
        );
      const diagStmt = db.prepare(`SELECT CASE
        WHEN NOT (${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL} AND ${orgCondition}) THEN 'owner_unavailable'
        WHEN NOT EXISTS (SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ?) THEN
          CASE WHEN (? IS NOT NULL AND (? <= ? OR ? <= ${SQLITE_NOW_MS})) THEN 'expired' ELSE 'not_pending' END
        WHEN EXISTS (SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ? AND (organization_id IS NULL OR organization_id <> ?)) THEN 'owner_unavailable'
        WHEN EXISTS (SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ? AND status <> 'pending') THEN 'not_pending'
        WHEN EXISTS (SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ? AND (expires_at <= ? OR expires_at <= ${SQLITE_NOW_MS})) THEN 'expired'
        ELSE 'not_owner'
      END AS reason`)
        .bind(
          options.organizationId,
          options.organizationId,
          ...orgConditionArgs,
          connectionId,
          expectedExpiresAt, expectedExpiresAt, nowMs, expectedExpiresAt,
          connectionId, options.organizationId,
          connectionId,
          connectionId, nowMs,
        );
      const results = await db.batch([updateStmt, diagStmt]) as [
        { meta?: { changes?: number } },
        { results?: { reason?: DenyConnectionResult }[] },
      ];
      if ((results[0]?.meta?.changes ?? 0) > 0) return 'denied';
      return results[1]?.results?.[0]?.reason ?? 'not_owner';
    } catch (error) {
      if (isMissingPassServiceOwnerTableError(error)) return 'owner_unavailable';
      throw error;
    }
  }
  const result = await db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied', account_subject = COALESCE(account_subject, ?)
    WHERE connection_id = ? AND status = 'pending' AND protocol_version = 2 AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS}
      AND (account_subject IS NULL OR account_subject = ?)
      AND (organization_id IS NULL OR organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%')
      ${siteOwnershipGuard}
      AND EXISTS (
        SELECT 1 FROM dinkuskit_organization o
        JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
        JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
        WHERE o.authority_subject = ? AND o.organization_id = ? AND m.user_id = ? AND o.owner_user_id = ?
          AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%'
          AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
          AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0
      )`)
    .bind(
      subject, connectionId, nowMs, subject,
      subject,
      subject, options.organizationId, options.actorUserId, options.actorUserId,
    )
    .run() as { meta?: { changes?: number } };
  if ((result.meta?.changes ?? 0) > 0) return 'denied';
  const row = await db.prepare(`SELECT status, expires_at, CASE WHEN expires_at <= ${SQLITE_NOW_MS} THEN 1 ELSE 0 END AS expired
    FROM dinkuskit_store_connection WHERE connection_id = ?`)
    .bind(connectionId)
    .first<{ status: string; expires_at: number; expired: number }>();
  if (!row) {
    if (expectedExpiresAt !== null) {
      const exp = await db.prepare(`SELECT CASE WHEN ? <= ${SQLITE_NOW_MS} THEN 1 ELSE 0 END AS expired`)
        .bind(expectedExpiresAt).first<{ expired: number }>();
      if (nowMs >= expectedExpiresAt || Number(exp?.expired ?? 0) === 1) return 'expired';
    }
    return 'not_pending';
  }
  if (row.status !== 'pending') return 'not_pending';
  if (nowMs >= row.expires_at || Number(row.expired) === 1) return 'expired';
  return 'not_owner';
}

/** The Commerce key a Connect that registers no store needs, checked inside its write. Binds the site ID. */
const COMMERCE_CONNECTED_SQL = "EXISTS (SELECT 1 FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce')";
/** Whether the store's Commerce plugin has its key from Connect. */
export async function commerceConnected(db: D1Database, siteId: string): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 AS ok FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").bind(siteId).first());
}

/**
 * The owner's approval of a pending connection. `grant` creates the service's grant
 * (Inventory, Payments); without it the connection only hands the plugin its key.
 * `registersStore` lets it register a store DinkusKit.com does not know yet. `turnsOn`
 * turns the service on as it connects (Ship). Without `ownerPresent` it is Finish setup:
 * the store must already be registered, and the owner's open business does not matter.
 */
export async function approveConnectionAndBind(db: D1Database, input: {
  connectionId: string; subject: string; organizationId: string; actorUserId: string; siteId: string; siteOrigin: string; service: string;
  grant?: boolean; registersStore?: boolean; turnsOn?: boolean; ownerPresent?: boolean;
  /** When true (self-hosted pass service), atomically requires dinkuskit_organization to hold only this single organization. */
  singleOrganization?: boolean;
  /** When set (self-hosted first approval on an ownerless D1), bootstraps the owner atomically inside the approval batch. */
  bootstrapOwner?: BootstrapOwnerInput;
  /** Already-loaded connection row, avoiding a redundant lookup if another Connect pruned it after expiry. */
  preloadedConnection?: StoreConnection;
}): Promise<{ ok: true; /** Set when this approval created the service's grant. */ madeGrant?: true } | { ok: false; reason: string }> {
  const grant = input.grant ?? true, registersStore = input.registersStore ?? true;
  // Finish setup (store-connect-approve-once-125) approves for the owner, who is not on the
  // page, so it cannot need the business to be the one they have open. It never registers a store.
  const ownerPresent = input.ownerPresent ?? true;
  const selected = ownerPresent ? 'JOIN dinkuskit_user_selection s ON s.user_id = m.user_id AND s.organization_id = m.organization_id' : '';
  const singleOrgGuard = input.singleOrganization ? ' AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1' : '';
  const singleOrgUpdateGuard = input.singleOrganization ? ' AND organization_id = ?' : '';
  // Ship turns on when it connects (store-connect-ship-on-at-setup-126): the same grant row its switch used.
  const writesGrant = grant || Boolean(input.turnsOn);
  // Finish setup approves without the owner, so the owner's latest word must win inside the same
  // write: a Disconnect (tombstone) or any revoked grant for this plugin refuses it
  // (connect-finish-setup-disconnect-137). Only the owner's own Approve can bring it back.
  // The store must also still have a connected plugin, or its last Disconnect would be undone.
  const ownerWordStands = ownerPresent ? '' : `
          AND EXISTS (SELECT 1 FROM dinkuskit_plugin_key WHERE site_id = ?)
          AND NOT EXISTS (SELECT 1 FROM dinkuskit_plugin_disconnect WHERE site_id = ? AND plugin = ?)
          AND NOT EXISTS (SELECT 1 FROM dinkuskit_service_grant WHERE site_id = ? AND service = ? AND revoked = 1)`;
  const now = nowSeconds();
  if (input.bootstrapOwner && (
    !input.singleOrganization || !ownerPresent
    || input.bootstrapOwner.organizationId !== input.organizationId
    || input.bootstrapOwner.userId !== input.actorUserId
    || input.bootstrapOwner.businessSubject !== input.subject
  )) {
    return { ok: false, reason: 'owner_unavailable' };
  }
  const connection = input.preloadedConnection ?? await loadStoreConnection(db, input.connectionId);
  if (!connection || connection.protocolVersion !== 2 || connection.siteId !== input.siteId || connection.siteOrigin !== input.siteOrigin || connection.service !== input.service) {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  if (input.singleOrganization && connection.organizationId !== input.organizationId) {
    return { ok: false, reason: 'owner_unavailable' };
  }
  if (!input.singleOrganization && (
    connection.organizationId?.startsWith(SELF_HOSTED_ORG_PREFIX)
    || input.organizationId.startsWith(SELF_HOSTED_ORG_PREFIX)
  )) {
    return { ok: false, reason: 'owner_unavailable' };
  }
  const identity = await db.prepare('SELECT site_id, site_origin, account_subject FROM dinkuskit_store_identity WHERE site_id = ? OR site_origin = ?')
    .bind(input.siteId, input.siteOrigin).first<{ site_id: string; site_origin: string; account_subject: string }>();
  if (identity && (identity.site_id !== input.siteId || identity.site_origin !== input.siteOrigin)) return { ok: false, reason: 'origin_id_conflict' };
  if (identity && identity.account_subject !== input.subject) return { ok: false, reason: 'ownership_conflict' };
  if (!ownerPresent && !identity) return { ok: false, reason: 'owner_approval_required' };
  if (!registersStore && (!identity || !await commerceConnected(db, input.siteId))) return { ok: false, reason: 'connect_commerce_first' };
  const existingGrant = await loadActiveBinding(db, input.siteId, input.service);
  // An owner's own disconnect, or a lifted operator cut-off, can be granted again by this
  // explicit consent; an operator cut-off refuses until an operator restores it.
  if (existingGrant?.revoked && existingGrant.revokedBy === 'operator') return { ok: false, reason: 'grant_revoked' };
  const expiresAt = Date.now();
  const boot = input.bootstrapOwner;
  // Ephemeral per-attempt status marker valid strictly inside this single atomic SQLite transaction:
  // Statement 0 transitions pending -> attemptStatus once (with the single live-clock check);
  // Statements 1..(N-1) gate strictly on attemptStatus (so a losing concurrent approval executes 0 writes);
  // Statement N finalizes attemptStatus -> 'approved' before the transaction commits.
  const attemptStatus = `approving:${crypto.randomUUID()}`;
  const attemptConnGuard = `EXISTS (
    SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ? AND status = ? AND protocol_version = 2
      AND account_subject = ? AND organization_id = ? AND site_id = ? AND site_origin = ? AND service = ?
  )`;
  const attemptConnArgs = [input.connectionId, attemptStatus, input.subject, input.organizationId, input.siteId, input.siteOrigin, input.service];
  const hostedConnGuard = input.singleOrganization
    ? ''
    : ` AND (organization_id IS NULL OR organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%')`;
  const hostedOrgGuard = input.singleOrganization
    ? ''
    : ` AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%'`;
  // Strictly monotonic per-(site_id, service) consent timestamp so rapid same-second reconnects
  // always rank strictly above earlier redeemed approvals without relying on Connect start time.
  const monotonicConsent = `MAX(?, COALESCE((
    SELECT MAX(consented_at) + 1 FROM dinkuskit_store_connection
    WHERE site_id = ? AND service = ? AND status IN ('approved', 'redeemed')
  ), 0))`;
  // Statement 0: atomically claim pending -> attemptStatus with ONE live-clock check for the entire batch.
  const approveUpdate = boot
    ? db.prepare(`UPDATE dinkuskit_store_connection SET status = ?, account_subject = ?, organization_id = ?, consented_at = ${monotonicConsent}
        WHERE connection_id = ? AND status = 'pending' AND protocol_version = 2
          AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS}
          AND (account_subject IS NULL OR account_subject = ?)
          AND organization_id = ? AND site_id = ? AND site_origin = ? AND service = ?
          AND NOT EXISTS (SELECT 1 FROM dinkuskit_service_grant WHERE site_id = ? AND service = ? AND revoked = 1 AND revoked_by = 'operator')
          AND NOT EXISTS (
            SELECT 1 FROM dinkuskit_store_identity
            WHERE (site_id = ? OR site_origin = ?) AND (site_id <> ? OR site_origin <> ? OR account_subject <> ?)
          )
          AND ${PASS_SERVICE_OWNER_TABLE_GUARD}
          AND ${NO_FOREIGN_PENDING_SQL}
          AND (
            EXISTS (
              SELECT 1 FROM dinkuskit_organization o JOIN dinkuskit_membership m ON m.organization_id = o.organization_id
              JOIN dinkuskit_account a ON a.user_id = m.user_id ${selected}
              WHERE o.organization_id = ? AND o.authority_subject = ? AND o.owner_user_id = ? AND m.user_id = o.owner_user_id
                AND m.role = 'owner' AND m.status = 'active' AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted') AND a.disabled = 0
                AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
            )
            OR (
              NOT EXISTS (SELECT 1 FROM dinkuskit_organization)
              AND NOT EXISTS (SELECT 1 FROM "user" WHERE email = ? AND id <> ?)
              AND NOT EXISTS (SELECT 1 FROM dinkuskit_account WHERE user_id = ? AND disabled = 1)
            )
          )`)
        .bind(
          attemptStatus, input.subject, input.organizationId, now, input.siteId, input.service,
          input.connectionId, expiresAt, input.subject,
          input.organizationId, input.siteId, input.siteOrigin, input.service,
          input.siteId, input.service,
          input.siteId, input.siteOrigin, input.siteId, input.siteOrigin, input.subject,
          input.organizationId, input.organizationId,
          input.organizationId, input.subject, input.actorUserId,
          boot.email, boot.userId, boot.userId,
        )
    : db.prepare(`UPDATE dinkuskit_store_connection SET status = ?, account_subject = ?, organization_id = ?, consented_at = ${monotonicConsent}
        WHERE connection_id = ? AND status = 'pending' AND protocol_version = 2 AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS}
          AND (account_subject IS NULL OR account_subject = ?) AND site_id = ? AND site_origin = ? AND service = ?${singleOrgUpdateGuard}${hostedConnGuard}
          AND ${registersStore && ownerPresent
            ? 'NOT EXISTS (SELECT 1 FROM dinkuskit_store_identity WHERE (site_id = ? OR site_origin = ?) AND (site_id <> ? OR site_origin <> ? OR account_subject <> ?))'
            : 'EXISTS (SELECT 1 FROM dinkuskit_store_identity WHERE site_id = ? AND site_origin = ? AND account_subject = ?)'}
          AND NOT EXISTS (SELECT 1 FROM dinkuskit_service_grant WHERE site_id = ? AND service = ? AND revoked = 1 AND revoked_by = 'operator')
          AND EXISTS (SELECT 1 FROM dinkuskit_organization o JOIN dinkuskit_membership m ON m.organization_id = o.organization_id
            JOIN dinkuskit_account a ON a.user_id = m.user_id ${selected}
            WHERE o.organization_id = ? AND o.authority_subject = ? AND o.owner_user_id = ? AND m.user_id = o.owner_user_id
              AND m.role = 'owner' AND m.status = 'active' AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted') AND a.disabled = 0${singleOrgGuard}${hostedOrgGuard})
          ${input.singleOrganization
            ? `AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`
            : ''}${ownerWordStands}${registersStore ? '' : ` AND ${COMMERCE_CONNECTED_SQL}`}`)
        .bind(
          attemptStatus, input.subject, input.organizationId, now, input.siteId, input.service,
          input.connectionId, expiresAt, input.subject, input.siteId, input.siteOrigin, input.service,
          ...(input.singleOrganization ? [input.organizationId] : []),
          ...(registersStore && ownerPresent
            ? [input.siteId, input.siteOrigin, input.siteId, input.siteOrigin, input.subject]
            : [input.siteId, input.siteOrigin, input.subject]),
          input.siteId, input.service, input.organizationId, input.subject, input.actorUserId,
          ...(input.singleOrganization ? [input.organizationId, input.organizationId] : []),
          ...(ownerPresent ? [] : [input.siteId, input.siteId, input.service, input.siteId, input.service]),
          ...(registersStore ? [] : [input.siteId]),
        );
  const bootstrapStatements = boot ? [
    db.prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
      SELECT ?, 'Owner', ?, 1, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM dinkuskit_organization) AND ${attemptConnGuard}`)
      .bind(boot.userId, boot.email, now, now, ...attemptConnArgs),
    db.prepare(`INSERT OR IGNORE INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at)
      SELECT ?, ?, 0, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM dinkuskit_organization)
        AND EXISTS (SELECT 1 FROM "user" WHERE id = ?) AND ${attemptConnGuard}`)
      .bind(boot.userId, boot.personSubject, now, now, boot.userId, ...attemptConnArgs),
    db.prepare(`INSERT OR IGNORE INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      SELECT ?, ?, 'active', ?, ?, 'admitted', ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM dinkuskit_organization)
        AND EXISTS (SELECT 1 FROM dinkuskit_account WHERE user_id = ? AND disabled = 0) AND ${attemptConnGuard}`)
      .bind(boot.organizationId, boot.organizationName, boot.userId, boot.businessSubject, boot.userId, now, now, boot.userId, ...attemptConnArgs),
    db.prepare(`INSERT OR IGNORE INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      SELECT ?, ?, 'owner', 'active', '[]', ?, ?
      WHERE EXISTS (SELECT 1 FROM dinkuskit_organization WHERE organization_id = ? AND owner_user_id = ?)
        AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${attemptConnGuard}`)
      .bind(boot.organizationId, boot.userId, now, now, boot.organizationId, boot.userId, ...attemptConnArgs),
    db.prepare(`INSERT OR IGNORE INTO dinkuskit_user_selection (user_id, organization_id, updated_at)
      SELECT ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM dinkuskit_organization WHERE organization_id = ? AND owner_user_id = ?)
        AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${attemptConnGuard}`)
      .bind(boot.userId, boot.organizationId, now, boot.organizationId, boot.userId, ...attemptConnArgs),
  ] : [];
  let batchResults: { meta?: { changes?: number } }[];
  let grantStatementIndex = -1, newGrantIndex = -1;
  try {
    const statements: ReturnType<D1Database['prepare']>[] = [
      approveUpdate,
      ...bootstrapStatements,
      ...(registersStore && ownerPresent ? [db.prepare(`INSERT OR IGNORE INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at)
        SELECT ?, ?, ?, ? WHERE ${attemptConnGuard}`)
        .bind(input.siteId, input.siteOrigin, input.subject, now, ...attemptConnArgs)] : []),
    ];
    if (writesGrant) {
      // Creates the grant only if there is none, so this same write knows whether it made it.
      newGrantIndex = statements.length;
      statements.push(db.prepare(`INSERT OR IGNORE INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at)
        SELECT ?, ?, 0, ?, NULL WHERE ${attemptConnGuard}`)
        .bind(input.siteId, input.service, now, ...attemptConnArgs));
      grantStatementIndex = statements.length;
      statements.push(db.prepare(`INSERT INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at)
        SELECT ?, ?, 0, MAX(?, COALESCE((SELECT consented_at FROM dinkuskit_store_connection WHERE connection_id = ?), 0)), NULL WHERE ${attemptConnGuard}
        ON CONFLICT(site_id, service) DO UPDATE SET revoked = 0, granted_at = excluded.granted_at, revoked_at = NULL, revoked_by = NULL
          WHERE dinkuskit_service_grant.revoked = 0 OR dinkuskit_service_grant.revoked_by IS NOT 'operator'`)
        .bind(input.siteId, input.service, now, input.connectionId, ...attemptConnArgs));
    }
    if (ownerPresent) {
      // The owner's own Approve brings back a plugin they disconnected (connect-finish-setup-disconnect-137).
      statements.push(db.prepare(`DELETE FROM dinkuskit_plugin_disconnect WHERE site_id = ? AND plugin = ? AND ${attemptConnGuard}`)
        .bind(input.siteId, input.service, ...attemptConnArgs));
    }
    // Supersede any earlier unredeemed approval for the same (site_id, service) so an older reconnect
    // can never redeem later and overwrite a newer live key.
    statements.push(
      db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied'
        WHERE site_id = ? AND service = ? AND status = 'approved' AND connection_id <> ? AND ${attemptConnGuard}`)
        .bind(input.siteId, input.service, input.connectionId, ...attemptConnArgs),
    );
    // Final statement: transition attemptStatus -> 'approved' before commit.
    statements.push(
      db.prepare(`UPDATE dinkuskit_store_connection SET status = 'approved' WHERE connection_id = ? AND status = ?`)
        .bind(input.connectionId, attemptStatus),
    );
    batchResults = await db.batch(statements) as { meta?: { changes?: number } }[];
  } catch (error) {
    if (input.singleOrganization && isMissingPassServiceOwnerTableError(error)) {
      return { ok: false, reason: 'owner_unavailable' };
    }
    return { ok: false, reason: 'ownership_conflict' };
  }
  const approvedChanges = batchResults[0]?.meta?.changes ?? 0;
  if (approvedChanges === 0) {
    const approved = await loadStoreConnection(db, input.connectionId);
    if (input.singleOrganization) {
      const countRow = await db.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').first<{ count: number }>();
      const orgCount = Number(countRow?.count ?? 0);
      if (orgCount > 1 || (!input.bootstrapOwner && orgCount !== 1)) {
        return { ok: false, reason: 'owner_unavailable' };
      }
      if (orgCount === 1) {
        const ownOrg = await db.prepare(`SELECT 1 AS yes FROM dinkuskit_organization o
          JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
          JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
          WHERE o.organization_id = ? AND o.owner_user_id = ? AND o.authority_subject = ?
            AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
            AND m.role = 'owner' AND m.status = 'active' AND a.disabled = 0`)
          .bind(input.organizationId, input.actorUserId, input.subject).first<{ yes: number }>();
        if (!ownOrg) return { ok: false, reason: 'owner_unavailable' };
      }
      if (!await matchesPassServiceOwner(db, input.organizationId) || await hasForeignPendingConnections(db, input.organizationId)) {
        return { ok: false, reason: 'owner_unavailable' };
      }
    }
    const checkExpiresAt = approved?.expiresAt ?? connection.expiresAt;
    const expiredRow = await db
      .prepare(`SELECT CASE WHEN ? <= ${SQLITE_NOW_MS} THEN 1 ELSE 0 END AS expired`)
      .bind(checkExpiresAt).first<{ expired: number }>();
    if (Date.now() >= checkExpiresAt || Number(expiredRow?.expired ?? 0) === 1) {
      return { ok: false, reason: 'expired_token' };
    }
    return { ok: false, reason: 'approval_failed' };
  }
  const done = newGrantIndex >= 0 && (batchResults[newGrantIndex]?.meta?.changes ?? 0) > 0 ? { ok: true, madeGrant: true } as const : { ok: true } as const;
  if (!grant) return done;
  if (grantStatementIndex >= 0 && (batchResults[grantStatementIndex]?.meta?.changes ?? 0) > 0) return done;
  const bound = await loadActiveBinding(db, input.siteId, input.service);
  if (!bound || bound.accountSubject !== input.subject || bound.siteOrigin !== input.siteOrigin || bound.revoked) return { ok: false, reason: 'approval_failed' };
  return done;
}
/**
 * Marks an approved connection used. With `grant`, the service's grant must still be on.
 * With `key`, the plugin's new key is saved in the same batch, replacing its earlier one,
 * and only if this call is the one that redeemed the connection. With `needsCommerce`,
 * Commerce must still be connected.
 */
export async function redeemStoreConnection(db: D1Database, input: {
  connectionId: string; subject: string; siteId: string; siteOrigin: string; service: string;
  grant?: boolean; needsCommerce?: boolean; key?: { plugin: string; hash: string; createdByUserId: string };
  /** When set (self-hosted pass service), atomically scopes redemption to this sole organization in D1. */
  expectedOrganizationId?: string;
  /** When set (self-hosted pass service), atomically requires this configured owner user ID to remain the active owner. */
  expectedOwnerUserId?: string;
}): Promise<'ok' | 'already_redeemed' | 'expired_token' | 'owner_unavailable' | 'connect_commerce_first' | 'not_approved'> {
  const grant = input.grant ?? true;
  const store = grant
    ? `EXISTS (SELECT 1 FROM dinkuskit_store_identity i JOIN dinkuskit_service_grant g ON g.site_id = i.site_id
        WHERE i.site_id = ? AND i.site_origin = ? AND i.account_subject = ? AND g.service = ? AND g.revoked = 0)`
    : `EXISTS (SELECT 1 FROM dinkuskit_store_identity i WHERE i.site_id = ? AND i.site_origin = ? AND i.account_subject = ?)`;
  const orgScope = input.expectedOrganizationId
    ? ` AND organization_id = ? AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1 AND ${PASS_SERVICE_OWNER_TABLE_GUARD} AND ${NO_FOREIGN_PENDING_SQL}`
    : ` AND (organization_id IS NULL OR organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%') AND account_subject NOT LIKE '${SELF_HOSTED_BUSINESS_PREFIX}%'`;
  const orgMatch = input.expectedOrganizationId
    ? ` AND o.organization_id = ?${input.expectedOwnerUserId ? ' AND o.owner_user_id = ? AND m.user_id = ?' : ''}`
    : ` AND o.organization_id NOT LIKE '${SELF_HOSTED_ORG_PREFIX}%'`;
  // Statement 0 atomically transitions approved -> 'redeemed' (changes() = 1 on winner, 0 on loser).
  // Statement 1 (optional key upsert, unconditional ON CONFLICT DO UPDATE) runs iff changes() > 0,
  // preserving changes() = 1 on winner and 0 on loser. Statement 2 (superseding strictly older
  // pre-rollout approvals) also gates on changes() > 0 so a losing concurrent exchange executes zero writes.
  const redeem = db.prepare(`UPDATE dinkuskit_store_connection
    SET status = 'redeemed', redeemed_at = MAX(?, COALESCE(consented_at, 0))
    WHERE connection_id = ? AND status = 'approved' AND protocol_version = 2 AND account_subject = ? AND service = ? AND site_id = ? AND site_origin = ?
      AND expires_at > ? AND expires_at > ${SQLITE_NOW_MS}${orgScope}
      AND NOT EXISTS (
        SELECT 1 FROM dinkuskit_store_connection newer
        WHERE newer.site_id = dinkuskit_store_connection.site_id
          AND newer.service = dinkuskit_store_connection.service
          AND newer.connection_id <> dinkuskit_store_connection.connection_id
          AND newer.status IN ('approved', 'redeemed')
          AND COALESCE(newer.consented_at, 0) >= COALESCE(dinkuskit_store_connection.consented_at, 0)
      )
      AND EXISTS (SELECT 1 FROM dinkuskit_organization o JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
        JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
        WHERE o.authority_subject = ?${orgMatch} AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted') AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active')
      AND ${store}${input.needsCommerce ? ` AND ${COMMERCE_CONNECTED_SQL}` : ''}`)
    .bind(
      nowSeconds(), input.connectionId, input.subject, input.service, input.siteId, input.siteOrigin, Date.now(),
      ...(input.expectedOrganizationId ? [input.expectedOrganizationId, input.expectedOrganizationId, input.expectedOrganizationId] : []),
      input.subject,
      ...(input.expectedOrganizationId
        ? [input.expectedOrganizationId, ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId, input.expectedOwnerUserId] : [])]
        : []),
      input.siteId, input.siteOrigin, input.subject, ...(grant ? [input.service] : []),
      ...(input.needsCommerce ? [input.siteId] : []),
    );
  const key = input.key && db.prepare(`INSERT INTO dinkuskit_plugin_key
      (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count)
    SELECT ?, ?, ?, ?, MAX(?, COALESCE((SELECT redeemed_at FROM dinkuskit_store_connection WHERE connection_id = ?), 0)), NULL, 0, 0 WHERE changes() > 0
    ON CONFLICT(site_id, plugin) DO UPDATE SET key_hash = excluded.key_hash, created_by_user_id = excluded.created_by_user_id,
      created_at = excluded.created_at, last_used_at = NULL, window_start = 0, window_count = 0`)
    .bind(input.siteId, input.key.plugin, input.key.hash, input.key.createdByUserId, nowSeconds(), input.connectionId);
  const supersedeOlder = db.prepare(`UPDATE dinkuskit_store_connection SET status = 'denied'
    WHERE changes() > 0 AND site_id = ? AND service = ? AND status = 'approved' AND connection_id <> ?
      AND COALESCE(consented_at, 0) < COALESCE((SELECT consented_at FROM dinkuskit_store_connection WHERE connection_id = ?), -1)`)
    .bind(input.siteId, input.service, input.connectionId, input.connectionId);
  let result: { meta?: { changes?: number } } | undefined;
  try {
    [result] = await db.batch(
      key ? [redeem, key, supersedeOlder] : [redeem, supersedeOlder],
    ) as { meta?: { changes?: number } }[];
  } catch (error) {
    if (input.expectedOrganizationId && isMissingPassServiceOwnerTableError(error)) {
      return 'owner_unavailable';
    }
    throw error;
  }
  if ((result?.meta?.changes ?? 0) > 0) return 'ok';
  const row = await loadStoreConnection(db, input.connectionId);
  if (row?.status === 'redeemed') return 'already_redeemed';
  if (input.expectedOrganizationId) {
    const countRow = await db.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').first<{ count: number }>();
    const expectedOwnerActive = Boolean(await db.prepare(
      `SELECT 1 AS yes FROM dinkuskit_organization o
       JOIN dinkuskit_account a ON a.user_id = o.owner_user_id
       JOIN dinkuskit_membership m ON m.organization_id = o.organization_id AND m.user_id = o.owner_user_id
       WHERE o.organization_id = ? AND o.authority_subject = ?
         ${input.expectedOwnerUserId ? 'AND o.owner_user_id = ? AND m.user_id = ?' : ''}
         AND o.status = 'active' AND o.admission_status IN ('legacy', 'admitted')
         AND a.disabled = 0 AND m.role = 'owner' AND m.status = 'active'`,
    ).bind(
      input.expectedOrganizationId, input.subject,
      ...(input.expectedOwnerUserId ? [input.expectedOwnerUserId, input.expectedOwnerUserId] : []),
    ).first<{ yes: number }>());
    if (
      Number(countRow?.count ?? 0) !== 1
      || row?.organizationId !== input.expectedOrganizationId
      || !expectedOwnerActive
      || !await matchesPassServiceOwner(db, input.expectedOrganizationId)
      || await hasForeignPendingConnections(db, input.expectedOrganizationId)
    ) {
      return 'owner_unavailable';
    }
  }
  if (row) {
    const expiredRow = await db
      .prepare(`SELECT CASE WHEN ? <= ${SQLITE_NOW_MS} THEN 1 ELSE 0 END AS expired`)
      .bind(row.expiresAt).first<{ expired: number }>();
    if (Date.now() >= row.expiresAt || Number(expiredRow?.expired ?? 0) === 1) return 'expired_token';
  }
  if (input.needsCommerce && !await commerceConnected(db, input.siteId)) return 'connect_commerce_first';
  return 'not_approved';
}
export async function listPublicJwks(db: D1Database): Promise<{ keys: JsonWebKey[] }> {
  const result = await db.prepare('SELECT public_jwk FROM dinkuskit_jwks').all<{ public_jwk: string }>();
  return { keys: (result.results ?? []).map(row => JSON.parse(row.public_jwk) as JsonWebKey) };
}
export async function persistPublicJwk(db: D1Database, kid: string, publicJwk: JsonWebKey): Promise<void> {
  await db.prepare('INSERT OR REPLACE INTO dinkuskit_jwks (kid, public_jwk, created_at) VALUES (?, ?, ?)')
    .bind(kid, JSON.stringify(publicJwk), nowSeconds()).run();
}
