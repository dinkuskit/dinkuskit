-- Strict per-refresh start ordering (issue #170). validated_at stays in
-- epoch seconds, so two overlapping refreshes can start within the same
-- second. refresh_seq is the highest start token handed out for the store;
-- accepted_seq is the start token of the refresh last accepted. Rows stored
-- before this migration get 0 for both, below the first token (1) the new
-- code hands out, so their next refresh is accepted exactly as before.
ALTER TABLE catalog_store ADD COLUMN refresh_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store ADD COLUMN accepted_seq INTEGER NOT NULL DEFAULT 0;
-- Ordering survives catalog_store row deletion. catalog_store_seq is never
-- deleted with the store row (see removeStore): its refresh_seq is the
-- strictly increasing high-water token, its accepted_seq is the token last
-- accepted, and its generation is the row-lifetime identity. A refresh that
-- claimed its token before the row was deleted holds an older generation and
-- can never commit over a later lifetime, and refresh_seq never restarts.
CREATE TABLE IF NOT EXISTS catalog_store_seq (
  site_id TEXT NOT NULL PRIMARY KEY,
  refresh_seq INTEGER NOT NULL DEFAULT 0,
  accepted_seq INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO catalog_store_seq (site_id, refresh_seq, accepted_seq, generation)
SELECT site_id, COALESCE(refresh_seq, 0), COALESCE(accepted_seq, 0), 0 FROM catalog_store;
