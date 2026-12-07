-- Material search: an index for the substring half of the search.
--
-- The material searches in backend/models/MaterialModel.js (search/all, the
-- material search page, the search export and suggestions) look for each word
-- with ILIKE '%word%' on MATERIAL_SEARCH_TEXT_SQL. Without this index every
-- search read all ~130k rows of mat_sap_data, twice (count, then page):
-- 6-8 s per search from WMS, measured 2026-12-07. The expression below must
-- stay identical to MATERIAL_SEARCH_TEXT_SQL or Postgres will not use it.
--
-- Run statement by statement, not in one transaction: CREATE INDEX
-- CONCURRENTLY refuses to run inside a transaction block. CONCURRENTLY keeps
-- mat_sap_data writable while the index builds (a few seconds).
--
-- CREATE EXTENSION needs a role that may create extensions in the database
-- (rds_superuser on RDS). vendor_dev may not, so on vendor_ms_dev run it as
-- the instance admin, and the index as vendor_dev (the table's owner).
--
-- If a CONCURRENTLY build is interrupted it leaves an INVALID index behind,
-- and IF NOT EXISTS would then skip it. Check afterwards:
--   SELECT indisvalid FROM pg_index
--    WHERE indexrelid = 'public.mat_sap_data_search_trgm_idx'::regclass;
-- and if it is false, DROP INDEX CONCURRENTLY it and run this again.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX CONCURRENTLY IF NOT EXISTS mat_sap_data_search_trgm_idx
    ON public.mat_sap_data
    USING gin ((
        COALESCE(code, '') || ' ' || COALESCE(name, '') || ' ' ||
        COALESCE(description, '') || ' ' || COALESCE(long_text, '') || ' ' ||
        COALESCE(unit_of_measurement, '') || ' ' || COALESCE(alias1, '') || ' ' ||
        COALESCE(alias2, '') || ' ' || COALESCE(alias3, '')
    ) gin_trgm_ops);

-- Statistics for the new expression, so the planner picks the index at once
-- instead of after the next autovacuum.
ANALYZE public.mat_sap_data;
