-- EMS v2 · 1a schema (18 tables). All times are UTC datetime2; the UI converts to Asia/Seoul.
-- Batches are separated by lines containing only GO.

CREATE TABLE schema_version (
  version      int           NOT NULL PRIMARY KEY,
  applied_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  script_hash  char(64)      NOT NULL
);
GO
CREATE TABLE signal_category (
  id    int IDENTITY PRIMARY KEY,
  code  nvarchar(32)  NOT NULL UNIQUE,
  name  nvarchar(64)  NOT NULL,
  sort  int           NOT NULL DEFAULT 0
);
CREATE TABLE target (
  id       int IDENTITY PRIMARY KEY,
  name     nvarchar(128) NOT NULL UNIQUE,
  kind     nvarchar(32)  NOT NULL DEFAULT 'system',
  enabled  bit           NOT NULL DEFAULT 1
);
CREATE TABLE failure_class_map (
  source_type    nvarchar(32)  NOT NULL,
  reason_code    nvarchar(64)  NOT NULL,
  default_class  nvarchar(16)  NOT NULL CHECK (default_class IN ('target', 'collector')),
  overridable    bit           NOT NULL DEFAULT 0,
  [rule]         nvarchar(128) NULL,          -- e.g. 'category=db:target' (overrides default_class when it matches)
  note           nvarchar(256) NULL,
  PRIMARY KEY (source_type, reason_code)
);
CREATE TABLE source (
  id                      int IDENTITY PRIMARY KEY,
  source_type             nvarchar(32)  NOT NULL,
  path                    nvarchar(16)  NOT NULL DEFAULT 'agentless' CHECK (path IN ('agentless', 'installed')),
  name                    nvarchar(128) NOT NULL UNIQUE,
  config_json             nvarchar(max) NOT NULL DEFAULT '{}',
  failure_overrides_json  nvarchar(max) NULL,
  secret_env_names        nvarchar(512) NULL,  -- names of environment variables only, never values
  interval_s              int           NOT NULL DEFAULT 60 CHECK (interval_s >= 1),
  timeout_ms              int           NOT NULL DEFAULT 5000,
  max_rows                int           NOT NULL DEFAULT 100,
  max_bytes               int           NOT NULL DEFAULT 1048576,
  enabled                 bit           NOT NULL DEFAULT 1,
  updated_utc             datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
);
CREATE TABLE signal (
  id             int IDENTITY PRIMARY KEY,
  name           nvarchar(128) NOT NULL,
  category_id    int           NOT NULL REFERENCES signal_category(id),
  target_id      int           NOT NULL REFERENCES target(id),
  metric         nvarchar(64)  NOT NULL,
  source_id      int           NULL REFERENCES source(id),   -- NULL = not collectable (Gray, reason not_collectable)
  stale_after_s  int           NOT NULL DEFAULT 300,
  hold_reason    nvarchar(128) NULL,                          -- set = Gray(hold): known pause, not rolled up
  enabled        bit           NOT NULL DEFAULT 1,
  CONSTRAINT uq_signal_key UNIQUE (category_id, target_id, metric)
);
CREATE TABLE rag_policy (
  id                 int IDENTITY PRIMARY KEY,
  signal_id          int          NOT NULL UNIQUE REFERENCES signal(id),
  direction          nvarchar(8)  NOT NULL DEFAULT 'high' CHECK (direction IN ('high', 'low')),  -- high = higher is worse
  amber_on           float        NULL,
  red_on             float        NULL,
  inclusive          bit          NOT NULL DEFAULT 1,   -- 1: value at the boundary counts as crossed (>= / <=)
  enter_n            int          NOT NULL DEFAULT 3 CHECK (enter_n >= 1),
  exit_n             int          NOT NULL DEFAULT 2 CHECK (exit_n >= 1),
  target_fail_state  nvarchar(8)  NOT NULL DEFAULT 'red' CHECK (target_fail_state IN ('red', 'amber')),
  gray_escalate_s    int          NOT NULL DEFAULT 900,
  version            int          NOT NULL DEFAULT 1
);
CREATE TABLE sample_raw (
  id           bigint IDENTITY NOT NULL,
  signal_id    int           NOT NULL,
  ts_utc       datetime2(3)  NOT NULL,
  value        float         NULL,
  quality      nvarchar(16)  NOT NULL CHECK (quality IN ('ok', 'target_fail', 'collector_fail')),
  reason_code  nvarchar(64)  NULL,
  source_id    int           NULL,
  ingested_utc datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),   -- when the row was written: late rows are found by this
  CONSTRAINT pk_sample_raw PRIMARY KEY NONCLUSTERED (id)
);
CREATE CLUSTERED INDEX ix_sample_raw_signal_ts ON sample_raw (signal_id, ts_utc);
CREATE INDEX ix_sample_raw_ts ON sample_raw (ts_utc);
CREATE INDEX ix_sample_raw_ingested ON sample_raw (ingested_utc) INCLUDE (ts_utc);
CREATE TABLE sample_hourly (
  signal_id             int           NOT NULL,
  hour_utc              datetime2(0)  NOT NULL,
  min_value             float         NULL,
  max_value             float         NULL,
  avg_value             float         NULL,
  [count]               int           NOT NULL,
  target_fail_count     int           NOT NULL,
  collector_fail_count  int           NOT NULL,
  state_seconds_json    nvarchar(400) NULL,
  PRIMARY KEY (signal_id, hour_utc)
);
CREATE TABLE signal_state (
  signal_id         int           NOT NULL PRIMARY KEY,
  state             nvarchar(8)   NOT NULL CHECK (state IN ('green', 'amber', 'red', 'gray')),
  gray_kind         nvarchar(8)   NULL CHECK (gray_kind IN ('unknown', 'hold')),
  since_utc         datetime2(3)  NOT NULL,
  pending_state     nvarchar(8)   NULL,
  pending_count     int           NOT NULL DEFAULT 0,
  last_quality      nvarchar(16)  NULL,
  last_reason_code  nvarchar(64)  NULL,
  last_value        float         NULL,
  last_sample_utc   datetime2(3)  NULL,
  last_ok_utc       datetime2(3)  NULL
);
CREATE TABLE state_transition (
  id           bigint IDENTITY PRIMARY KEY,
  signal_id    int           NOT NULL,
  from_state   nvarchar(8)   NOT NULL,
  to_state     nvarchar(8)   NOT NULL,
  gray_kind    nvarchar(8)   NULL,
  at_utc       datetime2(3)  NOT NULL,
  value        float         NULL,
  quality      nvarchar(16)  NULL,
  reason_code  nvarchar(64)  NULL
);
CREATE INDEX ix_transition_signal_at ON state_transition (signal_id, at_utc);
CREATE TABLE alert (
  id                   bigint IDENTITY PRIMARY KEY,
  dedup_key            nvarchar(200) NOT NULL,
  signal_id            int           NOT NULL,
  status               nvarchar(8)   NOT NULL CHECK (status IN ('open', 'ack', 'resolved')),
  reason_code          nvarchar(64)  NULL,
  opened_utc           datetime2(3)  NOT NULL,
  ack_utc              datetime2(3)  NULL,
  ack_by               nvarchar(64)  NULL,
  resolved_utc         datetime2(3)  NULL,
  resolved_reason      nvarchar(32)  NULL,   -- recovered | signal_disabled | target_disabled | key_changed
  last_notified_utc    datetime2(3)  NULL,
  notify_count         int           NOT NULL DEFAULT 0,
  repeat_count         int           NOT NULL DEFAULT 0,   -- red re-entries attached to this alert
  last_channel_result  nvarchar(200) NULL
);
CREATE UNIQUE INDEX ux_alert_one_active ON alert (dedup_key) WHERE status <> 'resolved';
CREATE TABLE channel (
  id                 int IDENTITY PRIMARY KEY,
  name               nvarchar(64)  NOT NULL UNIQUE,
  kind               nvarchar(16)  NOT NULL,
  config_json        nvarchar(max) NOT NULL DEFAULT '{}',
  enabled            bit           NOT NULL DEFAULT 0,
  group_wait_s       int           NOT NULL DEFAULT 30,
  group_interval_s   int           NOT NULL DEFAULT 300,
  repeat_interval_s  int           NOT NULL DEFAULT 14400
);
CREATE TABLE board (
  uid              nvarchar(64)  NOT NULL PRIMARY KEY,
  kind             nvarchar(16)  NOT NULL DEFAULT 'board' CHECK (kind IN ('board', 'rotation')),
  title            nvarchar(128) NOT NULL,
  definition_json  nvarchar(max) NOT NULL,
  version          int           NOT NULL DEFAULT 1,
  origin           nvarchar(8)   NOT NULL DEFAULT 'user' CHECK (origin IN ('preset', 'user')),
  enabled          bit           NOT NULL DEFAULT 1,
  updated_by       nvarchar(64)  NULL,
  updated_utc      datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
);
CREATE TABLE heartbeat (
  id                 bigint IDENTITY PRIMARY KEY,
  at_utc             datetime2(3)  NOT NULL,
  cycle_ms           int           NOT NULL,
  sources_run        int           NOT NULL,
  target_fail        int           NOT NULL,
  collector_fail     int           NOT NULL,
  skipped            int           NOT NULL DEFAULT 0,
  process_start_utc  datetime2(3)  NOT NULL,
  restart_count      int           NOT NULL
);
CREATE INDEX ix_heartbeat_at ON heartbeat (at_utc);
CREATE TABLE app_user (
  id           int IDENTITY PRIMARY KEY,
  login        nvarchar(64)  NOT NULL UNIQUE,
  pw_hash      nvarchar(256) NOT NULL,   -- scrypt$N$r$p$salt$hash (salt travels inside the hash string)
  role         nvarchar(8)   NOT NULL CHECK (role IN ('admin', 'viewer', 'wall')),
  disabled     bit           NOT NULL DEFAULT 0,
  created_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
);
CREATE TABLE audit_log (
  id           bigint IDENTITY PRIMARY KEY,
  at_utc       datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  actor        nvarchar(64)  NOT NULL,
  action       nvarchar(32)  NOT NULL,
  entity       nvarchar(32)  NOT NULL,
  entity_id    nvarchar(64)  NULL,
  before_json  nvarchar(max) NULL,
  after_json   nvarchar(max) NULL
);
CREATE TABLE setting (
  [key]        nvarchar(64)  NOT NULL PRIMARY KEY,
  value        nvarchar(400) NOT NULL,
  updated_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_by   nvarchar(64)  NULL
);
GO
-- seed: categories (4 signal tiles + the platform itself), settings, log channel, failure classes
INSERT signal_category (code, name, sort) VALUES ('web_was', N'Web/WAS', 1), ('os', N'OS', 2), ('db', N'DB', 3), ('app', N'App', 4), ('platform', N'Platform', 99);
INSERT setting ([key], value) VALUES
  ('cycle_s', '10'), ('self_stale_s', '30'), ('raw_days', '30'), ('hourly_days', '730'), ('heartbeat_days', '7'),
  ('retention_hour_local', '3'), ('retention_batch', '5000'), ('display_tz', 'Asia/Seoul'), ('buffer_max', '10000'),
  ('rollup_hour_utc', ''), ('rollup_mark_utc', ''), ('raw_purged_before_utc', '');   -- rollup progress (system-managed)
INSERT channel (name, kind, config_json, enabled) VALUES ('log', 'log', '{"file":"alerts.log"}', 1);
INSERT failure_class_map (source_type, reason_code, default_class, overridable, [rule], note) VALUES
  ('http_check', 'http_conn_refused', 'target', 0, NULL, 'the check measures reachability itself'),
  ('http_check', 'http_timeout', 'target', 0, NULL, 'same'),
  ('http_check', 'http_5xx', 'target', 0, NULL, 'the target reports its own failure'),
  ('http_check', 'http_cond_fail', 'target', 0, NULL, 'conditions are the health criteria'),
  ('http_check', 'http_tls', 'target', 1, NULL, 'users see the same error; collector if internal trust setup'),
  ('http_check', 'http_dns', 'target', 1, NULL, 'users cannot reach it either'),
  ('http_check', 'http_auth', 'collector', 1, NULL, 'usually our credentials'),
  ('http_check', 'http_4xx_other', 'collector', 1, NULL, 'usually a wrong address'),
  ('http_check', 'http_body_parse', 'collector', 1, NULL, 'parse failure'),
  ('http_check', 'http_too_large', 'collector', 0, NULL, 'guardrail cut'),
  ('http_check', 'http_request_error', 'collector', 0, NULL, 'request could not be prepared or sent for an unknown reason'),
  ('sql_scan', 'sql_conn_fail', 'collector', 1, 'category=db:target', 'for a DB signal a failed connection is the outage'),
  ('sql_scan', 'sql_query_timeout', 'collector', 1, 'category=db:target', 'DB overload or a heavy query'),
  ('sql_scan', 'sql_login_fail', 'collector', 0, NULL, 'our account'),
  ('sql_scan', 'sql_permission', 'collector', 0, NULL, 'reader permissions'),
  ('sql_scan', 'sql_syntax', 'collector', 0, NULL, 'query configuration'),
  ('sql_scan', 'sql_guard_reject', 'collector', 0, NULL, 'guardrail: SELECT/WITH only'),
  ('sql_scan', 'sql_row_limit', 'collector', 0, NULL, 'guardrail'),
  ('sql_scan', 'sql_result_shape', 'collector', 0, NULL, 'result is not numeric / column missing'),
  ('*', 'plat_adapter_error', 'collector', 0, NULL, 'adapter exception'),
  ('*', 'plat_skipped_overrun', 'collector', 0, NULL, 'previous run still going'),
  ('*', 'plat_internal', 'collector', 0, NULL, 'platform internal error'),
  ('*', 'not_collectable', 'collector', 0, NULL, 'no source can measure this signal'),
  ('*', 'stale', 'collector', 0, NULL, 'last sample older than stale_after_s'),
  ('*', 'secret_env_missing', 'collector', 0, NULL, 'credential environment variable is not set'),
  ('*', 'secret_env_forbidden', 'collector', 0, NULL, 'variable is outside the collector prefix (EMS_SRC_)'),
  ('*', 'unclassified', 'collector', 0, NULL, 'reason code missing from this table');
