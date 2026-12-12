# EMS operations (1 page)

One executable (`ems.exe`), one SQL Server database, a Windows scheduled task. Times are stored in UTC and shown in Asia/Seoul.

## Install
1. **Database and logins** — three logins, none shared:
   - **schema owner** (e.g. `ems_schema`, `db_owner` of the database): used only by `migrate.ps1` to create and upgrade the schema;
   - **runtime** (`ems_app`): a database user that is a member of the role `ems_runtime` and of nothing else. The role and its grants come from `db/grants.sql`, which every migrate run re-applies: read everything, change configuration and live state, delete only old samples and heartbeats, and only add to the history (`state_transition`, `audit_log` — `UPDATE`, `DELETE` and `ALTER` are denied). EMS **refuses to start** (exit code 5, `runtime_privileged`) as `sysadmin`, `db_owner`, `db_ddladmin`, with database `CONTROL`/`ALTER`/`CREATE TABLE`, or when a denied permission is in effect; and (`runtime_grants_missing`, naming the table) when a grant is missing.
     `CREATE USER ems_app FOR LOGIN ems_app; ALTER ROLE ems_runtime ADD MEMBER ems_app;` (after the first migrate run, which creates the role)
   - **readers** for SQL collectors (below).
2. **Reader for SQL collectors** — a separate read-only login per monitored server. DB-server OS numbers come from DMVs: `GRANT VIEW SERVER STATE` (and `VIEW ANY DEFINITION` for `db_health`). Collectors only run `SELECT`/`WITH`, one statement, with a row/byte cap; long text values are cut on the server, and a measured column that was cut is reported as 모름 (`sql_value_truncated`), never as a number. A long non-ASCII `varchar(max)` value is measured in its column's code page, which the collector asks the server for (`sys.dm_exec_describe_first_result_set`, no extra permission); if the server cannot describe the query, the value is counted at 4 bytes a character.
3. **Files** — copy `ems.exe`, `THIRD_PARTY_LICENSES` and `ops\*.ps1` to e.g. `D:\ems\`. Check the SHA-256 against the release note.
4. **Schema and first administrator** — `.\ops\migrate.ps1 -ExePath D:\ems\ems.exe -MigrateUser ems_schema -DbServer <host> -FirstInstall` (passwords typed, passed to that one process only). Migrations, `grants.sql` and the `admin` account with its audit row are one transaction. Then create the runtime user (Install 1).
5. **Task** — in an elevated PowerShell:
   `.\ops\install-task.ps1 -ExePath D:\ems\ems.exe -RunAs 'SVR\ems-svc' -DbServer <host>` (add `-DryRun` to print the task XML first).
   The task starts at boot and checks every minute, so a killed process is back within about a minute. The log and run folders (`C:\ProgramData\EMS\logs`, `…\run`) get a fresh ACL: SYSTEM, Administrators and the task account only. One EMS per run folder.
6. **First login** — open `http://<host>:8480/` and sign in as `admin`. Register targets → sources → signals → policies under 관리 (every change is audited). Boards `t1-summary` and wall `wall-rotate` are created on first start. The last active administrator cannot be disabled or demoted.
7. **Check** — `GET /api/v1/health` (no login) answers `200 {"status":"ok"}` when the last collection cycle saved everything and is recent, otherwise `503` with `starting`, `degraded` (a save failed), `stale` (no complete save for 2 cycles + 10 s, e.g. a cycle waiting on an unreachable database) or `down` (stopping). It says nothing else; limit who can reach it with the firewall. Signed in, `GET /api/v1/summary` shows `platform.health`, `last_full_save_utc`, `save_failures`, `restart_count`; a cycle that could not save every signal turns the platform signal Red (`plat_save_failed`). Logs are in `EMS_LOG_DIR` (`ems.log` rotates at 5 MB × 5, alerts in `alerts.log`).

### Start refusals (exit codes)
Every refusal is one log line; `ems.exe --diagnose` shows the same checks and the last events in one text (see Diagnostics).
EMS checks before it reads or writes anything and logs one line with the reason; Task Scheduler retries every minute, so fix the cause, the next start picks it up.
| Exit | Event | Meaning · fix |
|---|---|---|
| 3 | `schema_behind` | migrations not applied · `migrate.ps1` |
| 3 | `migration_running`, `schema_lock_lost` | a migrate run holds the schema lock (at start, or got it after a lost connection) · wait for it, then start |
| 3 | `instance_running`, `instance_lock_lost` | another EMS uses the same database (one per database: two would collect and alert twice) · stop the other one (`ops/stop.ps1` on its server). With `reason: heartbeat_recent` no other EMS holds the database but one wrote its heartbeat moments ago without a clean stop — after a crash this clears within two cycles + 10 s (at most 2 minutes); the task's one-minute trigger starts EMS again by itself |
| 3 | `schema_refused` | `hash_mismatch` (an applied script differs from this exe's), `schema_newer` (the database is ahead of this exe — after putting an older exe back, restore the matching backup), `gap` · stop and report; never edit `schema_version` by hand |
| 4 | `admin_missing` | no active administrator · re-enable one as the schema owner (`UPDATE app_user SET disabled = 0 WHERE login = 'admin'`), or `migrate.ps1 -FirstInstall` when there is no `admin` login at all (it refuses, `admin_disabled`, when a disabled one exists) |
| 5 | `runtime_privileged`, `runtime_grants_missing` | wrong runtime login · see Install 1 |

## Storage and rollup
- Samples are summarized per hour. An hour closes `accept_hours` (24, up to 72) after it ends: a sample for a closed
  hour arriving later is kept 30 days in `late_samples` and not counted. Raising `accept_hours` never reopens an hour.
- The seconds per state (green, amber, red, unknown, hold, off) are written when the hour closes; an hour with no
  sample at all counts as unknown (it does not stretch the last Green).
- Changing a signal's target, metric, source or unit, or its source's configuration, starts a new meaning
  (`config_version`): its state starts over, and value statistics of different meanings are not averaged together.
- Raw samples are deleted after `raw_days` only once their hour is closed; hourly rows after `hourly_days`.
- Database size: the platform signal `capacity_pct` measures the data files against the Express 10 GB limit once an
  hour and turns Amber at 70 % (never Red: history tables are not deleted; plan more disk or a larger edition). On
  other editions it stays Gray (`not_express`).
- Monthly report (`/api/v1/reports/monthly?month=YYYY-MM`): a month in the display time zone; an hour counts in the
  month it starts in. Availability leaves out unknown, held and switched-off time; a month with none of it observed
  shows no figure. The current month, and a month whose last hours are not closed yet, are marked provisional.
- One writer at a time (`ems_storage_writer`): the engine, the rollup job and such admin changes wait for each other
  briefly. Re-measure on the target server before release (`docs/storage-gate.md`, "Before release").

## When the storage database is away (S-02)
Collection does not stop. While the database cannot be reached EMS keeps collecting on the configuration it read last and holds the finished results in memory; `/api/v1/health` answers `503` and the log says `store_down`. When the database is back (and the runtime locks are confirmed, the schema checked again if they had to be retaken) the results are stored — each sample at the time it was collected, in order, once — and the state goes through them in that order, so transitions and alerts carry the real times. Log: `store_back`; one row in the audit trail (`store_outage`, actor `system`) with the period and the numbers.
- **Limit**: `buffer_max` results (setting, default 10 000 — about 2.7 hours for 60 sources collected every minute; `0` keeps nothing). Beyond it the oldest go and are counted: log `buffer_dropped`, `dropped_results` in the audit row. The buffer is memory: a restart during the outage loses what it held (`shutdown_complete` says how many).
- **A long backlog** is stored in parts of 500 results per signal and cycle; collection goes on in between and health stays `degraded` until every signal has caught up.
- **What is not reconstructed**: holds, maintenance windows, thresholds and failure classes are the ones in force when the database is back, not those of each moment in between — a maintenance window that began and ended during the outage is not applied. Samples for hours already closed (older than `accept_hours`) are kept as late samples and not evaluated, as always.
- **Notifications**: an alert that opened and closed again within the held results is history only — nothing is sent. One still open is sent once, marked `"late": true`. Delivery itself is still best effort (a notification can be lost or repeated when the process dies or the database drops between the commit and the send); a delivery queue is planned.
- **Staleness**: between two held results more than `stale_after_s` plus one collection interval apart, the signal is recorded stale (unknown) for that silence and its consecutive counts start over, as they would have live.
- **Two platforms**: if another EMS started on the database meanwhile, this one notices before it writes anything (`engine_superseded`) and stops with exit code 3.

## Testing a source before saving it
`POST /api/v1/admin/sources/test` (administrator, JSON body `{source_type, config_json, timeout_ms?, max_rows?, max_bytes?, category?, failure_overrides_json?}`) runs a draft once and stores nothing; the answer lists the samples with their class (for `category`, when given). Only requests that read are run: HTTP `GET` and `HEAD` (anything else: `422 read_only_required`, nothing is sent), SQL that passes the statement guard (`SELECT`/`WITH`, one statement, no write, control or sequence keyword — a column that is named like one goes in brackets: `[send]`). The guard catches mistakes; what guarantees that a SQL test changes nothing is the **reader login having read permissions only** (Install, step 2). Each test is one audit row (`test`, `source_draft`: the type and method, not the configuration). One test at a time.

## Hold and maintenance windows
A signal is held by its `hold_reason` or by an enabled maintenance window that covers it at the cycle time (scope: all,
service group, target or signal; the platform's own signal is never held). A hold changes only what is shown:
- collection, evaluation and recording go on (samples, and the raw state with its consecutive count, kept in the
  database — a restart continues it); the board shows Gray/hold, the signal page shows the real state under it;
- no alert opens and nothing is sent while held; an alert open when the hold starts stays open, and closes quietly at
  the moment the real state recovers (`recovered`);
- at the end the shown state is the real state at once. Still Red: the old alert closes (`hold_ended`) and a new one
  opens and is sent. Unknown Gray: its escalation time counts from the end of the hold;
- switching a signal, target or source off wins over a hold (its alerts close).
The engine looks at windows once per cycle: a window that starts and ends between two cycles is not seen.

## Diagnostics (remote support)
- **관리 → 진단** (`#/admin/diagnostics`, administrators): build (version, commit, build time), database (version, edition, round trip, clock difference to this server, size against the Express data limit of its version, schema, the start checks again), engine health and queue, every source with its collection statistics since start, signal states and Gray reasons, unresolved alerts, the last 300 log events.
- **공유용 복사** copies a text for a support conversation. It is built from safe fields only: targets, sources and signals become numbers (`source#12`), addresses become `host#1`, and database name, logins, folder paths, URLs and secret values are left out. The screen itself shows names and addresses — do not send screenshots out.
- **현장 점검** (top of the page, D2) turns what only this server can tell into codes, in three levels: *fail* (EMS cannot run as designed here), *warn* (works now; decide or fix before going live), *info* (a fact support needs). The codes go first in the share text (`verdict.fail:` …), each one is explained on the screen. They cover:
  - **the database's operation** (read with the runtime login; a missing permission is a result, not an error): `VIEW SERVER STATE` / `VIEW SERVER PERFORMANCE STATE`, connection encryption, recovery model, log reuse wait, auto close / auto shrink, data and log file growth and limit, free space on the database's volume, the age of the last full, differential and log backup of *this* database (by name and creation date, from `msdb`; a backup history is not a restore test — ask whoever owns backups), the Express data limit of the version (10 GB up to 2022, 50 GB from 2025).
  - **the write path** (RC-6): lock wait and begin-to-commit time of each signal's transaction over the last 60 minutes or 2 000 transactions (median, 95th percentile, maximum; retries by error; gave up), the cycle's length over 24 hours from the heartbeat, late samples over 24 hours, how far finalize is behind where `accept_hours` puts it, the last finalize and purge (time, rows). Percentiles below 20 measurements are shown but not judged. `ems.exe --diagnose` has no engine in memory: there the heartbeat's age in the database tells whether a running platform still saves.
  - **the Windows host**: the time zone, the session, the SHA-256 of `ems.exe` (compare with the release list) and its mark of the web (zone number only). **환경 점검 실행** (or `ems.exe --diagnose --probe-host`) also starts one Windows PowerShell (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -Command -`, the script on standard input, no shell, an environment with no EMS variable): its language mode (Constrained Language means a security policy, and DPAPI through PowerShell is not available), elevation (administrator or SYSTEM: run EMS with its own standard account), a DPAPI round trip in both scopes (`CurrentUser`, `LocalMachine`; where B5 keeps secrets), and whether an allow entry gives Everyone, Authenticated Users or Users the right to write, delete or re-permission `ems.exe`, or to add or delete files in its folder (inherit-only entries are skipped; deny entries and group membership are not evaluated — a hit means "look at the folder's permissions", not proof). It is never run by itself: a security product may record or block it — that result is what the check is for. The first DPAPI call of an account may create that account's DPAPI master key in its profile; nothing else is written. Run it from the screen of the installed EMS (the Task Scheduler account, session 0): a check from a logged-on session (`interactive_session`) can differ. Administrators only, audited before it starts, one at a time, at most 20 s.
- `ems.exe --diagnose` stays read-only and starts no process; add `--probe-host` for the PowerShell check.
- **한 번 시험** collects one source now with its saved settings and saves nothing (no sample, state or alert). One at a time; refused while the engine is collecting that source; a source that sends POST asks for confirmation. Each test is audited before the source is called (no audit row, no call). A stop does not wait for a test.
- **When EMS will not start**: `ems.exe --diagnose` (same environment as the task) prints the same share text without starting the web server or the engine and without writing anything (no database write, no log line, no folder): database reachability (error code and number), schema, start checks, whether a platform or a migration is running, and the last events of `ems.log`. Exit code 0 even when the database cannot be reached; it ends within 60 s and prints what it found by then (`db.error: diagnose_timeout`).

## Credential injection
- Credentials are **machine environment variables only**. Nothing secret goes into files, the task definition, the database or the API — the admin API rejects secret-looking keys unless they name a variable (`*_env`).
- Platform: `EMS_DB_SERVER`, `EMS_DB_PORT`, `EMS_DB_NAME`, `EMS_DB_USER`, `EMS_DB_PASSWORD` (runtime login), `EMS_PORT`, `EMS_HOST`, `EMS_LOG_DIR`, `EMS_RUN_DIR`, `EMS_SHUTDOWN_MS` (30000), `EMS_LOCK_CHECK_MS` (5000, how often a running EMS checks that it still holds its database locks). `migrate.ps1` sets `EMS_MIGRATE_USER`, `EMS_MIGRATE_PASSWORD` and (first install) `EMS_ADMIN_PASSWORD` for its one process (`EMS_MIGRATE_LOCK_MS`, 10000, is how long it waits for the schema lock); a start that still sees `EMS_ADMIN_PASSWORD` logs `admin_password_env_left`. `EMS_DB_TRUST_CERT=1` only for a self-signed DB certificate; `EMS_COOKIE_SECURE=1` behind HTTPS.
- Collectors: a source names its variables, and the names **must start with `EMS_SRC_`** (e.g. `"user_env": "EMS_SRC_READER_USER", "password_env": "EMS_SRC_READER_PASSWORD"` for SQL, `"auth": {"type": "bearer", "token_env": "EMS_SRC_APP_TOKEN"}` or `basic` with `user_env`+`password_env` for HTTP). Any other name is refused by the admin API and, if written into the database by hand, never read (the signal goes 모름 with `secret_env_forbidden`) — so a source can never reach `EMS_DB_*` or `EMS_ADMIN_PASSWORD`. HTTP headers other than credentials are limited to `accept`, `accept-language`, `cache-control`, `user-agent`, `x-request-id` (200 characters). Set them as Machine variables with typed (not pasted-into-a-file) input, the same way `install-task.ps1` does for `EMS_DB_PASSWORD`:
  `$s = Read-Host EMS_SRC_READER_PASSWORD -AsSecureString; [Environment]::SetEnvironmentVariable('EMS_SRC_READER_PASSWORD', [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)), 'Machine')`
  then `.\ops\stop.ps1; Start-ScheduledTask EMS` (a running process does not see new variables).
- A missing variable shows the signal as 모름 (Gray) with reason `secret_env_missing` — never Red.
- Rotation: set the new value, restart the task, confirm the signal returns to 정상.

## Stop
`.\ops\stop.ps1` asks the running process to stop (it writes `stop.<run_id>` into the run folder): the collection cycle in progress and a running retention batch finish their writes, collections still in flight are cancelled (not recorded as failures), and EMS exits with code 0, normally within seconds (`shutdown_complete` in the log; after `EMS_SHUTDOWN_MS` it gives up with `shutdown_timeout`, exit 1). Add `-Disable` so the watchdog trigger does not start it again. `Stop-ScheduledTask` kills the process instead — safe (every signal's writes are one transaction, the next start records the gap) but abrupt.

## Upgrade
> **Before the pilot candidate, installations are for trial only.** Until then `db/migrations/001_init.sql` may still be rewritten (earlier 001 and 002 were folded into it); a database made by an earlier build is refused at start (`schema_refused`, `hash_mismatch`) and is made again — drop it, create an empty one, run `migrate.ps1 -FirstInstall`. `db/migrations/FROZEN.json` lists the files that can no longer change; from the pilot candidate on every file is listed and the steps below apply.

1. `.\ops\stop.ps1 -Disable` — wait for `EMS stopped`.
2. Back up the database (`BACKUP DATABASE ems TO DISK = …`). Migrations are forward-only: a frozen script is never edited, every change ships as a new numbered file (CI checks the hashes in `FROZEN.json`).
3. Keep the old exe as `ems.prev.exe`; copy the new `ems.exe` in place.
4. `.\ops\migrate.ps1 -ExePath D:\ems\ems.exe -MigrateUser ems_schema` — all pending migrations and `grants.sql` in one transaction. It refuses with nothing changed (`migrate_locked`) while a platform or another migrate run holds the schema lock — every running EMS holds it — or, when there are migrations to apply, while a heartbeat is younger than two cycles + 10 s and no clean stop was recorded after it (`reason: heartbeat_recent`: a clean stop with `stop.ps1` records itself; after a crash, wait two cycles), and on `schema_refused`. Releases before B1 do not take the lock: stop them first.
   **First upgrade to B1 or later**: the runtime login must change from `db_owner` to a member of `ems_runtime` only (`ALTER ROLE db_owner DROP MEMBER ems_app; ALTER ROLE ems_runtime ADD MEMBER ems_app;` as the schema owner), or the start is refused (exit 5).
5. `Enable-ScheduledTask EMS; Start-ScheduledTask EMS`; check `ems.log` for `ready` and the summary for `restart_count` + 1 and `platform.health`.

## Rollback
- **No new migration in the release** (release note says so): `stop.ps1 -Disable`, put `ems.prev.exe` back as `ems.exe`, enable and start.
- **With a new migration**: `stop.ps1 -Disable`, restore the database backup from the upgrade step, put the old exe back, enable and start. An old exe on the new schema refuses to start (`schema_newer`). Samples collected since the upgrade are lost; transitions and alerts before it are kept in the backup.
- Uninstall: `.\ops\install-task.ps1 -Uninstall` (removes the task; environment variables stay — remove them by hand).

## Retention (automatic)
Every hour the completed hours are rolled up (each hour in its own transaction, progress kept in `rollup_hour_utc` / `rollup_mark_utc`; samples that arrive late for an already rolled hour are added on the next run). Daily at `retention_hour_local` (03 KST) raw older than `raw_days` (30, whole hours) is deleted — only rows the rollup progress marks show as reflected, whether or not their hourly row is still kept — then hourly older than `hourly_days` (730) and heartbeats older than `heartbeat_days` (7), in batches of `retention_batch`. `hourly_days` may be shorter than `raw_days`; each is kept for its own period. Limits: days ≥ 1, `retention_batch` 100..100000, `retention_hour_local` 0..23; the progress settings are system-managed. Transitions, alerts and the audit log are never deleted. Settings are under 관리 → settings.
