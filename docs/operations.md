# EMS operations (1 page)

One executable (`ems.exe`), one SQL Server database, a Windows scheduled task. Times are stored in UTC and shown in Asia/Seoul.

## Install
1. **Database** — create an empty database (e.g. `ems`) and a SQL login `ems_app` that is `db_owner` of it (the first start creates the 18 tables; later starts apply only new migrations).
2. **Reader for SQL collectors** — a separate read-only login per monitored server. DB-server OS numbers come from DMVs: `GRANT VIEW SERVER STATE` (and `VIEW ANY DEFINITION` for `db_health`). Collectors only run `SELECT`/`WITH`, one statement, with a row/byte cap.
3. **Files** — copy `ems.exe` and `THIRD_PARTY_LICENSES` to e.g. `D:\ems\`. Check the SHA-256 against the release note.
4. **Task** — in an elevated PowerShell:
   `.\ops\install-task.ps1 -ExePath D:\ems\ems.exe -RunAs 'SVR\ems-svc' -DbServer <host>` (add `-DryRun` to print the task XML first).
   The task starts at boot and checks every minute, so a killed process is back within about a minute.
5. **First login** — open `http://<host>:8480/` and sign in as `admin` with the `EMS_ADMIN_PASSWORD` you typed. Register targets → sources → signals → policies under 관리 (every change is audited). Boards `t1-summary` and wall `wall-rotate` are created on first start.
6. **Check** — `GET /api/v1/summary` shows `platform.state`, `last_heartbeat_utc`, `restart_count`; logs are in `EMS_LOG_DIR` (`ems.log` rotates at 5 MB × 5, alerts in `alerts.log`).

## Credential injection
- Credentials are **machine environment variables only**. Nothing secret goes into files, the task definition, the database or the API — the admin API rejects secret-looking keys unless they name a variable (`*_env`).
- Platform: `EMS_DB_SERVER`, `EMS_DB_PORT`, `EMS_DB_NAME`, `EMS_DB_USER`, `EMS_DB_PASSWORD`, `EMS_ADMIN_PASSWORD` (first start only, 12+ characters), `EMS_PORT`, `EMS_HOST`, `EMS_LOG_DIR`. `EMS_DB_TRUST_CERT=1` only for a self-signed DB certificate; `EMS_COOKIE_SECURE=1` behind HTTPS.
- Collectors: a source names its variables, e.g. `"user_env": "EMS_READER_USER", "password_env": "EMS_READER_PASSWORD"` (SQL) or `"token_env"` / `"user_env"`+`"password_env"` (HTTP). Set them as Machine variables with typed (not pasted-into-a-file) input, the same way `install-task.ps1` does for `EMS_DB_PASSWORD`:
  `$s = Read-Host EMS_READER_PASSWORD -AsSecureString; [Environment]::SetEnvironmentVariable('EMS_READER_PASSWORD', [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)), 'Machine')`
  then `Stop-ScheduledTask EMS; Start-ScheduledTask EMS` (a running process does not see new variables).
- A missing variable shows the signal as 모름 (Gray) with reason `secret_env_missing` — never Red.
- Rotation: set the new value, restart the task, confirm the signal returns to 정상.

## Upgrade
1. Back up the database (`BACKUP DATABASE ems TO DISK = …`). Migrations are forward-only.
2. `Stop-ScheduledTask EMS`; keep the old exe as `ems.prev.exe`; copy the new `ems.exe` in place.
3. `Start-ScheduledTask EMS`; check `ems.log` for `migration_applied` / `engine_start` and the summary for `restart_count` + 1 and `platform.state`.
   A `migration_changed_after_apply` line means a shipped script differs from what ran — stop and report; it is never re-run.

## Rollback
- **No new migration in the release** (release note says so): stop the task, put `ems.prev.exe` back as `ems.exe`, start the task.
- **With a new migration**: stop the task, restore the database backup from the upgrade step, put the old exe back, start. Samples collected since the upgrade are lost; transitions and alerts before it are kept in the backup.
- Uninstall: `.\ops\install-task.ps1 -Uninstall` (removes the task; environment variables stay — remove them by hand).

## Retention (automatic)
Daily at `retention_hour_local` (03 KST): hourly rollup, then raw older than `raw_days` (30), hourly older than `hourly_days` (730) and heartbeats older than `heartbeat_days` (7) are deleted in batches of `retention_batch`. Transitions, alerts and the audit log are never deleted. Settings are under 관리 → settings.
