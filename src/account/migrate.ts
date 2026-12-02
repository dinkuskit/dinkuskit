import { CURRENT_MERCHANT_SCHEMA_VERSION } from './config.ts';
import { SQL_0001 as sql0001, SQL_0002 as sql0002, SQL_0003 as sql0003, SQL_0004 as sql0004, SQL_0005 as sql0005, SQL_0006 as sql0006, SQL_0007 as sql0007, SQL_0008 as sql0008, SQL_0009 as sql0009, SQL_0010 as sql0010, SQL_0011 as sql0011, SQL_0012 as sql0012, SQL_0013 as sql0013, SQL_0014 as sql0014, SQL_0015 as sql0015, SQL_0016 as sql0016 } from './migration-sql.ts';
import { SQLITE_NOW_MS } from './store.ts';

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

function statements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
}

async function tableExists(db: D1Database, name: string): Promise<boolean> {
  const row = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).bind(name).first<{ name: string }>();
  return Boolean(row?.name);
}

async function columnExists(db: D1Database, table: string, column: string): Promise<boolean> {
  const rows = await db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all<{ name: string }>();
  return (rows.results ?? []).some(row => row.name === column);
}

async function recordedMerchantSchemaVersion(db: D1Database): Promise<number | null> {
  if (!(await tableExists(db, 'dinkuskit_schema_migrations'))) return null;
  const row = await db.prepare('SELECT MAX(version) AS v FROM dinkuskit_schema_migrations').first<{ v: number | null }>();
  return row?.v ?? null;
}

async function detectedAppliedMerchantSchemaVersion(db: D1Database): Promise<number> {
  if (await tableExists(db, 'dinkuskit_plugin_disconnect')) return 16;
  if (await columnExists(db, 'dinkuskit_commerce_settings', 'shipping_free_over_minor')) return 15;
  if (await tableExists(db, 'dinkuskit_plugin_key')) return 14;
  if (await columnExists(db, 'dinkuskit_ship_sign_in', 'ship_mode') && await columnExists(db, 'dinkuskit_ship_sign_in_code', 'ship_mode')) return 13;
  if (await tableExists(db, 'dinkuskit_ship_sign_in')) return 12;
  if (await tableExists(db, 'dinkuskit_commerce_settings')) return 11;
  if (await tableExists(db, 'dinkuskit_store_key')) return 10;
  if (await columnExists(db, 'dinkuskit_service_grant', 'revoked_by')) return 9;
  if (await tableExists(db, 'dinkuskit_operator_action')) return 8;
  if (await tableExists(db, 'dinkuskit_service_grant') && await columnExists(db, 'dinkuskit_store_connection', 'protocol_version')) return 7;
  if (await tableExists(db, 'dinkuskit_organization_notification')) return 6;
  if (await tableExists(db, 'dinkuskit_operator_grant')) return 5;
  if (
    await tableExists(db, 'dinkuskit_organization')
    && await columnExists(db, 'dinkuskit_store_connection', 'organization_id')
  ) return 4;
  if (await tableExists(db, 'dinkuskit_store_connection')) return 3;
  if (await tableExists(db, 'dinkuskit_account')) return 2;
  if (await tableExists(db, 'user')) return 1;
  return 0;
}

export async function currentMerchantSchemaVersion(db: D1Database): Promise<number> {
  const recorded = await recordedMerchantSchemaVersion(db) ?? 0;
  const detected = await detectedAppliedMerchantSchemaVersion(db);
  if (recorded >= 4 && detected < 4) return 3;
  return Math.max(recorded, detected);
}

export class PassServiceOwnerGuardError extends Error {
  constructor() {
    super('pass_service_owner_guard_failed');
    this.name = 'PassServiceOwnerGuardError';
  }
}

function isPassServiceGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('dinkuskit_pass_service_owner');
}

/**
 * Builds an atomic SQLite statement that aborts (and rolls back) an entire migration batch
 * whenever dinkuskit_pass_service_owner is missing/non-table/mismatched or a foreign organization
 * or live foreign pending connection exists at commit time. When all invariants hold, it inserts
 * zero rows and performs no writes.
 */
async function preparePassServiceMigrationGuard(
  db: D1Database,
  organizationId: string,
): Promise<ReturnType<D1Database['prepare']>> {
  const hasOrgTable = await tableExists(db, 'dinkuskit_organization');
  const hasConnTable = await tableExists(db, 'dinkuskit_store_connection');
  const hasConnOrgCol = hasConnTable && await columnExists(db, 'dinkuskit_store_connection', 'organization_id');
  const conditions: string[] = [
    "EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_pass_service_owner')",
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
    conditions.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_organization')");
  }
  if (hasConnOrgCol) {
    conditions.push(
      `NOT EXISTS (
        SELECT 1 FROM dinkuskit_store_connection
        WHERE status = 'pending' AND expires_at > ${SQLITE_NOW_MS}
          AND (organization_id IS NULL OR organization_id <> ?)
      )`,
    );
    args.push(organizationId);
  } else if (hasConnTable) {
    conditions.push(
      `NOT EXISTS (
        SELECT 1 FROM dinkuskit_store_connection
        WHERE status = 'pending' AND expires_at > ${SQLITE_NOW_MS}
      )`,
    );
  } else {
    conditions.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_store_connection')");
  }
  return db.prepare(`INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id)
    SELECT 1, NULL
    WHERE NOT (${conditions.join(' AND ')})`).bind(...args);
}

async function applySql(db: D1Database, sql: string, passServiceOrganizationId?: string): Promise<void> {
  const parts = statements(sql);
  if (parts.length === 0) return;
  const prepared = parts.map(part => db.prepare(part));
  if (!passServiceOrganizationId) {
    await db.batch(prepared);
    return;
  }
  const guard = await preparePassServiceMigrationGuard(db, passServiceOrganizationId);
  try {
    await db.batch([guard, ...prepared]);
  } catch (error) {
    if (isPassServiceGuardError(error)) throw new PassServiceOwnerGuardError();
    throw error;
  }
}

async function recordAppliedMerchantVersions(
  db: D1Database,
  upTo: number,
  now: number,
  passServiceOrganizationId?: string,
): Promise<void> {
  if (upTo < 1) return;
  const inserts = MERCHANT_MIGRATIONS.filter(migration => migration.version <= upTo).map(migration =>
    db.prepare(
      'INSERT OR IGNORE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
    ).bind(migration.version, migration.name, now),
  );
  if (passServiceOrganizationId) {
    const guard = await preparePassServiceMigrationGuard(db, passServiceOrganizationId);
    try {
      await db.batch([guard, db.prepare(LEDGER_DDL), ...inserts]);
      return;
    } catch (error) {
      if (isPassServiceGuardError(error)) throw new PassServiceOwnerGuardError();
      throw error;
    }
  }
  await db.prepare(LEDGER_DDL).run();
  await db.batch(inserts);
}

/**
 * The recorded version when the full check below would change nothing, found in one batched read and
 * no writes: the ledger lists every migration and the column the latest one adds exists (the first
 * thing detectedAppliedMerchantSchemaVersion checks). Otherwise null.
 */
async function settledMerchantSchemaVersion(db: D1Database): Promise<number | null> {
  const results = await db.batch([
    db.prepare('SELECT MAX(version) AS v, COUNT(*) FILTER (WHERE version BETWEEN 1 AND ?) AS n FROM dinkuskit_schema_migrations')
      .bind(CURRENT_MERCHANT_SCHEMA_VERSION),
    // ADD COLUMN rewrites the table's CREATE text, so it names the new column once applied.
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_commerce_settings' AND sql LIKE '%shipping_free_over_minor%'"),
  ]).catch(() => null) as { results?: { v?: number | null; n?: number; name?: string }[] }[] | null;
  // No ledger yet; the full check creates it.
  if (!results) return null;
  const [[recorded], latest] = results.map(result => result.results ?? []);
  return Number(recorded?.n) === CURRENT_MERCHANT_SCHEMA_VERSION && latest.length === 1 ? Number(recorded?.v) : null;
}

export async function matchesPassServiceOwner(db: D1Database, organizationId: string): Promise<boolean> {
  try {
    const owners = await db
      .prepare(`SELECT singleton, organization_id FROM dinkuskit_pass_service_owner
        WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_pass_service_owner')
        LIMIT 2`)
      .all<{ singleton: number; organization_id: string }>();
    const rows = owners.results ?? [];
    return rows.length === 1 && rows[0]!.singleton === 1 && rows[0]!.organization_id === organizationId;
  } catch {
    return false;
  }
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
                AND substr(name, 1, 7) <> 'sqlite_'
                AND substr(name, 1, 4) <> '_cf_'
                AND name <> 'dinkuskit_pass_service_owner'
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
  if (
    !await tableExists(db, 'dinkuskit_store_connection')
    || !await columnExists(db, 'dinkuskit_store_connection', 'organization_id')
  ) {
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
              AND NOT EXISTS (
                SELECT 1 FROM dinkuskit_store_connection
                WHERE status = 'pending' AND expires_at > ${SQLITE_NOW_MS}
                  AND (organization_id IS NULL OR organization_id <> ?)
              )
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
  const settled = await settledMerchantSchemaVersion(db);
  if (settled !== null) return { from: settled, to: settled };
  const from = await currentMerchantSchemaVersion(db);
  const now = Math.floor(Date.now() / 1000);
  if (from < CURRENT_MERCHANT_SCHEMA_VERSION) {
    for (const migration of MERCHANT_MIGRATIONS) {
      if (migration.version <= from) continue;
      const sql = migration.version === 4 && await columnExists(db, 'dinkuskit_store_connection', 'organization_id')
        ? migration.sql.replace(/ALTER TABLE dinkuskit_store_connection ADD COLUMN organization_id TEXT;\s*/i, '')
        : migration.sql;
      await applySql(db, sql, ownerOrgId);
      if (migration.version === 6) {
        const check = await db.prepare('PRAGMA foreign_key_check').all<{ table: string; rowid: number; parent: string; fkid: number }>();
        if ((check.results ?? []).length > 0) throw new Error('merchant_migration_foreign_key_check_failed');
      }
    }
  }
  const to = Math.max(from, await currentMerchantSchemaVersion(db));
  await recordAppliedMerchantVersions(db, to, now, ownerOrgId);
  return { from, to: await currentMerchantSchemaVersion(db) };
}
