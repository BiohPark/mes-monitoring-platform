<#
.SYNOPSIS
  Put the build that was installed before the last upgrade back, from the record upgrade.ps1 kept (upgrade.json,
  ems.prev.exe, ops.prev\).

.DESCRIPTION
  Run in an elevated Windows PowerShell from the installation folder (.\ops\rollback.ps1).
  1. Stops EMS and disables its task.
  2. Asks the old executable what it finds in the database. When the upgrade applied a migration the old build does not
     know (schema_newer), the database must first be restored from the backup the upgrade made — a DBA step, never done
     by a script: this prints the T-SQL with the recorded file and stops (exit 6). Everything written after that backup
     is lost by the restore. When the DBA has restored it, run this again with -AfterRestore.
  3. Puts ems.prev.exe and ops.prev\ back, re-applies the old build's grants (its migrate run: no schema change), enables
     and starts the task if it was enabled before the upgrade, and waits until EMS says ready.
  Exit 0 rolled back · 6 a restore is needed first · 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\rollback.ps1 -MigrateUser ems_schema
  .\ops\rollback.ps1 -MigrateUser ems_schema -AfterRestore
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Split-Path -Parent $PSScriptRoot),
  [string]$TaskName = 'EMS',
  [string]$MigrateUser = 'ems_schema',
  [switch]$AfterRestore,   # (said for the record: the check below finds out by itself whether the restore was done)
  [switch]$TrustServerCert,
  [Security.SecureString]$MigratePassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-EmsShare 'rollback'
$script:exit = 1
$LogDir = [Environment]::GetEnvironmentVariable('EMS_LOG_DIR', 'Machine'); if (-not $LogDir) { $LogDir = 'C:\ProgramData\EMS\logs' }

function Invoke-Steps {
  if (-not (Test-EmsElevated)) { Add-EmsStep $share 'record' 'fail' 'not_elevated'; return }
  $recordFile = Join-Path $InstallDir 'upgrade.json'
  if (-not (Test-Path -LiteralPath $recordFile)) { Write-Host "no upgrade record in $InstallDir"; Add-EmsStep $share 'record' 'fail' 'no_record'; return }
  $rec = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json
  Set-EmsShareVersion $share ([string]$rec.old_build)
  $exe = Join-Path $InstallDir 'ems.exe'; $prev = Join-Path $InstallDir 'ems.prev.exe'; $prevOps = Join-Path $InstallDir 'ops.prev'
  if (-not (Test-Path -LiteralPath $prev) -or -not (Test-Path -LiteralPath $prevOps)) { Write-Host 'ems.prev.exe or ops.prev is missing'; Add-EmsStep $share 'record' 'fail' 'file_missing'; return }
  Add-EmsStep $share 'record' 'ok'

  & (Join-Path $InstallDir 'ops\stop.ps1') -TaskName $TaskName -Disable
  $sx = $LASTEXITCODE
  Add-EmsStep $share 'stop' $(if ($sx -eq 0) { 'ok' } else { 'warn' }) $(if ($sx -eq 0) { $null } else { 'hard_kill' })

  # what the old build finds in the database now
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }
  $db = Get-EmsDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
  $st = Invoke-EmsExe $prev @('--schema-status') ($db + @{ EMS_MIGRATE_USER = $MigrateUser; EMS_MIGRATE_PASSWORD = (ConvertFrom-EmsSecure $MigratePassword); EMS_LOG_DIR = $LogDir }) -Capture
  $status = ConvertFrom-EmsKv $st.out
  if ($st.exit -ne 0) { Add-EmsStep $share 'record' 'fail' "exit_$($st.exit)"; return }
  if ($status.problems -match 'schema_newer') {
    Add-EmsStep $share 'rollback' 'fail' 'restore_needed'
    $b = $rec.backup
    $qn = '[' + ([string]$rec.db_name -replace '\]', ']]') + ']'
    if (-not $b) { Write-Host 'the upgrade applied a migration and made no backup: restore the database from the site''s own backup taken before the upgrade, then run this again with -AfterRestore'; $script:exit = 6; return }
    $file = ([string]$b.file) -replace "'", "''"
    Write-Host @"

The old build cannot run on the upgraded schema. A DBA restores the database from the backup the upgrade made
(backup set $($b.backup_set_id), schema version $($b.schema_version), SHA-256 $($b.sha256)). EMS is stopped and its task
disabled. Everything EMS recorded after that backup is lost. On the SQL Server, as a server administrator:

  USE master;
  RESTORE HEADERONLY FROM DISK = N'$file';            -- check: DatabaseName $($rec.db_name), one backup set, IsCopyOnly 1
  ALTER DATABASE $qn SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  RESTORE DATABASE $qn FROM DISK = N'$file' WITH FILE = 1, REPLACE, CHECKSUM, RECOVERY;
  ALTER DATABASE $qn SET MULTI_USER;

Then: .\ops\rollback.ps1 -AfterRestore
"@
    $script:exit = 6; return
  }
  if ($status.problems -ne '-') { Write-Host "the old build refuses this database: $($status.problems)"; Add-EmsStep $share 'rollback' 'fail' 'schema_refused'; return }

  # put the old files back
  Copy-Item -LiteralPath $prev -Destination $exe -Force
  $ops = Join-Path $InstallDir 'ops'
  Remove-Item -LiteralPath $ops -Recurse -Force
  Copy-Item -LiteralPath $prevOps -Destination $ops -Recurse -Force
  foreach ($f in 'build-info.json', 'SHA256SUMS') { $p = Join-Path $InstallDir "$f.prev"; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination (Join-Path $InstallDir $f) -Force } }
  Add-EmsStep $share 'swap' 'ok'

  # the old build's grants (a newer grants.sql may have taken one away that it needs)
  # (the executable itself, not the old migrate.ps1: a release older than this script takes other parameters)
  $since = (Get-Date).ToUniversalTime()
  $mr = Invoke-EmsExe $exe @('--migrate-only') ($db + @{ EMS_MIGRATE_USER = $MigrateUser; EMS_MIGRATE_PASSWORD = (ConvertFrom-EmsSecure $MigratePassword); EMS_LOG_DIR = $LogDir; EMS_ADMIN_PASSWORD = $null })
  $mx = $mr.exit
  if ($mx -ne 0) { Add-EmsStep $share 'grants' 'fail' (Get-EmsRunCode $LogDir $since $mx); return }
  Add-EmsStep $share 'grants' 'ok'

  $since = (Get-Date).ToUniversalTime()
  if ($rec.task_enabled) {
    Enable-ScheduledTask -TaskName $TaskName | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    $r = Wait-EmsReady $LogDir $since 180
    if (-not $r.ok) { Add-EmsStep $share 'ready' 'fail' $r.code; return }
    Add-EmsStep $share 'ready' 'ok'
  } else { Add-EmsStep $share 'start' 'skip' }
  $rec.phase = 'rolled_back'; $rec.updated_utc = (Get-Date).ToUniversalTime().ToString('o')
  $rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordFile -Encoding UTF8
  $script:exit = 0
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-EmsStep $share 'other' 'fail' 'fatal'
} finally { Write-EmsShare $share $script:exit }
exit $script:exit
