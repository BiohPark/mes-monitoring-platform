-- 002: rollup progress, alert close reason, evaluation key, new reason codes.
-- 001 is never edited once released. Every step here checks first, so it also runs on a database that applied a
-- pre-release edit of 001 that already had some of these columns.
IF COL_LENGTH('sample_raw', 'ingested_utc') IS NULL
  ALTER TABLE sample_raw ADD ingested_utc datetime2(3) NOT NULL CONSTRAINT df_sample_raw_ingested DEFAULT SYSUTCDATETIME();   -- when the row was written: late rows are found by this
IF COL_LENGTH('alert', 'resolved_reason') IS NULL
  ALTER TABLE alert ADD resolved_reason nvarchar(32) NULL;   -- recovered | signal_disabled | target_disabled | key_changed
IF COL_LENGTH('signal_state', 'eval_key') IS NULL
  ALTER TABLE signal_state ADD eval_key nvarchar(200) NULL;   -- target and metric the state was built on; a change starts the state over
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID('sample_raw') AND name = 'ix_sample_raw_ingested')
  CREATE INDEX ix_sample_raw_ingested ON sample_raw (ingested_utc) INCLUDE (ts_utc);
INSERT setting ([key], value)
  SELECT v.k, '' FROM (VALUES ('rollup_hour_utc'), ('rollup_mark_utc'), ('raw_purged_before_utc')) AS v(k)   -- rollup progress (system-managed)
  WHERE NOT EXISTS (SELECT 1 FROM setting s WHERE s.[key] = v.k);
INSERT failure_class_map (source_type, reason_code, default_class, overridable, [rule], note)
  SELECT v.t, v.r, 'collector', 0, NULL, v.n FROM (VALUES
    ('http_check', 'http_request_error', 'request could not be prepared or sent for an unknown reason'),
    ('sql_scan', 'sql_value_truncated', 'a measured value was longer than the server-side text cap'),
    ('*', 'secret_env_forbidden', 'variable is outside the collector prefix (EMS_SRC_)')) AS v(t, r, n)
  WHERE NOT EXISTS (SELECT 1 FROM failure_class_map f WHERE f.source_type = v.t AND f.reason_code = v.r);
