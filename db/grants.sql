-- Runtime permissions (S-25). Not a numbered migration: `ems --migrate-only` runs this after the migrations, every time and
-- in the same transaction, so a table added by a later migration gets its grants in the same run and a grant removed here
-- is revoked. The start check reads the GRANT/DENY lines below, so the script and the check cannot drift apart.
-- The runtime login is a member of ems_runtime and nothing else (EMS refuses to start as db_owner, db_ddladmin,
-- db_securityadmin, db_accessadmin or db_datawriter, or with schema- or database-level ALTER/CONTROL): it cannot
-- change the schema, rewrite history or delete the audit trail. Deletes are granted only where retention needs them.
IF DATABASE_PRINCIPAL_ID('ems_runtime') IS NULL CREATE ROLE ems_runtime;
GO
-- start from nothing: every object and column permission of the role (grants, grants with grant option, denies) is removed
DECLARE @s nvarchar(max) = (SELECT STRING_AGG(CONVERT(nvarchar(max), N'REVOKE ' + p.permission_name COLLATE DATABASE_DEFAULT + N' ON '
    + QUOTENAME(SCHEMA_NAME(o.schema_id)) COLLATE DATABASE_DEFAULT + N'.' + QUOTENAME(o.name) COLLATE DATABASE_DEFAULT
    + CASE WHEN p.minor_id > 0 THEN N' (' + QUOTENAME(c.name) COLLATE DATABASE_DEFAULT + N')' ELSE N'' END + N' FROM ems_runtime CASCADE;'), N'')
  FROM sys.database_permissions p JOIN sys.objects o ON o.object_id = p.major_id
  LEFT JOIN sys.columns c ON c.object_id = p.major_id AND c.column_id = p.minor_id
  WHERE p.class = 1 AND p.grantee_principal_id = DATABASE_PRINCIPAL_ID('ems_runtime'));
IF @s IS NOT NULL EXEC (@s);
GO
GRANT SELECT ON SCHEMA::dbo TO ems_runtime;
-- configuration edited under 관리 (no deletes anywhere: disable instead)
GRANT INSERT, UPDATE ON dbo.target TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.source TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.signal TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.rag_policy TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.channel TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.board TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.app_user TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.setting TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.service_group TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.maintenance_window TO ems_runtime;
-- live state
GRANT INSERT, UPDATE ON dbo.signal_state TO ems_runtime;
GRANT INSERT, UPDATE ON dbo.alert TO ems_runtime;
GRANT INSERT, UPDATE, DELETE ON dbo.app_session TO ems_runtime;   -- delete: logout, a disabled account, ended sessions
GRANT INSERT, UPDATE, DELETE ON dbo.notify_outbox TO ems_runtime;   -- delete: done rows after 30 days
-- samples, rollup and retention
GRANT INSERT, DELETE ON dbo.sample_raw TO ems_runtime;
GRANT INSERT, UPDATE, DELETE ON dbo.sample_hourly TO ems_runtime;
GRANT INSERT, UPDATE, DELETE ON dbo.bucket_state TO ems_runtime;
GRANT INSERT, DELETE ON dbo.late_samples TO ems_runtime;
GRANT INSERT, DELETE ON dbo.heartbeat TO ems_runtime;
-- history: append only. DENY wins over a grant someone adds later; ALTER is denied too, because ALTER on a table allows
-- TRUNCATE. DENY does not bind db_owner, which is why the platform refuses to run as one.
GRANT INSERT ON dbo.state_transition TO ems_runtime;
GRANT INSERT ON dbo.audit_log TO ems_runtime;
DENY UPDATE, DELETE, ALTER ON dbo.state_transition TO ems_runtime;
DENY UPDATE, DELETE, ALTER ON dbo.audit_log TO ems_runtime;
DENY DELETE, ALTER ON dbo.alert TO ems_runtime;
DENY INSERT, UPDATE, DELETE, ALTER ON dbo.schema_version TO ems_runtime;
