import { CURRENT_MERCHANT_SCHEMA_VERSION } from './config.ts';
import { SQL_0001 as sql0001, SQL_0002 as sql0002, SQL_0003 as sql0003, SQL_0004 as sql0004, SQL_0005 as sql0005, SQL_0006 as sql0006, SQL_0007 as sql0007, SQL_0008 as sql0008, SQL_0009 as sql0009, SQL_0010 as sql0010, SQL_0011 as sql0011, SQL_0012 as sql0012, SQL_0013 as sql0013, SQL_0014 as sql0014, SQL_0015 as sql0015, SQL_0016 as sql0016 } from './migration-sql.ts';
import { hasForeignPendingConnections, matchesPassServiceOwner, NO_FOREIGN_PENDING_SQL } from './store.ts';
export { matchesPassServiceOwner };

type Migration = { version: number; name: string; sql: string };

export const MERCHANT_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: '0001_better_auth.sql', sql: sql0001 },
  { version: 2, name: '0002_dinkuskit.sql', sql: sql0002 },
  { version: 3, name: '0003_store_connect.sql', sql: sql0003 },
  { version: 4, name: '0004_account_foundation.sql', sql: sql0004 },
  { version: 5, name: '0005_operator_authorization.sql', sql: sql0005 },
  { version: 6, name: '0006_organization_approvals.sql', sql: sql0006 },
  { version: 7, name: '0007_shared_store_service_grants.sql', sql: sql0007 },
  { version: 8, name: '0008_operator_actions.sql', sql: sql0008 },
  { version: 9, name: '0009_service_grant_revoked_by.sql', sql: sql0009 },
  { version: 10, name: '0010_store_keys.sql', sql: sql0010 },
  { version: 11, name: '0011_commerce_settings.sql', sql: sql0011 },
  { version: 12, name: '0012_ship_sign_in.sql', sql: sql0012 },
  { version: 13, name: '0013_ship_recipient.sql', sql: sql0013 },
  { version: 14, name: '0014_plugin_keys.sql', sql: sql0014 },
  { version: 15, name: '0015_free_shipping_over.sql', sql: sql0015 },
  { version: 16, name: '0016_plugin_disconnect.sql', sql: sql0016 },
];

const LEDGER_DDL = 'CREATE TABLE IF NOT EXISTS dinkuskit_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)';
const REQUIRED_MIGRATION_VERSIONS_SQL = MERCHANT_MIGRATIONS.map(m => m.version).join(', ');
const SELF_HOSTED_PENDING_INDEX_NAME = 'dinkuskit_store_connection_status_org_idx';
const SELF_HOSTED_PENDING_INDEX_DDL =
  `CREATE INDEX IF NOT EXISTS ${SELF_HOSTED_PENDING_INDEX_NAME} ON dinkuskit_store_connection (status, expires_at, organization_id)`;

function statements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
}

function prepareMigrationStatements(sql: string, batchTables: Map<string, string>): string[] {
  const prepared: string[] = [];
  for (const part of statements(sql)) {
    const alterMatch = part.match(/^ALTER\s+TABLE\s+"?([A-Za-z0-9_]+)"?\s+ADD\s+COLUMN\s+"?([A-Za-z0-9_]+)"?\b/i);
    if (alterMatch && hasColumnInSql(batchTables.get(alterMatch[1]!.toLowerCase()), alterMatch[2]!)) {
      continue;
    }
    const createTableMatch = part.match(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)"?([A-Za-z0-9_]+)"?\b/i);
    if (createTableMatch && batchTables.has(createTableMatch[1]!.toLowerCase())) {
      continue;
    }
    if (batchTables.size > 0 && /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(part)) {
      prepared.push(part.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, (_, unique: string | undefined) => `CREATE ${unique ?? ''}INDEX IF NOT EXISTS `));
      continue;
    }
    prepared.push(part);
  }
  return prepared;
}

async function inspectMerchantTables(db: D1Database): Promise<Map<string, string>> {
  const rows = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string; sql: string | null }>();
  const tables = new Map<string, string>();
  for (const row of rows.results ?? []) tables.set(row.name.toLowerCase(), row.sql ?? '');
  return tables;
}

function hasColumnInSql(sql: string | undefined, column: string): boolean {
  return Boolean(sql && new RegExp(`(?:"${column}"|\\b${column}\\b)`, 'i').test(sql));
}

function hasColumnsInSql(sql: string | undefined, columns: readonly string[]): boolean {
  return columns.every(column => hasColumnInSql(sql, column));
}

function appliedMigrationMilestones(tables: Map<string, string>): readonly boolean[] {
  return [
    hasColumnsInSql(tables.get('user'), ['id', 'email', 'emailVerified'])
      && tables.has('session') && tables.has('account') && tables.has('verification'),
    hasColumnsInSql(tables.get('dinkuskit_account'), ['user_id', 'subject', 'disabled'])
      && tables.has('dinkuskit_site_grant')
      && hasColumnsInSql(tables.get('dinkuskit_jwks'), ['kid', 'public_jwk']),
    hasColumnsInSql(tables.get('dinkuskit_store_connection'), [
      'connection_id', 'client_id', 'service', 'site_id', 'site_origin', 'callback_uri',
      'code_challenge', 'challenge', 'expires_at', 'status', 'account_subject',
      'consented_at', 'redeemed_at', 'created_at',
    ])
      && tables.has('dinkuskit_site_binding'),
    hasColumnsInSql(tables.get('dinkuskit_organization'), [
      'organization_id', 'name', 'status', 'owner_user_id', 'authority_subject', 'admission_status',
    ])
      && hasColumnsInSql(tables.get('dinkuskit_membership'), ['organization_id', 'user_id', 'role', 'status'])
      && tables.has('dinkuskit_signup_attempt')
      && tables.has('dinkuskit_signup_profile')
      && tables.has('dinkuskit_admission')
      && hasColumnsInSql(tables.get('dinkuskit_user_selection'), ['user_id', 'organization_id'])
      && hasColumnInSql(tables.get('dinkuskit_store_connection'), 'organization_id'),
    tables.has('dinkuskit_operator_grant'),
    tables.has('dinkuskit_organization_approval_audit')
      && tables.has('dinkuskit_organization_notification')
      && hasColumnInSql(tables.get('dinkuskit_organization'), 'denied'),
    hasColumnsInSql(tables.get('dinkuskit_store_identity'), ['site_id', 'site_origin', 'account_subject', 'created_at'])
      && hasColumnsInSql(tables.get('dinkuskit_service_grant'), ['site_id', 'service', 'revoked', 'granted_at', 'revoked_at'])
      && hasColumnInSql(tables.get('dinkuskit_store_connection'), 'protocol_version'),
    tables.has('dinkuskit_operator_action'),
    hasColumnInSql(tables.get('dinkuskit_service_grant'), 'revoked_by')
      && hasColumnInSql(tables.get('dinkuskit_operator_action'), 'service_restored'),
    tables.has('dinkuskit_store_key'),
    hasColumnsInSql(tables.get('dinkuskit_commerce_settings'), [
      'site_id', 'shipping_mode', 'shipping_minor', 'shipping_revision', 'live', 'updated_by_user_id', 'updated_at',
    ]),
    tables.has('dinkuskit_ship_sign_in_code') && tables.has('dinkuskit_ship_sign_in'),
    hasColumnsInSql(tables.get('dinkuskit_ship_sign_in_code'), ['ship_recipient', 'ship_generation', 'ship_mode'])
      && hasColumnsInSql(tables.get('dinkuskit_ship_sign_in'), ['ship_recipient', 'ship_generation', 'ship_mode']),
    hasColumnsInSql(tables.get('dinkuskit_plugin_key'), [
      'site_id', 'plugin', 'key_hash', 'created_by_user_id', 'created_at', 'last_used_at', 'window_start', 'window_count',
    ]),
    hasColumnInSql(tables.get('dinkuskit_commerce_settings'), 'shipping_free_over_minor'),
    hasColumnsInSql(tables.get('dinkuskit_plugin_disconnect'), ['site_id', 'plugin', 'disconnected_at']),
  ];
}

function detectedAppliedMerchantSchemaVersionFromTables(tables: Map<string, string>): number {
  let version = 0;
  for (const ok of appliedMigrationMilestones(tables)) {
    if (!ok) break;
    version += 1;
  }
  return version;
}

async function recordedMerchantSchemaVersionsFromTables(db: D1Database, tables: Map<string, string>): Promise<Set<number>> {
  if (!tables.has('dinkuskit_schema_migrations')) return new Set();
  const rows = await db.prepare('SELECT version FROM dinkuskit_schema_migrations').all<{ version: number }>();
  return new Set((rows.results ?? []).map(row => Number(row.version)));
}

export async function currentMerchantSchemaVersion(db: D1Database): Promise<number> {
  const tables = await inspectMerchantTables(db);
  return detectedAppliedMerchantSchemaVersionFromTables(tables);
}

class SchemaMismatchError extends Error {
  constructor() {
    super('merchant_migration_schema_mismatch');
    this.name = 'SchemaMismatchError';
  }
}

class ForeignKeyCheckError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ForeignKeyCheckError';
  }
}

async function verifyForeignKeys(db: D1Database): Promise<void> {
  let check: { results?: { table: string; rowid: number; parent: string; fkid: number }[] };
  try {
    check = await db.prepare('PRAGMA foreign_key_check').all<{ table: string; rowid: number; parent: string; fkid: number }>();
  } catch (error) {
    throw new ForeignKeyCheckError('merchant_migration_foreign_key_check_failed', { cause: error });
  }
  if ((check.results ?? []).length > 0) {
    throw new ForeignKeyCheckError('merchant_migration_foreign_key_check_failed');
  }
}

export class PassServiceOwnerGuardError extends Error {
  constructor() {
    super('pass_service_owner_guard_failed');
    this.name = 'PassServiceOwnerGuardError';
  }
}

function isPassServiceGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('integer overflow') || message.includes('dinkuskit_pass_service_owner');
}

/**
 * Verifies the ownership marker table, sole/empty organization state, and absence of foreign pending
 * connections. When initialization was interrupted after migration 3 (before migration 4 added
 * organization_id), allows repair only if dinkuskit_store_connection holds zero rows.
 */
export async function verifyPassServiceOwnerState(db: D1Database, organizationId: string): Promise<boolean> {
  if (!await matchesPassServiceOwner(db, organizationId)) return false;
  const tables = await inspectMerchantTables(db);
  if (tables.has('dinkuskit_organization')) {
    const existing = await db.prepare('SELECT organization_id FROM dinkuskit_organization LIMIT 2')
      .all<{ organization_id: string }>();
    const rows = existing.results ?? [];
    if (rows.length > 1 || (rows.length === 1 && rows[0]!.organization_id !== organizationId)) {
      return false;
    }
  }
  if (tables.has('dinkuskit_store_connection')) {
    if (hasColumnInSql(tables.get('dinkuskit_store_connection'), 'organization_id')) {
      try {
        if (await hasForeignPendingConnections(db, organizationId)) return false;
      } catch {
        return false;
      }
    } else {
      try {
        const anyRow = await db.prepare('SELECT 1 AS any_row FROM dinkuskit_store_connection LIMIT 1').first<{ any_row: number }>();
        if (anyRow) {
          // A concurrent same-issuer initializer may have just upgraded to v4+ and inserted its valid
          // pending connection between inspectMerchantTables and this read; re-read sqlite_master once.
          const refreshed = await inspectMerchantTables(db);
          if (!hasColumnInSql(refreshed.get('dinkuskit_store_connection'), 'organization_id')) return false;
          if (await hasForeignPendingConnections(db, organizationId)) return false;
          if (refreshed.has('dinkuskit_organization')) {
            const existing = await db.prepare('SELECT organization_id FROM dinkuskit_organization LIMIT 2')
              .all<{ organization_id: string }>();
            const rows = existing.results ?? [];
            if (rows.length > 1 || (rows.length === 1 && rows[0]!.organization_id !== organizationId)) return false;
          }
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Builds a trigger-proof atomic SQLite guard statement that aborts and rolls back an entire D1
 * migration batch via SQLITE_ERROR ("integer overflow") whenever dinkuskit_pass_service_owner is
 * missing/non-table/mismatched or a foreign organization or live foreign pending connection exists
 * at commit time. Cannot be bypassed by a view with an INSTEAD OF INSERT trigger.
 */
function buildPassServiceMigrationGuard(
  db: D1Database,
  organizationId: string,
  tables: Map<string, string>,
): ReturnType<D1Database['prepare']> {
  const hasOrgTable = tables.has('dinkuskit_organization');
  const hasConnTable = tables.has('dinkuskit_store_connection');
  const hasConnOrgCol = hasColumnInSql(tables.get('dinkuskit_store_connection'), 'organization_id');
  const conditions: string[] = [
    "EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'dinkuskit_pass_service_owner')",
    'EXISTS (SELECT 1 FROM dinkuskit_pass_service_owner WHERE singleton = 1 AND organization_id = ?)',
    '(SELECT COUNT(*) FROM dinkuskit_pass_service_owner) = 1',
  ];
  const args: unknown[] = [organizationId];
  if (hasOrgTable) {
    conditions.push(
      '(SELECT COUNT(*) FROM dinkuskit_organization) <= 1',
      'NOT EXISTS (SELECT 1 FROM dinkuskit_organization WHERE organization_id <> ?)',
    );
    args.push(organizationId);
  } else {
    conditions.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'dinkuskit_organization')");
  }
  if (hasConnOrgCol) {
    conditions.push(NO_FOREIGN_PENDING_SQL);
    args.push(organizationId);
  } else if (hasConnTable) {
    conditions.push('NOT EXISTS (SELECT 1 FROM dinkuskit_store_connection)');
  } else {
    conditions.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND LOWER(name) = 'dinkuskit_store_connection')");
  }
  return db.prepare(`SELECT CASE WHEN (${conditions.join(' AND ')}) THEN 1 ELSE abs(-9223372036854775808) END`).bind(...args);
}

function buildLedgerStatements(
  db: D1Database,
  upTo: number,
  now: number,
): ReturnType<D1Database['prepare']>[] {
  const applied = MERCHANT_MIGRATIONS.filter(migration => migration.version <= upTo);
  if (applied.length === 0) return [];
  const placeholders = applied.map(() => '(?, ?, ?)').join(', ');
  const args = applied.flatMap(migration => [migration.version, migration.name, now]);
  return [
    db.prepare(LEDGER_DDL),
    db.prepare(`INSERT OR IGNORE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES ${placeholders}`).bind(...args),
  ];
}

/**
 * The recorded version when the full check below would change nothing, found in one batched read and
 * no writes: the ledger lists every migration and the column the latest one adds exists (the first
 * thing detectedAppliedMerchantSchemaVersion checks). Otherwise null.
 */
export async function settledMerchantSchemaVersion(db: D1Database, requirePendingOrgIndex = false): Promise<number | null> {
  const results = await db.batch([
    db.prepare(`SELECT COUNT(DISTINCT version) AS n FROM dinkuskit_schema_migrations WHERE version IN (${REQUIRED_MIGRATION_VERSIONS_SQL})`),
    // Require physical presence of every migration milestone 1..16 (and the self-hosted pending index when requested) in one batched read.
    db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index')"),
  ]).catch(() => null) as [
    { results?: { n?: number }[] },
    { results?: { type: string; name: string; sql: string | null }[] },
  ] | null;
  // No ledger yet; the full check creates it.
  if (!results) return null;
  const recorded = results[0]?.results?.[0];
  if (Number(recorded?.n) !== CURRENT_MERCHANT_SCHEMA_VERSION) return null;
  const tables = new Map<string, string>();
  let hasPendingOrgIndex = false;
  for (const row of results[1]?.results ?? []) {
    const lower = row.name.toLowerCase();
    if (row.type === 'table') tables.set(lower, row.sql ?? '');
    else if (row.type === 'index' && lower === SELF_HOSTED_PENDING_INDEX_NAME) hasPendingOrgIndex = true;
  }
  if (requirePendingOrgIndex && !hasPendingOrgIndex) return null;
  return detectedAppliedMerchantSchemaVersionFromTables(tables) === CURRENT_MERCHANT_SCHEMA_VERSION
    ? CURRENT_MERCHANT_SCHEMA_VERSION
    : null;
}

export type PassServiceClaimResult = 'claimed' | 'existing_same_owner' | 'failed';

/**
 * Atomically claims a brand-new empty D1 database for one self-hosted pass-service issuer.
 * Creates dinkuskit_pass_service_owner WITHOUT IF NOT EXISTS and inserts (1, organizationId)
 * only when zero other non-internal objects (tables, views, triggers) exist in sqlite_master.
 * If any foreign object raced in concurrently, NULL violates NOT NULL and SQLite rolls back
 * the entire batch atomically with zero tables left behind. If a concurrent first request from
 * the exact same issuer won the CREATE TABLE race, returns 'existing_same_owner' so the caller
 * re-verifies organization/pending state before running pending migrations.
 */
export async function claimPassServiceDatabase(db: D1Database, organizationId: string): Promise<PassServiceClaimResult> {
  try {
    await db.batch([
      db.prepare(`CREATE TABLE dinkuskit_pass_service_owner (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        organization_id TEXT NOT NULL
      )`),
      db.prepare(`INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id)
        VALUES (
          1,
          CASE
            WHEN (
              SELECT COUNT(*) FROM sqlite_master
              WHERE type IN ('table', 'view', 'trigger')
                AND LOWER(substr(name, 1, 7)) <> 'sqlite_'
                AND LOWER(substr(name, 1, 4)) <> '_cf_'
                AND LOWER(name) <> 'dinkuskit_pass_service_owner'
            ) = 0 THEN ?
            ELSE NULL
          END
        )`).bind(organizationId),
    ]);
    return 'claimed';
  } catch {
    return await matchesPassServiceOwner(db, organizationId) ? 'existing_same_owner' : 'failed';
  }
}

/**
 * Atomically backfills dinkuskit_pass_service_owner onto an established pre-upgrade self-hosted
 * database whose sole dinkuskit_organization row matches organizationId and has zero live foreign
 * pending connections. If any invariant fails before commit, NULL violates NOT NULL and SQLite
 * rolls back the CREATE TABLE cleanly so an empty marker table is never left behind.
 */
export async function backfillPassServiceOwner(db: D1Database, organizationId: string): Promise<PassServiceClaimResult> {
  const tables = await inspectMerchantTables(db);
  if (!hasColumnInSql(tables.get('dinkuskit_store_connection'), 'organization_id')) {
    return 'failed';
  }
  try {
    await db.batch([
      db.prepare(`CREATE TABLE dinkuskit_pass_service_owner (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        organization_id TEXT NOT NULL
      )`),
      db.prepare(`INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id)
        VALUES (
          1,
          CASE
            WHEN EXISTS (SELECT 1 FROM dinkuskit_organization WHERE organization_id = ?)
              AND (SELECT COUNT(*) FROM dinkuskit_organization) = 1
              AND ${NO_FOREIGN_PENDING_SQL}
            THEN ?
            ELSE NULL
          END
        )`).bind(organizationId, organizationId, organizationId),
    ]);
    return 'claimed';
  } catch {
    return await matchesPassServiceOwner(db, organizationId) ? 'existing_same_owner' : 'failed';
  }
}

export async function applyPendingMerchantMigrations(
  db: D1Database,
  options?: { passServiceOrganizationId?: string },
): Promise<{ from: number; to: number }> {
  const ownerOrgId = options?.passServiceOrganizationId;
  const requirePendingOrgIndex = Boolean(ownerOrgId);
  let initialFrom: number | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const settled = await settledMerchantSchemaVersion(db, requirePendingOrgIndex);
    if (settled !== null) return { from: initialFrom ?? settled, to: settled };
    const tables = await inspectMerchantTables(db);
    const recordedVersions = await recordedMerchantSchemaVersionsFromTables(db, tables);
    const milestones = appliedMigrationMilestones(tables);
    const from = detectedAppliedMerchantSchemaVersionFromTables(tables);
    if (initialFrom === null) initialFrom = from;
    const now = Math.floor(Date.now() / 1000);
    const runBatch = async (
      migrations: readonly Migration[],
      includeLedgerUpTo: number | null,
      batchTables: Map<string, string>,
      deferLedgerVersions: readonly number[] = [],
    ): Promise<void> => {
      const prepared: ReturnType<D1Database['prepare']>[] = [];
      if (ownerOrgId) prepared.push(buildPassServiceMigrationGuard(db, ownerOrgId, batchTables));
      const deferred = new Set(deferLedgerVersions);
      for (const migration of migrations) {
        let sql = migration.sql;
        if (deferred.has(migration.version)) {
          // Record deferred versions in dinkuskit_schema_migrations ONLY after PRAGMA foreign_key_check passes.
          sql = sql.replace(/INSERT OR IGNORE INTO dinkuskit_schema_migrations[\s\S]*?;\s*$/i, '');
        }
        for (const part of prepareMigrationStatements(sql, batchTables)) prepared.push(db.prepare(part));
        if (deferred.has(migration.version)) {
          // Clear any pre-existing premature ledger row inside the same atomic DDL batch so a retry after
          // foreign_key_check failure cannot skip PRAGMA foreign_key_check.
          prepared.push(db.prepare(LEDGER_DDL));
          prepared.push(db.prepare('DELETE FROM dinkuskit_schema_migrations WHERE version = ?').bind(migration.version));
        }
      }
      if (includeLedgerUpTo !== null && includeLedgerUpTo >= 1) {
        if (ownerOrgId && includeLedgerUpTo === CURRENT_MERCHANT_SCHEMA_VERSION) {
          prepared.push(db.prepare(SELF_HOSTED_PENDING_INDEX_DDL));
        }
        prepared.push(...buildLedgerStatements(db, includeLedgerUpTo, now));
      }
      if (prepared.length === 0) return;
      await db.batch(prepared);
    };
    try {
      const hasV6Tables = milestones[5];
      const pending = MERCHANT_MIGRATIONS.filter(m => !milestones[m.version - 1]);
      const hasPreexistingTables = [...tables.keys()].some(
        name => !name.startsWith('sqlite_') && !name.startsWith('_cf_') && name !== 'dinkuskit_pass_service_owner',
      );
      const missingRecordedAppliedVersion = MERCHANT_MIGRATIONS.some(
        m => milestones[m.version - 1] && !recordedVersions.has(m.version),
      );
      // On any pre-existing database performing migration or schema/ledger repair (including a complete
      // 1..16 ledger missing the v16 table, or a missing prior ledger entry), verify foreign keys before
      // advancing or recording the ledger.
      if (hasPreexistingTables && (hasV6Tables || missingRecordedAppliedVersion)) {
        await verifyForeignKeys(db);
      }
      const isGapRepair = pending.some(m => milestones.slice(m.version).some(Boolean));
      if (pending.length === 0) {
        await runBatch([], CURRENT_MERCHANT_SCHEMA_VERSION, tables);
      } else if (!hasV6Tables && hasPreexistingTables) {
        const upTo6 = pending.filter(m => m.version <= 6);
        const after6 = pending.filter(m => m.version > 6);
        await runBatch(upTo6, null, tables, [6]);
        await verifyForeignKeys(db);
        const post6Tables = await inspectMerchantTables(db);
        await runBatch(after6, CURRENT_MERCHANT_SCHEMA_VERSION, post6Tables);
      } else if (isGapRepair) {
        await runBatch(pending, null, tables, pending.map(m => m.version));
        await verifyForeignKeys(db);
        const postTables = await inspectMerchantTables(db);
        await runBatch([], CURRENT_MERCHANT_SCHEMA_VERSION, postTables);
      } else {
        await runBatch(pending, CURRENT_MERCHANT_SCHEMA_VERSION, tables);
      }
      if (hasPreexistingTables && await settledMerchantSchemaVersion(db, requirePendingOrgIndex) !== CURRENT_MERCHANT_SCHEMA_VERSION) {
        throw new SchemaMismatchError();
      }
      return { from: initialFrom, to: CURRENT_MERCHANT_SCHEMA_VERSION };
    } catch (error) {
      // Foreign-key check violations, schema mismatches, and PRAGMA errors are terminal and must never be bypassed by retry.
      if (error instanceof ForeignKeyCheckError || error instanceof SchemaMismatchError) {
        throw error;
      }
      if (ownerOrgId) {
        if (!await verifyPassServiceOwnerState(db, ownerOrgId)) {
          throw new PassServiceOwnerGuardError();
        }
      }
      // A concurrent same-issuer/hosted initializer may have legitimately advanced the schema.
      const nowSettled = await settledMerchantSchemaVersion(db, requirePendingOrgIndex);
      if (nowSettled !== null) return { from: initialFrom, to: nowSettled };
      const nowVersion = await currentMerchantSchemaVersion(db);
      if (nowVersion > from) continue;
      if (ownerOrgId && isPassServiceGuardError(error)) {
        throw new PassServiceOwnerGuardError();
      }
      throw error;
    }
  }
  const finalSettled = await settledMerchantSchemaVersion(db, requirePendingOrgIndex);
  if (finalSettled === CURRENT_MERCHANT_SCHEMA_VERSION) {
    return { from: initialFrom ?? finalSettled, to: finalSettled };
  }
  throw new Error('merchant_migration_incomplete');
}
