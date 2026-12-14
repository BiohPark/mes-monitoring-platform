<#
.SYNOPSIS
  Upgrade an installed EMS from a new release folder: check it, record what is there, back up the database while the old
  EMS still runs, stop it, keep the old executable and scripts, copy, migrate, start, wait until it is ready.

.DESCRIPTION
  Run in an elevated Windows PowerShell from the NEW release folder (.\ops\upgrade.ps1). The record (upgrade.json in the
  installation folder; no secret in it) is written first and updated after each phase, so ops\rollback.ps1 knows what
  happened: the old build, whether the task was enabled, the schema version before, the backup (file, backup set id,
  SHA-256 when readable here).
  - A failure BEFORE the new files are copied puts the old EMS back as it was (enabled and started if it was).
  - A failure AFTER that says which rollback applies; nothing is undone silently.
  - -NoBackup is accepted only when the new release brings no migration (then a rollback never needs a restore).
  Exit 0 upgraded · 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\upgrade.ps1 -MigrateUser ems_schema
  .\ops\upgrade.ps1 -MigrateUser ems_schema -BackupFolder 'E:\SQLBackup\EMS'
#>
[CmdletBinding()]
param(
  [string]$From = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'EMS'),
  [string]$TaskName = 'EMS',
  [string]$MigrateUser = 'ems_schema',
  [string]$BackupFolder,
  [switch]$NoBackup,
  [switch]$SkipVerify,
  [switch]$TrustServerCert,
  [Security.SecureString]$MigratePassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-EmsShare 'upgrade'
Set-EmsShareVersion $share (Get-EmsBuild $From)
$script:exit = 1
$recordFile = Join-Path $InstallDir 'upgrade.json'
$script:rec = $null
function Save-Record([string]$Phase) { $script:rec.phase = $Phase; $script:rec.updated_utc = (Get-Date).ToUniversalTime().ToString('o'); $script:rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordFile -Encoding UTF8 }
$LogDir = [Environment]::GetEnvironmentVariable('EMS_LOG_DIR', 'Machine'); if (-not $LogDir) { $LogDir = 'C:\ProgramData\EMS\logs' }

function Invoke-Steps {
  if (-not (Test-EmsElevated)) { Add-EmsStep $share 'verify' 'fail' 'not_elevated'; return }
  $exe = Join-Path $InstallDir 'ems.exe'; $newExe = Join-Path $From 'ems.exe'
  if (-not (Test-Path -LiteralPath $exe)) { Write-Host "no EMS installed in $InstallDir"; Add-EmsStep $share 'verify' 'fail' 'file_missing'; return }
  if ($SkipVerify) { Add-EmsStep $share 'verify' 'skip' } else {
    & (Join-Path $PSScriptRoot 'verify-release.ps1') -Folder $From -NoShare
    $v = $LASTEXITCODE
    if ($v -ne 0) { Add-EmsStep $share 'verify' 'fail' $(if ($v -eq 2) { 'sha_mismatch' } elseif ($v -eq 4) { 'motw_blocked' } else { 'file_missing' }); return }
    Add-EmsStep $share 'verify' 'ok'
  }
  if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $newExe -Algorithm SHA256).Hash) { Add-EmsStep $share 'copy' 'skip' 'same_build'; $script:exit = 0; return }

  # 1. the record, before anything changes
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }
  $db = Get-EmsDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
  $st = Invoke-EmsExe $newExe @('--schema-status') ($db + @{ EMS_MIGRATE_USER = $MigrateUser; EMS_MIGRATE_PASSWORD = (ConvertFrom-EmsSecure $MigratePassword); EMS_LOG_DIR = $LogDir }) -Capture
  $status = ConvertFrom-EmsKv $st.out
  if ($st.exit -ne 0 -or -not $status.applied_max) { Add-EmsStep $share 'record' 'fail' "exit_$($st.exit)"; return }
  if ($status.problems -ne '-') { Write-Host "the database does not fit the new release: $($status.problems)"; Add-EmsStep $share 'record' 'fail' 'schema_refused'; return }
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $script:rec = [ordered]@{ old_build = (Get-EmsBuild $InstallDir); new_build = (Get-EmsBuild $From); task_enabled = [bool]($t -and $t.State -ne 'Disabled');
    schema_version_before = [int]$status.applied_max; migrations_pending = [int]$status.pending; backup = $null; phase = $null; updated_utc = $null;
    db_server = $db.EMS_DB_SERVER; db_name = $db.EMS_DB_NAME }
  Save-Record 'recorded'
  Add-EmsStep $share 'record' 'ok'

  # 2. backup while the old EMS runs
  if ($NoBackup) {
    if ($script:rec.migrations_pending -gt 0) { Write-Host "the new release brings $($script:rec.migrations_pending) migration(s): a backup is required"; Add-EmsStep $share 'backup' 'fail' 'has_migrations'; return }
    Add-EmsStep $share 'backup' 'skip' 'no_backup'
  } else {
    $b = Invoke-EmsBackup $exe $db $MigrateUser $MigratePassword $BackupFolder $LogDir
    if ($b.exit -ne 0) { Add-EmsStep $share 'backup' 'fail' $(if ($b.exit -eq 3) { 'backup_locked' } else { "exit_$($b.exit)" }); return }
    $script:rec.backup = [ordered]@{ file = $b.kv.file; backup_set_id = $b.kv.backup_set_id; sha256 = $b.kv.sha256; schema_version = $b.kv.schema_version; first_lsn = $b.kv.first_lsn; last_lsn = $b.kv.last_lsn }
    Save-Record 'backed_up'
    Add-EmsStep $share 'backup' 'ok'
  }

  # 3. stop; a hard stop leaves the heartbeat unclosed: the migration below waits it out
  & (Join-Path $InstallDir 'ops\stop.ps1') -TaskName $TaskName -Disable
  $sx = $LASTEXITCODE
  Add-EmsStep $share 'stop' $(if ($sx -eq 0) { 'ok' } else { 'warn' }) $(if ($sx -eq 0) { $null } else { 'hard_kill' })
  Save-Record 'stopped'
  $restoreOld = {
    if ($script:rec.task_enabled) { Enable-ScheduledTask -TaskName $TaskName | Out-Null; Start-ScheduledTask -TaskName $TaskName; Add-EmsStep $share 'start' 'ok' 'old_build_started' }
    Save-Record 'reverted'
  }

  # 4. keep the old executable and scripts, copy the new ones
  try {
    Copy-Item -LiteralPath $exe -Destination (Join-Path $InstallDir 'ems.prev.exe') -Force
    $prevOps = Join-Path $InstallDir 'ops.prev'
    if (Test-Path -LiteralPath $prevOps) { Remove-Item -LiteralPath $prevOps -Recurse -Force }
    Copy-Item -LiteralPath (Join-Path $InstallDir 'ops') -Destination $prevOps -Recurse -Force
    foreach ($f in 'build-info.json', 'SHA256SUMS') { $p = Join-Path $InstallDir $f; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination "$p.prev" -Force } }
    Save-Record 'kept'
  } catch { Write-Host "could not keep the old files: $($_.Exception.Message)"; Add-EmsStep $share 'swap' 'fail' 'copy_failed'; & $restoreOld; return }
  try {
    foreach ($f in Get-ChildItem -LiteralPath $From -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir -Force }
    foreach ($d in 'ops', 'docs') { if (Test-Path -LiteralPath (Join-Path $From $d)) { Copy-Item -LiteralPath (Join-Path $From $d) -Destination $InstallDir -Recurse -Force } }
  } catch { Write-Host "copy failed: $($_.Exception.Message) — run .\ops\rollback.ps1 from $InstallDir"; Add-EmsStep $share 'copy' 'fail' 'copy_failed'; Save-Record 'copy_failed'; return }
  Save-Record 'copied'
  Add-EmsStep $share 'copy' 'ok'

  # 5. migrate (a hard stop: wait until the dead platform's heartbeat is old enough — at most a few minutes)
  $mig = $null
  for ($i = 0; $i -lt 6; $i++) {
    $since = (Get-Date).ToUniversalTime()
    $env:EMS_LOG_DIR = $LogDir
    try { & (Join-Path $InstallDir 'ops\migrate.ps1') -ExePath $exe -MigrateUser $MigrateUser -MigratePassword $MigratePassword -TrustServerCert:$TrustServerCert; $mx = $LASTEXITCODE } finally { Remove-Item Env:EMS_LOG_DIR -ErrorAction SilentlyContinue }
    $mig = if ($mx -eq 0) { 'ok' } else { Get-EmsRunCode $LogDir $since $mx }
    if ($mig -ne 'migrate_locked') { break }
    Start-Sleep -Seconds 30
  }
  if ($mig -ne 'ok') { Write-Host 'the migration did not run (nothing changed in the database): run .\ops\rollback.ps1 to put the old build back'; Add-EmsStep $share 'migrate' 'fail' $mig; Save-Record 'migrate_failed'; return }
  Save-Record 'migrated'
  Add-EmsStep $share 'migrate' 'ok'

  # 6. start, and wait for the new build to say ready
  $since = (Get-Date).ToUniversalTime()
  Enable-ScheduledTask -TaskName $TaskName | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  $r = Wait-EmsReady $LogDir $since 180
  if (-not $r.ok) { Write-Host 'the new build did not start: see ems.log; .\ops\rollback.ps1 puts the old one back'; Add-EmsStep $share 'ready' 'fail' $r.code; Save-Record 'start_failed'; return }
  Add-EmsStep $share 'ready' 'ok'
  Save-Record 'done'
  $script:exit = 0
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-EmsStep $share 'other' 'fail' 'fatal'
} finally { Write-EmsShare $share $script:exit }
exit $script:exit
