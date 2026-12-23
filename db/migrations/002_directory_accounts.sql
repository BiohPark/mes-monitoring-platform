-- A1: an account signs in with a password MMP keeps (local) or with the one the company's directory keeps (ldap).
-- Existing accounts and their sessions stay as they are: local.
ALTER TABLE app_user ALTER COLUMN pw_hash nvarchar(256) NULL;
GO
-- dir_tries / dir_tried_utc: passwords sent to the directory for this account that did not turn out right, and when the
-- last one was sent. Kept here, not in memory: a restart must not hand out new attempts, or MMP itself could lock the
-- account in the directory.
ALTER TABLE app_user ADD
  auth           nvarchar(8)   NOT NULL CONSTRAINT df_app_user_auth DEFAULT 'local',
  dir_tries      int           NOT NULL CONSTRAINT df_app_user_dir_tries DEFAULT 0,
  dir_tried_utc  datetime2(3)  NULL;
GO
ALTER TABLE app_user ADD
  CONSTRAINT ck_app_user_auth CHECK ((auth = 'local' AND pw_hash IS NOT NULL) OR (auth = 'ldap' AND pw_hash IS NULL)),
  -- a wall account's password is typed on a screen in the hall: never a person's directory password
  CONSTRAINT ck_app_user_wall_local CHECK (role <> 'wall' OR auth = 'local');
