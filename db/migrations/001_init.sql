-- EMS v2 schema (20 tables). All times are UTC datetime2; the UI converts to the display time zone.
-- Batches are separated by lines containing only GO.
-- Before the pilot candidate this file may still change (earlier 001 + 002 were folded into it): a database made from an
-- earlier version is refused at start (hash_mismatch) and is made again. db/migrations/FROZEN.json lists the files that
-- can no longer change; from then on a change is a new numbered file.
-- Every configuration table has updated_utc: an editor sends back the value it read (expected_updated_utc) and a save
-- over someone else's change is refused (409) instead of overwriting it.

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
  enabled  bit           NOT NULL DEFAULT 1,
  updated_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
);
CREATE TABLE service_group (   -- business service, one level: a signal belongs to at most one (S-31)
  id           int IDENTITY PRIMARY KEY,
  name         nvarchar(128) NOT NULL UNIQUE,
  enabled      bit           NOT NULL DEFAULT 1,
  updated_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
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
  unit           nvarchar(16)  NULL,                          -- shown next to values (ms, %, count)
  service_group_id int         NULL REFERENCES service_group(id),
  -- the signal's meaning: rises (in the admin save, under the storage writer lock) when its target, metric, source or
  -- unit changes, or its source's type or configuration does. Thresholds do not change it. Samples carry it.
  config_version int           NOT NULL DEFAULT 1,
  updated_utc    datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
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
  version            int          NOT NULL DEFAULT 1,
  updated_utc        datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME()
);
-- Storage (rollup v2), as measured by the P-1 storage admission gate (docs/storage-gate.md, with its lock rules).
-- Every raw sample carries observed time, received time, receive sequence, engine generation and the signal's
-- config_version. Hourly summaries keep count/sum/min/max (recomputable) per (signal, hour, config_version), plus the
-- seconds per shown state on the hour's highest-version row. bucket_state says whether an hour is open or final and up
-- to which receive sequence its summary reflects. A sample for an hour before the closed boundary
-- (setting finalized_before_utc) goes to late_samples. Raw rows are deleted only when their bucket is final and older
-- than the raw retention. Every storage writer takes the applock 'ems_storage_writer' first (one writer at a time).
CREATE TABLE sample_raw (
  signal_id       int           NOT NULL,
  observed_utc    datetime2(3)  NOT NULL,   -- when the collection finished (EMS clock)
  ingest_seq      bigint        IDENTITY NOT NULL,
  received_utc    datetime2(3)  NOT NULL CONSTRAINT df_sample_raw_received DEFAULT SYSUTCDATETIME(),
  generation      int           NOT NULL,   -- engine generation: rises on every start, never goes back
  config_version  int           NOT NULL,
  value           float         NULL,
  quality         tinyint       NOT NULL CONSTRAINT ck_sample_raw_quality CHECK (quality IN (0, 1, 2)),  -- 0 ok, 1 target_fail, 2 collector_fail
  reason_code     varchar(64)   NULL,
  CONSTRAINT pk_sample_raw PRIMARY KEY CLUSTERED (signal_id, observed_utc, ingest_seq)
);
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
  -- seconds per shown state, written when the hour is final, on the hour's highest-version row (others 0)
  green_s               int           NOT NULL CONSTRAINT df_hourly_green DEFAULT 0,
  amber_s               int           NOT NULL CONSTRAINT df_hourly_amber DEFAULT 0,
  red_s                 int           NOT NULL CONSTRAINT df_hourly_red DEFAULT 0,
  unknown_s             int           NOT NULL CONSTRAINT df_hourly_unknown DEFAULT 0,
  hold_s                int           NOT NULL CONSTRAINT df_hourly_hold DEFAULT 0,
  disabled_s            int           NOT NULL CONSTRAINT df_hourly_disabled DEFAULT 0,
  is_final              bit           NOT NULL CONSTRAINT df_hourly_final DEFAULT 0,
  CONSTRAINT pk_sample_hourly PRIMARY KEY CLUSTERED (signal_id, hour_utc, config_version)
);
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
-- work index for roll / finalize / purge: dirty is included, not a key (flipping it must not move index rows — P-1)
CREATE INDEX ix_bucket_state_work ON bucket_state (is_final, hour_utc) INCLUDE (dirty);
CREATE TABLE late_samples (
  id              bigint        IDENTITY NOT NULL,
  signal_id       int           NOT NULL,
  observed_utc    datetime2(3)  NOT NULL,
  received_utc    datetime2(3)  NOT NULL CONSTRAINT df_late_received DEFAULT SYSUTCDATETIME(),
  generation      int           NOT NULL,
  config_version  int           NOT NULL,
  value           float         NULL,
  quality         tinyint       NOT NULL,
  reason_code     varchar(64)   NULL,
  CONSTRAINT pk_late_samples PRIMARY KEY CLUSTERED (received_utc, id)
);
CREATE INDEX ix_late_samples_signal ON late_samples (signal_id, received_utc);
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
  last_ok_utc       datetime2(3)  NULL,
  eval_key          nvarchar(200) NULL,  -- target and metric the state was built on; a change starts the state over
  -- S-30: a hold (hold_reason or a maintenance window) changes only what is shown. The columns above are the shown state;
  -- raw_* are what the samples say (the consecutive-N machine keeps running under a hold). Outside a hold they are equal.
  raw_state         nvarchar(8)   NULL CHECK (raw_state IN ('green', 'amber', 'red', 'gray')),   -- raw Gray is always unknown
  raw_since_utc     datetime2(3)  NULL,
  raw_pending_state nvarchar(8)   NULL,
  raw_pending_count int           NOT NULL DEFAULT 0,
  raw_reason_code   nvarchar(64)  NULL,
  hold_kind         nvarchar(12)  NULL CHECK (hold_kind IN ('hold', 'maintenance')),
  hold_window_id    int           NULL,  -- the maintenance window the engine applied (earliest-started of those active)
  -- retry cursor (S-29): the last result applied, (generation, seq); a retried transaction skips what is not newer
  last_gen          int           NULL,
  last_seq          bigint        NULL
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
  reason_code  nvarchar(64)  NULL,
  -- 'shown': what boards, timelines and state seconds use. 'raw': what the samples said during a hold (S-30), kept so
  -- the history has no hole; every reader of shown history filters on it
  kind         nvarchar(5)   NOT NULL DEFAULT 'shown' CHECK (kind IN ('shown', 'raw'))
);
CREATE INDEX ix_transition_signal_at ON state_transition (signal_id, at_utc);
-- the shown history of one signal, newest first (the state band of the signal page, the transition list)
CREATE INDEX ix_transition_shown ON state_transition (signal_id, at_utc DESC, id DESC) WHERE kind = 'shown';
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
  resolved_reason      nvarchar(32)  NULL,   -- recovered | signal_disabled | target_disabled | source_disabled | key_changed | hold_ended
  assignee             nvarchar(64)  NULL,   -- who took it (U2a); the history of ack / assign / note is in audit_log
  ack_expires_utc      datetime2(3)  NULL,   -- an acknowledgement ends (shift end): the alert shows as unacknowledged again
  note_count           int           NOT NULL DEFAULT 0,
  last_notified_utc    datetime2(3)  NULL,
  notify_count         int           NOT NULL DEFAULT 0,
  repeat_count         int           NOT NULL DEFAULT 0,   -- red re-entries attached to this alert
  last_channel_result  nvarchar(200) NULL
);
CREATE UNIQUE INDEX ux_alert_one_active ON alert (dedup_key) WHERE status <> 'resolved';
-- acknowledgements with an end, by that end (the engine looks every cycle; the table keeps every alert there ever was)
CREATE INDEX ix_alert_ack_expires ON alert (ack_expires_utc) INCLUDE (signal_id) WHERE status = 'ack' AND ack_expires_utc IS NOT NULL;
-- Notifications waiting to be sent (S-34). A row is written in the transaction that opens or closes the alert, so the
-- two exist together or not at all; the sender works through pending rows in id order (per alert never out of order),
-- at least once per channel, with back-off, for at most 24 hours. Done rows are purged after 30 days.
CREATE TABLE notify_outbox (
  id             bigint IDENTITY PRIMARY KEY,
  alert_id       bigint        NOT NULL,
  kind           nvarchar(16)  NOT NULL CHECK (kind IN ('alert_open', 'alert_resolved')),
  payload_json   nvarchar(max) NOT NULL,
  created_utc    datetime2(3)  NOT NULL CONSTRAINT df_outbox_created DEFAULT SYSUTCDATETIME(),
  state          nvarchar(8)   NOT NULL CONSTRAINT df_outbox_state DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'skipped', 'failed')),
  attempts       int           NOT NULL CONSTRAINT df_outbox_attempts DEFAULT 0,
  next_try_utc   datetime2(3)  NULL,
  done_utc       datetime2(3)  NULL,
  sent_channels  nvarchar(max) NULL,   -- ids of the channels that already have it (a retry skips them)
  tried_utc      datetime2(3)  NULL,   -- an attempt is under way, or its outcome was never recorded
  last_result    nvarchar(200) NULL
);
CREATE INDEX ix_outbox_pending ON notify_outbox (id) INCLUDE (alert_id, next_try_utc) WHERE state = 'pending';
-- an alert opens once and is resolved once: one row of each kind at most (a retried transaction cannot queue a second)
CREATE UNIQUE INDEX ux_outbox_alert_kind ON notify_outbox (alert_id, kind);
CREATE INDEX ix_outbox_done ON notify_outbox (done_utc) WHERE state <> 'pending';
CREATE TABLE channel (
  id                 int IDENTITY PRIMARY KEY,
  name               nvarchar(64)  NOT NULL UNIQUE,
  kind               nvarchar(16)  NOT NULL,
  config_json        nvarchar(max) NOT NULL DEFAULT '{}',
  enabled            bit           NOT NULL DEFAULT 0,
  group_wait_s       int           NOT NULL DEFAULT 30,
  group_interval_s   int           NOT NULL DEFAULT 300,
  repeat_interval_s  int           NOT NULL DEFAULT 14400,
  updated_utc        datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME()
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
  role         nvarchar(8)   NOT NULL CHECK (role IN ('admin', 'operator', 'viewer', 'wall')),   -- operator: acknowledge, note, take (A3)
  disabled     bit           NOT NULL DEFAULT 0,
  wall_board_uid nvarchar(64) NULL REFERENCES board(uid),   -- the board or rotation a wall account shows
  created_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_utc  datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_app_user_wall_board CHECK (wall_board_uid IS NULL OR role = 'wall')
);
-- Signed-in sessions (B5a): they outlive a restart. The cookie holds a random value; only its SHA-256 is stored. A
-- session is valid while expires_utc is ahead (the database clock) and the account's password is the one it signed in
-- with (pw_mark = SHA-256 of pw_hash then); role and disabled are read from the account on every request.
CREATE TABLE app_session (
  sid_hash     binary(32)   NOT NULL PRIMARY KEY,
  user_id      int          NOT NULL REFERENCES app_user(id),
  pw_mark      binary(32)   NOT NULL,
  created_utc  datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
  expires_utc  datetime2(3) NOT NULL
);
CREATE INDEX ix_app_session_user ON app_session (user_id, expires_utc);
CREATE INDEX ix_app_session_expires ON app_session (expires_utc);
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
-- the audit trail is also the version history of boards and thresholds and the acknowledgement history of alerts (S-31):
-- read by entity, newest first
CREATE INDEX ix_audit_entity ON audit_log (entity, entity_id, id);
CREATE INDEX ix_audit_entity_all ON audit_log (entity, id);
-- the trail read by who, by what was done, by when (newest first by id within each)
CREATE INDEX ix_audit_actor ON audit_log (actor, id);
CREATE INDEX ix_audit_action ON audit_log (action, id);
CREATE INDEX ix_audit_at ON audit_log (at_utc);
-- maintenance window (S-31): signals in scope keep being collected and recorded; the engine (S-30) decides what that
-- means for state and alerts. once = [start_utc, end_utc), at most 7 days; weekly = on the days in weekdays
-- (Mon 1, Tue 2, Wed 4, Thu 8, Fri 16, Sat 32, Sun 64), from local_start in tz, for duration_min elapsed minutes.
CREATE TABLE maintenance_window (
  id            int IDENTITY PRIMARY KEY,
  name          nvarchar(128) NOT NULL,
  reason        nvarchar(400) NULL,
  scope         nvarchar(16)  NOT NULL CHECK (scope IN ('all', 'service_group', 'target', 'signal')),
  scope_id      int           NULL,
  kind          nvarchar(8)   NOT NULL CHECK (kind IN ('once', 'weekly')),
  start_utc     datetime2(0)  NULL,
  end_utc       datetime2(0)  NULL,
  weekdays      tinyint       NULL CHECK (weekdays BETWEEN 1 AND 127),
  local_start   char(5)       NULL CHECK (local_start LIKE '[01][0-9]:[0-5][0-9]' OR local_start LIKE '2[0-3]:[0-5][0-9]'),
  duration_min  int           NULL CHECK (duration_min BETWEEN 1 AND 1440),
  tz            nvarchar(64)  NOT NULL DEFAULT 'Asia/Seoul',
  enabled       bit           NOT NULL DEFAULT 1,
  created_by    nvarchar(64)  NOT NULL,
  created_utc   datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_utc   datetime2(3)  NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_mw_scope CHECK (scope = 'all' AND scope_id IS NULL OR scope <> 'all' AND scope_id IS NOT NULL),
  CONSTRAINT ck_mw_kind CHECK (
    kind = 'once' AND start_utc IS NOT NULL AND end_utc IS NOT NULL AND end_utc > start_utc AND end_utc <= DATEADD(day, 7, start_utc)
      AND weekdays IS NULL AND local_start IS NULL AND duration_min IS NULL
    OR kind = 'weekly' AND weekdays IS NOT NULL AND local_start IS NOT NULL AND duration_min IS NOT NULL AND start_utc IS NULL AND end_utc IS NULL)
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
  ('collect_max', '8'), ('http_allow', 'loopback,private'),   -- where HTTP collection may connect (S-17): loopback | private | address | address/prefix
  -- collect_max:                                       -- collections running at the same time (1..64)
  ('ack_expire_h', '8'),                                      -- an acknowledgement ends after this many hours (0..168; 0: it does not end)
  ('accept_hours', '24'),                                     -- samples for hours older than this are late (24..72)
  ('finalized_before_utc', ''), ('finalize_pending_utc', ''), ('engine_generation', '0');   -- closed boundary and engine generation (system-managed)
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
  ('http_check', 'http_dest_denied', 'collector', 0, NULL, 'the address is outside http_allow or never collected; nothing was sent'),
  ('sql_scan', 'sql_conn_fail', 'collector', 1, 'category=db:target', 'for a DB signal a failed connection is the outage'),
  ('sql_scan', 'sql_query_timeout', 'collector', 1, 'category=db:target', 'DB overload or a heavy query'),
  ('sql_scan', 'sql_login_fail', 'collector', 0, NULL, 'our account'),
  ('sql_scan', 'sql_permission', 'collector', 0, NULL, 'reader permissions'),
  ('sql_scan', 'sql_syntax', 'collector', 0, NULL, 'query configuration'),
  ('sql_scan', 'sql_guard_reject', 'collector', 0, NULL, 'guardrail: SELECT/WITH only'),
  ('sql_scan', 'sql_tls_required', 'collector', 0, NULL, 'the source asks for an unencrypted connection; not connected'),
  ('sql_scan', 'sql_row_limit', 'collector', 0, NULL, 'guardrail'),
  ('sql_scan', 'sql_result_shape', 'collector', 0, NULL, 'result is not numeric / column missing'),
  ('*', 'plat_adapter_error', 'collector', 0, NULL, 'adapter exception'),
  ('*', 'plat_skipped_overrun', 'collector', 0, NULL, 'previous run still going'),
  ('*', 'plat_internal', 'collector', 0, NULL, 'platform internal error'),
  ('*', 'not_collectable', 'collector', 0, NULL, 'no source can measure this signal'),
  ('*', 'stale', 'collector', 0, NULL, 'last sample older than stale_after_s'),
  ('*', 'secret_env_missing', 'collector', 0, NULL, 'credential environment variable is not set'),
  ('*', 'unclassified', 'collector', 0, NULL, 'reason code missing from this table'),
  ('http_check', 'http_request_error', 'collector', 0, NULL, 'request could not be prepared or sent for an unknown reason'),
  ('sql_scan', 'sql_value_truncated', 'collector', 0, NULL, 'a measured value was longer than the server-side text cap'),
  ('*', 'secret_env_forbidden', 'collector', 0, NULL, 'variable is outside the collector prefix (EMS_SRC_)');
