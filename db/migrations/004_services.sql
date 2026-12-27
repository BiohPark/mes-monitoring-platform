-- What a business service consists of, and several things measured by one metric.
--
-- signal.instance tells apart what one metric measures several times on one system: the drive C: and the drive D:, the job
-- of this line and of that one. '' = the metric has one value there, which is every signal saved before this. The
-- collation is fixed, so that C: and c: are one thing whatever the database compares by, and nothing else is (a wide
-- letter is not the narrow one: the collector compares the same way, services.js instanceKey).
-- signal.required: whether the signal decides the state of the business service. A signal that is only looked at (0) can
-- make a service Amber, never Red.
ALTER TABLE signal ADD
  instance nvarchar(64) COLLATE Latin1_General_100_CI_AS_KS_WS NOT NULL CONSTRAINT df_signal_instance DEFAULT '',
  required bit NOT NULL CONSTRAINT df_signal_required DEFAULT 1;
GO
ALTER TABLE signal DROP CONSTRAINT uq_signal_key;
ALTER TABLE signal ADD CONSTRAINT uq_signal_key UNIQUE (category_id, target_id, metric, instance);
GO
-- Whom to call about a service or a system: what a page and a mail say beside what was observed. A role or an extension,
-- not a person's name (docs/operations.md).
ALTER TABLE service_group ADD contact nvarchar(128) NULL;
ALTER TABLE target ADD contact nvarchar(128) NULL;
GO
-- The systems a business service runs on. A system can carry several services (one database, two services): the signals of
-- a shared system count for each of them, unless a signal says it is one service's own (signal.service_group_id). What a
-- service can do without is said by the signal (required = 0), not by the link.
CREATE TABLE service_target (
  id               int IDENTITY CONSTRAINT pk_service_target PRIMARY KEY,
  service_group_id int          NOT NULL CONSTRAINT fk_service_target_group REFERENCES service_group(id),
  target_id        int          NOT NULL CONSTRAINT fk_service_target_target REFERENCES target(id),
  role             nvarchar(16) NOT NULL CONSTRAINT ck_service_target_role CHECK (role IN ('web', 'app', 'db', 'batch', 'link', 'other')),
  enabled          bit          NOT NULL CONSTRAINT df_service_target_enabled DEFAULT 1,
  updated_utc      datetime2(3) NOT NULL CONSTRAINT df_service_target_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT uq_service_target UNIQUE (service_group_id, target_id)
);
CREATE INDEX ix_service_target_target ON service_target (target_id);
GO
-- The closed alerts are kept for good and read newest first: one signal's (its page), those that ended in a period (the
-- alert history, the handover). Without these the few of a quiet signal are looked for through every alert there was.
CREATE INDEX ix_alert_resolved_signal ON alert (signal_id, id DESC) WHERE status = 'resolved';
CREATE INDEX ix_alert_resolved_time ON alert (resolved_utc) INCLUDE (signal_id) WHERE status = 'resolved';
GO
INSERT failure_class_map (source_type, reason_code, default_class, overridable, [rule], note) VALUES
  -- A source saved when POST was still accepted sends nothing any more: the collection itself failed, and says why.
  ('http_check', 'http_method_denied', 'collector', 0, NULL, 'only GET and HEAD are sent; nothing was sent'),
  -- Locks held longer than the query may wait: what a time-out meant before the query had a lock limit of its own.
  ('sql_scan', 'sql_blocked', 'collector', 1, 'category=db:target', 'waited too long for a lock, or was the victim of a deadlock'),
  -- The answer came whole and does not have what the signal looks for. Whether the drive is gone or was renamed is not known.
  ('*', 'instance_missing', 'collector', 0, NULL, 'the answer has no row for the instance the signal names');
