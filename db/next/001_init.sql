-- New 001 (rollup v2) — storage tables first, as measured by the P-1 storage admission gate (docs/storage-gate.md).
-- Candidate only: nothing loads this file yet. P-2 adds the remaining tables of the old 001/002 here, switches the
-- engine to these columns together with the P-3 rollup rewrite, and replaces db/migrations/001–002.
-- Synthetic data only in tests.
--
-- Rollup v2 in one paragraph: every raw sample carries observed time, received time, receive sequence, collector
-- generation and config version. Hourly summaries keep count/sum/min/max only (recomputable, idempotent), keyed by
-- (signal, hour, config_version). bucket_state says whether an hour is open or final and up to which receive
-- sequence the summary reflects. A sample inside the acceptance window (default 24 h, max 72 h) marks its bucket
-- dirty; outside the window it goes to late_samples instead (kept 30 days). Raw rows are deleted only when they are
-- older than the raw retention AND their bucket is final.

-- Raw samples. Clustered by signal then observed time: board/rollup reads are per-signal ranges, a day's purge is a
-- per-signal range delete. ingest_seq is the receive order (also makes the key unique).
CREATE TABLE sample_raw (
  signal_id       int           NOT NULL,
  observed_utc    datetime2(3)  NOT NULL,   -- when the target reported the value (target or collector clock)
  ingest_seq      bigint        IDENTITY NOT NULL,
  received_utc    datetime2(3)  NOT NULL,   -- when EMS wrote the row (EMS clock)
  generation      int           NOT NULL,   -- collector generation: rises on restart/clock correction, never goes back
  config_version  int           NOT NULL,   -- signal "meaning" version (query/unit/target); thresholds do not bump it
  value           float         NULL,
  quality         tinyint       NOT NULL CONSTRAINT ck_sample_raw_quality CHECK (quality IN (0, 1, 2)),  -- 0 ok, 1 target_fail, 2 collector_fail
  reason_code     varchar(64)   NULL,
  CONSTRAINT pk_sample_raw PRIMARY KEY CLUSTERED (signal_id, observed_utc, ingest_seq)
);

-- Hourly summary: count/sum/min/max only (average = sum / count). State seconds as plain int columns.
CREATE TABLE sample_hourly (
  signal_id             int           NOT NULL,
  hour_utc              datetime2(0)  NOT NULL,
  config_version        int           NOT NULL,
  ok_count              int           NOT NULL,
  value_sum             float         NULL,
  value_min             float         NULL,
  value_max             float         NULL,
  target_fail_count     int           NOT NULL,
  collector_fail_count  int           NOT NULL,
  green_s               int           NOT NULL CONSTRAINT df_hourly_green DEFAULT 0,
  amber_s               int           NOT NULL CONSTRAINT df_hourly_amber DEFAULT 0,
  red_s                 int           NOT NULL CONSTRAINT df_hourly_red DEFAULT 0,
  unknown_s             int           NOT NULL CONSTRAINT df_hourly_unknown DEFAULT 0,
  CONSTRAINT pk_sample_hourly PRIMARY KEY CLUSTERED (signal_id, hour_utc, config_version)
);

-- One row per (signal, hour, config_version) that still has raw rows. Ingest bumps max_seq and sets dirty in the
-- same transaction as the raw insert; rollup takes UPDLOCK here before reading raw, so ingest/rollup/finalize/purge
-- of one bucket are serialized by this row. Rows are pruned after the bucket's raw rows are purged.
CREATE TABLE bucket_state (
  signal_id       int           NOT NULL,
  hour_utc        datetime2(0)  NOT NULL,
  config_version  int           NOT NULL,
  is_final        bit           NOT NULL CONSTRAINT df_bucket_final DEFAULT 0,
  dirty           bit           NOT NULL CONSTRAINT df_bucket_dirty DEFAULT 1,
  max_seq         bigint        NOT NULL,           -- highest ingest_seq written into this bucket
  applied_seq     bigint        NOT NULL CONSTRAINT df_bucket_applied DEFAULT 0,  -- highest ingest_seq the summary reflects
  finalized_utc   datetime2(3)  NULL,
  CONSTRAINT pk_bucket_state PRIMARY KEY CLUSTERED (signal_id, hour_utc, config_version)
);
-- Work index for rollup/finalize/purge. dirty is an included column, not a key: flipping it (every ingest, every
-- rollup) updates the row in place instead of moving index keys — moving keys under concurrent writers deadlocked (P-1).
CREATE INDEX ix_bucket_state_work ON bucket_state (is_final, hour_utc) INCLUDE (dirty);

-- Samples that arrived after their bucket's acceptance window closed: not in any summary, kept 30 days from receipt.
CREATE TABLE late_samples (
  id              bigint        IDENTITY NOT NULL,
  signal_id       int           NOT NULL,
  observed_utc    datetime2(3)  NOT NULL,
  received_utc    datetime2(3)  NOT NULL,
  generation      int           NOT NULL,
  config_version  int           NOT NULL,
  value           float         NULL,
  quality         tinyint       NOT NULL,
  reason_code     varchar(64)   NULL,
  CONSTRAINT pk_late_samples PRIMARY KEY CLUSTERED (received_utc, id)
);
CREATE INDEX ix_late_samples_signal ON late_samples (signal_id, received_utc);
