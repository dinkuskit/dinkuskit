-- Strict per-refresh start ordering (issue #170). validated_at stays in
-- epoch seconds, so two overlapping refreshes can start within the same
-- second. refresh_seq is the highest start token handed out for the store;
-- accepted_seq is the start token of the refresh last accepted. Rows stored
-- before this migration get 0 for both, below the first token (1) the new
-- code hands out, so their next refresh is accepted exactly as before.
ALTER TABLE catalog_store ADD COLUMN refresh_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE catalog_store ADD COLUMN accepted_seq INTEGER NOT NULL DEFAULT 0;
