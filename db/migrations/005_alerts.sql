-- An alert says what it is about, what was known when it opened, and whether anybody has been told.
--
-- severity: 'red' = the target is in trouble; 'unknown' = nothing could be found out about the signal for longer than its
-- rule allows (rag_policy.gray_escalate_s). Until now the second was only a count that turned MMP's own signal Red.
-- opened_json: the facts of the moment it opened (names, value, thresholds, since when). A name or a threshold that is
-- changed later does not change what the alert said. NULL: opened before this column.
-- notify_held: opened by results that were kept while the database was away and are not all read yet; nobody has been told.
-- Told when the signal has caught up and the alert is still open; one that ends before that is history, not news.
-- first_ack_utc: when somebody acknowledged it for the first time. Who has seen an alert is not told that it opened, also
-- not after the acknowledgement was taken back or has run out (ack_utc is the acknowledgement of now, and goes with it).
ALTER TABLE alert ADD
  severity    nvarchar(8)   NOT NULL CONSTRAINT df_alert_severity DEFAULT 'red' CONSTRAINT ck_alert_severity CHECK (severity IN ('red', 'unknown')),
  opened_json nvarchar(max) NULL,
  notify_held bit           NOT NULL CONSTRAINT df_alert_notify_held DEFAULT 0,
  first_ack_utc datetime2(3) NULL;
GO
UPDATE a SET first_ack_utc = g.at_utc FROM alert a
  CROSS APPLY (SELECT MIN(at_utc) AS at_utc FROM audit_log WHERE entity = 'alert' AND action = 'ack' AND entity_id = CAST(a.id AS nvarchar(64))) g
  WHERE a.status <> 'resolved' AND g.at_utc IS NOT NULL;
GO
-- Alerts whose notification was being kept back in the memory of the program that stopped: open, never sent, nothing in
-- the queue, never acknowledged by anybody.
UPDATE a SET notify_held = 1 FROM alert a
  WHERE a.status = 'open' AND a.notify_count = 0 AND a.last_channel_result IS NULL AND a.first_ack_utc IS NULL
    AND NOT EXISTS (SELECT 1 FROM notify_outbox o WHERE o.alert_id = a.id AND o.kind = 'alert_open');
GO
