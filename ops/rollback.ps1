<#
.SYNOPSIS
  Put the build that was installed before the last upgrade back, from the record upgrade.ps1 kept (upgrade.json and the
  old release in prev\).

.DESCRIPTION
  Run in an elevated Windows PowerShell from the installation folder (.\ops\rollback.ps1).
  1. Checks the record against what is there: prev\mmp.exe must be the file the upgrade kept (SHA-256), the machine
     settings must name the database the upgrade worked on. Then stops MMP and disables its task.
  2. Reads the database's schema version (with the installed executable) and compares it with the version before the
     upgrade. Higher: the upgrade applied a migration the old build does not know, and the database must first be
     restored from the backup the upgrade made - a DBA step, never done by a script: this prints the T-SQL with the
     recorded file and stops (exit 6). Everything written after that backup is lost by the restore. When the DBA has
     restored it, run this again with -AfterRestore. Lower: restored from another backup - refused.
  3. Puts the old release back (every file of it, so its SHA256SUMS holds again), re-applies the old build's grants (its migrate run: no schema change), enables
     and starts the task if it was enabled before the upgrade, and waits until MMP says ready.
  Exit 0 rolled back - 6 a restore is needed first - 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\rollback.ps1 -MigrateUser mmp_schema
  .\ops\rollback.ps1 -MigrateUser mmp_schema -AfterRestore
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Split-Path -Parent $PSScriptRoot),
  [string]$TaskName = 'MMP',
  [string]$MigrateUser = 'mmp_schema',
  [switch]$AfterRestore,   # (said for the record: the check below finds out by itself whether the restore was done)
  [switch]$TrustServerCert,
  [Security.SecureString]$MigratePassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-MmpShare 'rollback'
$script:exit = 1
$LogDir = Get-MmpSetting 'MMP_LOG_DIR' 'C:\ProgramData\MMP\logs'

function Invoke-Steps {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'record' 'fail' 'not_elevated'; return }
  $recordFile = Join-Path $InstallDir 'upgrade.json'
  if (-not (Test-Path -LiteralPath $recordFile)) { Write-Host "no upgrade record in $InstallDir"; Add-MmpStep $share 'record' 'fail' 'no_record'; return }
  $rec = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json
  if ([string]$rec.phase -eq 'rolled_back') { Write-Host 'this upgrade was already rolled back'; Add-MmpStep $share 'record' 'skip' 'no_record'; $script:exit = 0; return }
  Set-MmpShareVersion $share ([string]$rec.old_build)
  $exe = Join-Path $InstallDir 'mmp.exe'; $prevDir = Join-Path $InstallDir 'prev'; $prev = Join-Path $prevDir 'mmp.exe'
  if (-not (Test-Path -LiteralPath $prev)) { Write-Host 'the old release (prev\mmp.exe) is missing'; Add-MmpStep $share 'record' 'fail' 'file_missing'; return }
  # the kept executable must be the one this record kept (a later attempt that stopped early never replaced it)
  if (-not $rec.prev_sha256 -or (Get-FileHash -LiteralPath $prev -Algorithm SHA256).Hash -ne [string]$rec.prev_sha256) { Write-Host 'prev\mmp.exe is not the one the upgrade record kept'; Add-MmpStep $share 'record' 'fail' 'prev_changed'; return }
  # and the database must be the one the upgrade worked on
  $db = Get-MmpDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
  if ($db.MMP_DB_SERVER -ne [string]$rec.db_server -or $db.MMP_DB_NAME -ne [string]$rec.db_name -or ($rec.db_port -and $db.MMP_DB_PORT -ne [string]$rec.db_port)) { Write-Host "the machine settings name another database than the upgrade record ($($rec.db_name))"; Add-MmpStep $share 'record' 'fail' 'wrong_database'; return }
  # a build from before the settings file reads the machine environment only; under a task that starts it with
  # --settings it would run on stale or missing settings. Checked before anything is stopped or swapped.
  $knows = Select-String -LiteralPath (Join-Path $prevDir 'ops\common.ps1') -Pattern 'Read-MmpEnvFile' -Quiet -ErrorAction SilentlyContinue
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $knows -and $t -and @($t.Actions | Where-Object { "$($_.Arguments)" -match '--settings' }).Count) {
    Write-Host 'the kept build is from before the settings file, and this installation has been switched to one since: it cannot be put back as it is.'
    Write-Host 'Install that release again from its own folder if it is needed (its install-task.ps1 writes the machine variables it reads).'
    Add-MmpStep $share 'record' 'fail' 'rollback_incompatible'; return
  }
  # a setting the old build does not know: it would refuse to start on it (env_file_invalid). Its own documentation names
  # every setting it reads. Said here, before anything is stopped.
  $oldDoc = Join-Path $prevDir 'docs\operations.md'
  if ($knows -and (Test-Path -LiteralPath $script:MmpEnvFile) -and (Test-Path -LiteralPath $oldDoc)) {
    $doc = [IO.File]::ReadAllText($oldDoc)
    # (every name of the file, one without a value too: the executable refuses it by its name)
    $names = @([IO.File]::ReadAllLines($script:MmpEnvFile) | Where-Object { $_ -match '^\s*([A-Z][A-Z0-9_]*)\s*=' } | ForEach-Object { $Matches[1] })
    $newer = @($names | Where-Object { $doc -notmatch "\b$_\b" })
    if ($newer.Count) {
      Write-Host "the old build does not know these settings and would not start: $($newer -join ', ')"
      Write-Host "take their lines out of $script:MmpEnvFile (keep a copy), then run this again"
      Add-MmpStep $share 'record' 'fail' 'settings_newer'; return
    }
  }
  Add-MmpStep $share 'record' 'ok'

  & (Join-Path $InstallDir 'ops\stop.ps1') -TaskName $TaskName -Disable
  $sx = $LASTEXITCODE
  Add-MmpStep $share 'stop' $(if ($sx -eq 0) { 'ok' } else { 'warn' }) $(if ($sx -eq 0) { $null } else { 'hard_kill' })

  # what is in the database now, read by the installed (new) executable: the old one may not know --schema-status
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }
  $st = Invoke-MmpExe $exe @('--schema-status') ($db + @{ MMP_MIGRATE_USER = $MigrateUser; MMP_MIGRATE_PASSWORD = (ConvertFrom-MmpSecure $MigratePassword); MMP_LOG_DIR = $LogDir }) -Capture
  $status = ConvertFrom-MmpKv $st.out
  if ($st.exit -ne 0 -or -not $status.applied_max) { Add-MmpStep $share 'record' 'fail' "exit_$($st.exit)"; return }
  $now = [int]$status.applied_max; $before = [int]$rec.schema_version_before
  if ($now -gt $before) {
    Add-MmpStep $share 'rollback' 'fail' 'restore_needed'
    $b = $rec.backup
    $qn = '[' + ([string]$rec.db_name -replace '\]', ']]') + ']'
    if (-not $b) { Write-Host 'the upgrade applied a migration and made no backup: restore the database from the site''s own backup taken before the upgrade, then run this again with -AfterRestore'; $script:exit = 6; return }
    $file = ([string]$b.file) -replace "'", "''"
    Write-Host @"

The old build cannot run on the upgraded schema (version $now, before the upgrade $before). A DBA restores the database
from the backup the upgrade made (backup set $($b.backup_set_id), schema version $($b.schema_version), SHA-256 $($b.sha256)).
MMP is stopped and its task disabled. Everything MMP recorded after that backup is lost. On the SQL Server, as a server
administrator:

  USE master;
  RESTORE HEADERONLY FROM DISK = N'$file';            -- check: DatabaseName $($rec.db_name), one backup set, IsCopyOnly 1
  ALTER DATABASE $qn SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  RESTORE DATABASE $qn FROM DISK = N'$file' WITH FILE = 1, REPLACE, CHECKSUM, RECOVERY;
  ALTER DATABASE $qn SET MULTI_USER;

Then: .\ops\rollback.ps1 -AfterRestore
"@
    $script:exit = 6; return
  }
  # a restore from another point in time (an older backup) would let the old build migrate it forward again: refuse
  if ($now -lt $before) { Write-Host "the database is at schema version $now, the upgrade started at ${before} - it was restored from another backup"; Add-MmpStep $share 'rollback' 'fail' 'wrong_recovery_point'; return }

  # put the old files back
  # the new release's files go (a file only it had would not be in the old SHA256SUMS), the old ones come back
  foreach ($f in Get-ChildItem -LiteralPath $InstallDir -File) { if ($f.Name -notlike 'upgrade*.json') { Remove-Item -LiteralPath $f.FullName -Force } }
  foreach ($d in 'ops', 'docs') { $p = Join-Path $InstallDir $d; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } }
  foreach ($f in Get-ChildItem -LiteralPath $prevDir -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir }
  foreach ($d in 'ops', 'docs') { $p = Join-Path $prevDir $d; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $InstallDir -Recurse } }
  Add-MmpStep $share 'swap' 'ok'

  # the old build's grants (a newer grants.sql may have taken one away that it needs)
  # (the executable itself, not the old migrate.ps1: a release older than this script takes other parameters)
  $since = (Get-Date).ToUniversalTime()
  $mr = Invoke-MmpExe $exe @('--migrate-only') ($db + @{ MMP_MIGRATE_USER = $MigrateUser; MMP_MIGRATE_PASSWORD = (ConvertFrom-MmpSecure $MigratePassword); MMP_LOG_DIR = $LogDir; MMP_ADMIN_PASSWORD = $null })
  $mx = $mr.exit
  if ($mx -ne 0) { Add-MmpStep $share 'grants' 'fail' (Get-MmpRunCode $LogDir $since $mx); return }
  Add-MmpStep $share 'grants' 'ok'

  $since = (Get-Date).ToUniversalTime()
  if ($rec.task_enabled) {
    Enable-ScheduledTask -TaskName $TaskName | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    $r = Wait-MmpReady $LogDir $since 180
    if (-not $r.ok) { Add-MmpStep $share 'ready' 'fail' $r.code; return }
    Add-MmpStep $share 'ready' 'ok'
  } else { Add-MmpStep $share 'start' 'skip' }
  $rec.phase = 'rolled_back'; $rec.updated_utc = (Get-Date).ToUniversalTime().ToString('o')
  $rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordFile -Encoding UTF8
  $script:exit = 0
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-MmpStep $share 'other' 'fail' 'fatal'
} finally { Write-MmpShare $share $script:exit }
exit $script:exit
