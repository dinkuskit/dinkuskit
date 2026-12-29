-- Decoupled budgeted indexing, failure backoff, and durable vector tombstones.
-- Additive over 0001-0004 so existing catalog_store, catalog_offer, and catalog_vector
-- rows upgrade cleanly in place without dropping products or forcing full re-embedding.

-- Per-store indexing schedule, rotating keyset cursor, and expiring lease.
ALTER TABLE catalog_store ADD COLUMN index_dirty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store ADD COLUMN last_indexed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store ADD COLUMN index_cursor TEXT;
ALTER TABLE catalog_store ADD COLUMN index_lease_token TEXT;
ALTER TABLE catalog_store ADD COLUMN index_lease_until INTEGER NOT NULL DEFAULT 0;

-- Persistent feed failure backoff and recovery probe tracking (survives store eviction).
ALTER TABLE catalog_store_seq ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store_seq ADD COLUMN backoff_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store_seq ADD COLUMN last_probe_at INTEGER NOT NULL DEFAULT 0;

-- Per-offer content hashes and pending timestamp for SQL-driven indexing without full scans.
ALTER TABLE catalog_offer ADD COLUMN full_hash TEXT;
ALTER TABLE catalog_offer ADD COLUMN text_hash TEXT;
ALTER TABLE catalog_offer ADD COLUMN pending_since INTEGER;

CREATE INDEX IF NOT EXISTS catalog_offer_site_offer_idx ON catalog_offer (site_id, offer_id);
CREATE INDEX IF NOT EXISTS catalog_offer_pending_idx ON catalog_offer (site_id, pending_since);

-- Per-vector staging fence and transient image-retry backoff state.
ALTER TABLE catalog_vector ADD COLUMN site_id TEXT;
ALTER TABLE catalog_vector ADD COLUMN staged_vector_id TEXT;
ALTER TABLE catalog_vector ADD COLUMN staged_lease_token TEXT;
ALTER TABLE catalog_vector ADD COLUMN staged_at INTEGER;
ALTER TABLE catalog_vector ADD COLUMN attempted_full_hash TEXT;
ALTER TABLE catalog_vector ADD COLUMN failed_image_url TEXT;
ALTER TABLE catalog_vector ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_vector ADD COLUMN next_retry_at INTEGER;

CREATE INDEX IF NOT EXISTS catalog_vector_site_idx ON catalog_vector (site_id);
CREATE INDEX IF NOT EXISTS catalog_vector_retry_idx
  ON catalog_vector (next_retry_at, site_id)
  WHERE next_retry_at IS NOT NULL;

-- Backfill site_id on existing vector rows and mark populated stores dirty once for hash backfill.
UPDATE catalog_vector
SET site_id = COALESCE(
  (SELECT o.site_id FROM catalog_offer o WHERE o.offer_id = catalog_vector.offer_id),
  CASE WHEN instr(offer_id, '|') > 0 THEN substr(offer_id, 1, instr(offer_id, '|') - 1) ELSE NULL END
)
WHERE site_id IS NULL;

UPDATE catalog_store
SET index_dirty = 1
WHERE EXISTS (SELECT 1 FROM catalog_offer o WHERE o.site_id = catalog_store.site_id);

-- Durable vector tombstones drained off MCP and feed paths with late-completion reconciliation.
CREATE TABLE IF NOT EXISTS catalog_vector_tombstone (
  vector_id TEXT NOT NULL PRIMARY KEY,
  site_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  not_before INTEGER NOT NULL DEFAULT 0,
  first_deleted_at INTEGER,
  last_deleted_at INTEGER,
  reconcile_until INTEGER NOT NULL DEFAULT 0,
  delete_attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS catalog_vector_tombstone_due_idx
  ON catalog_vector_tombstone (not_before, last_deleted_at, created_at);
