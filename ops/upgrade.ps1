<#
.SYNOPSIS
  Upgrade an installed MMP from a new release folder: check it, record what is there, back up the database while the old
  MMP still runs, stop it, keep the old executable and scripts, copy, migrate, start, wait until it is ready.

.DESCRIPTION
  Run in an elevated Windows PowerShell from the NEW release folder (.\ops\upgrade.ps1).
  The record of an attempt is written to upgrade.pending.json in the installation folder first; when the old files have
  been kept (the whole old release in prev\) it becomes upgrade.json - the record ops\rollback.ps1 trusts - with the SHA-256 of
  the kept and the new executable. A failed attempt before that point never replaces the record of the last real upgrade.
  No secret is in either file.
  - The backup is made by the NEW executable (mmp.exe --backup) while the old MMP still runs.
  - A failure BEFORE the new files are copied puts the old MMP back as it was (enabled and started if it was).
  - A failure AFTER that stops and says so; run this again with -Resume (migrate and start), or ops\rollback.ps1.
  - -NoBackup is accepted only when the new release brings no migration (then a rollback never needs a restore).
  Exit 0 upgraded - 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\upgrade.ps1 -MigrateUser mmp_schema
  .\ops\upgrade.ps1 -MigrateUser mmp_schema -BackupFolder 'E:\SQLBackup\MMP'
  .\ops\upgrade.ps1 -MigrateUser mmp_schema -Resume      # after a failure once the new files were copied
#>
[CmdletBinding()]
param(
  [string]$From = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'MMP'),
  [string]$TaskName = 'MMP',
  [string]$MigrateUser = 'mmp_schema',
  [string]$BackupFolder,
  [switch]$NoBackup,
  [switch]$Resume,
  [switch]$SkipVerify,
  [switch]$TrustServerCert,
  [Security.SecureString]$MigratePassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-MmpShare 'upgrade'
Set-MmpShareVersion $share (Get-MmpBuild $From)
$script:exit = 1
$recordFile = Join-Path $InstallDir 'upgrade.json'
$pendingFile = Join-Path $InstallDir 'upgrade.pending.json'
$script:rec = $null
$script:recFile = $pendingFile
function Save-Record([string]$Phase) {
  $script:rec.phase = $Phase; $script:rec.updated_utc = (Get-Date).ToUniversalTime().ToString('o')
  $script:rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $script:recFile -Encoding UTF8
}
$LogDir = Get-MmpSetting 'MMP_LOG_DIR' 'C:\ProgramData\MMP\logs'
$Incomplete = @('copied', 'copy_failed', 'migrate_failed', 'migrated', 'start_failed')

function Invoke-Migrate($exe) {
  # the database is the one this attempt recorded (and backed up): not whatever the settings say by now
  # (what the migrate run prints goes to the console, not into this function's result)
  # a hard stop leaves the heartbeat unclosed: wait until the dead platform's heartbeat is old enough (a few minutes at most)
  $mig = $null
  for ($i = 0; $i -lt 6; $i++) {
    $since = (Get-Date).ToUniversalTime()
    $env:MMP_LOG_DIR = $LogDir
    try { & (Join-Path $InstallDir 'ops\migrate.ps1') -ExePath $exe -MigrateUser $MigrateUser -MigratePassword $MigratePassword -TrustServerCert:$TrustServerCert -DbServer ([string]$script:rec.db_server) -DbPort ([int]$script:rec.db_port) -DbName ([string]$script:rec.db_name) | Out-Host; $mx = $LASTEXITCODE } finally { Remove-Item Env:MMP_LOG_DIR -ErrorAction SilentlyContinue }
    $mig = if ($mx -eq 0) { 'ok' } else { Get-MmpRunCode $LogDir $since $mx }
    if ($mig -ne 'migrate_locked') { break }
    Start-Sleep -Seconds 30
  }
  return $mig
}
function Invoke-MigrateAndStart($exe) {
  $mig = Invoke-Migrate $exe
  if ($mig -ne 'ok') { Write-Host 'the migration did not run (nothing changed in the database): fix the cause and run this again with -Resume, or run .\ops\rollback.ps1'; Add-MmpStep $share 'migrate' 'fail' $mig; Save-Record 'migrate_failed'; return }
  Save-Record 'migrated'
  Add-MmpStep $share 'migrate' 'ok'
  $since = (Get-Date).ToUniversalTime()
  Enable-ScheduledTask -TaskName $TaskName | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  $r = Wait-MmpReady $LogDir $since 180
  if (-not $r.ok) { Write-Host 'the new build did not start: see mmp.log; .\ops\rollback.ps1 puts the old one back'; Add-MmpStep $share 'ready' 'fail' $r.code; Save-Record 'start_failed'; return }
  Add-MmpStep $share 'ready' 'ok'
  Save-Record 'done'
  $script:exit = 0
}

function Invoke-Steps {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'verify' 'fail' 'not_elevated'; return }
  $exe = Join-Path $InstallDir 'mmp.exe'; $newExe = Join-Path $From 'mmp.exe'
  if (-not (Test-Path -LiteralPath $exe)) { Write-Host "no MMP installed in $InstallDir"; Add-MmpStep $share 'verify' 'fail' 'file_missing'; return }
  if ($SkipVerify) { Add-MmpStep $share 'verify' 'skip' } else {
    & (Join-Path $PSScriptRoot 'verify-release.ps1') -Folder $From -NoShare
    $v = $LASTEXITCODE
    if ($v -ne 0) { Add-MmpStep $share 'verify' 'fail' $(if ($v -eq 2) { 'sha_mismatch' } elseif ($v -eq 4) { 'motw_blocked' } else { 'file_missing' }); return }
    Add-MmpStep $share 'verify' 'ok'
  }
  $newHash = (Get-FileHash -LiteralPath $newExe -Algorithm SHA256).Hash
  $last = $null; if (Test-Path -LiteralPath $recordFile) { $last = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json }
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }

  # an attempt that stopped after the new files were copied: finish it (-Resume) or say so - never "nothing to do"
  if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -eq $newHash) {
    if ($last -and $Incomplete -contains [string]$last.phase -and [string]$last.new_sha256 -eq $newHash) {
      if (-not $Resume) { Write-Host "the last upgrade to this build stopped at '$($last.phase)': run this again with -Resume, or .\ops\rollback.ps1"; Add-MmpStep $share 'copy' 'fail' 'upgrade_incomplete'; return }
      $script:rec = $last; $script:recFile = $recordFile
      # the settings must still name the database this attempt recorded and backed up
      $now = Get-MmpDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
      if ($now.MMP_DB_SERVER -ne [string]$last.db_server -or $now.MMP_DB_NAME -ne [string]$last.db_name -or $now.MMP_DB_PORT -ne [string]$last.db_port) { Write-Host 'the settings name another database than the one this upgrade recorded: put them back, or roll back'; Add-MmpStep $share 'record' 'fail' 'wrong_database'; return }
      Add-MmpStep $share 'copy' 'skip' 'resumed'
      Invoke-MigrateAndStart $exe
      return
    }
    Add-MmpStep $share 'copy' 'skip' 'same_build'; $script:exit = 0; return
  }
  if ($Resume) { Write-Host 'nothing to resume: the installed build is not the one in this folder'; Add-MmpStep $share 'copy' 'fail' 'no_record'; return }

  # 1. the record of this attempt (pending until the old files are kept)
  $db = Get-MmpDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
  $st = Invoke-MmpExe $newExe @('--schema-status') ($db + @{ MMP_MIGRATE_USER = $MigrateUser; MMP_MIGRATE_PASSWORD = (ConvertFrom-MmpSecure $MigratePassword); MMP_LOG_DIR = $LogDir }) -Capture
  $status = ConvertFrom-MmpKv $st.out
  if ($st.exit -ne 0 -or -not $status.applied_max) { Add-MmpStep $share 'record' 'fail' "exit_$($st.exit)"; return }
  if ($status.problems -ne '-') { Write-Host "the database does not fit the new release: $($status.problems)"; Add-MmpStep $share 'record' 'fail' 'schema_refused'; return }
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $script:rec = [ordered]@{ old_build = (Get-MmpBuild $InstallDir); new_build = (Get-MmpBuild $From); task_enabled = [bool]($t -and $t.State -ne 'Disabled');
    schema_version_before = [int]$status.applied_max; migrations_pending = [int]$status.pending; backup = $null;
    prev_sha256 = $null; new_sha256 = $newHash; phase = $null; updated_utc = $null;
    db_server = $db.MMP_DB_SERVER; db_port = $db.MMP_DB_PORT; db_name = $db.MMP_DB_NAME }
  Save-Record 'recorded'
  Add-MmpStep $share 'record' 'ok'

  # 2. backup while the old MMP runs (by the new executable: an old one may not know --backup)
  if ($NoBackup) {
    if ($script:rec.migrations_pending -gt 0) { Write-Host "the new release brings $($script:rec.migrations_pending) migration(s): a backup is required"; Add-MmpStep $share 'backup' 'fail' 'has_migrations'; return }
    Add-MmpStep $share 'backup' 'skip' 'no_backup'
  } else {
    $b = Invoke-MmpBackup $newExe $db $MigrateUser $MigratePassword $BackupFolder $LogDir
    if ($b.exit -ne 0) { Add-MmpStep $share 'backup' 'fail' $(if ($b.exit -eq 3) { 'backup_locked' } else { "exit_$($b.exit)" }); return }
    $script:rec.backup = [ordered]@{ file = $b.kv.file; backup_set_id = $b.kv.backup_set_id; sha256 = $b.kv.sha256; schema_version = $b.kv.schema_version; first_lsn = $b.kv.first_lsn; last_lsn = $b.kv.last_lsn }
    Save-Record 'backed_up'
    Add-MmpStep $share 'backup' 'ok'
  }

  # 3. stop
  & (Join-Path $InstallDir 'ops\stop.ps1') -TaskName $TaskName -Disable
  $sx = $LASTEXITCODE
  Add-MmpStep $share 'stop' $(if ($sx -eq 0) { 'ok' } else { 'warn' }) $(if ($sx -eq 0) { $null } else { 'hard_kill' })
  Save-Record 'stopped'
  $restoreOld = {
    if ($script:rec.task_enabled) { Enable-ScheduledTask -TaskName $TaskName | Out-Null; Start-ScheduledTask -TaskName $TaskName; Add-MmpStep $share 'start' 'ok' 'old_build_started' }
    Save-Record 'reverted'
  }

  # 4. keep the whole old release (executable, scripts, docs, lists) in prev\; from here the record is the one rollback reads
  try {
    $prevDir = Join-Path $InstallDir 'prev'
    if (Test-Path -LiteralPath $prevDir) { Remove-Item -LiteralPath $prevDir -Recurse -Force }
    New-Item -ItemType Directory -Path $prevDir | Out-Null
    foreach ($f in Get-ChildItem -LiteralPath $InstallDir -File) { if ($f.Name -notlike 'upgrade*.json') { Copy-Item -LiteralPath $f.FullName -Destination $prevDir } }
    foreach ($d in 'ops', 'docs') { $p = Join-Path $InstallDir $d; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $prevDir -Recurse } }
    $script:rec.prev_sha256 = (Get-FileHash -LiteralPath (Join-Path $prevDir 'mmp.exe') -Algorithm SHA256).Hash
    $script:recFile = $recordFile
    Save-Record 'kept'
    Remove-Item -LiteralPath $pendingFile -ErrorAction SilentlyContinue
  } catch { Write-Host "could not keep the old files: $($_.Exception.Message)"; Add-MmpStep $share 'swap' 'fail' 'copy_failed'; & $restoreOld; return }
  try {
    foreach ($f in Get-ChildItem -LiteralPath $From -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir -Force }
    foreach ($d in 'ops', 'docs') { if (Test-Path -LiteralPath (Join-Path $From $d)) { Copy-Item -LiteralPath (Join-Path $From $d) -Destination $InstallDir -Recurse -Force } }
  } catch { Write-Host "copy failed: $($_.Exception.Message) - run .\ops\rollback.ps1 from $InstallDir"; Add-MmpStep $share 'copy' 'fail' 'copy_failed'; Save-Record 'copy_failed'; return }
  Save-Record 'copied'
  Add-MmpStep $share 'copy' 'ok'

  # 5. migrate, start, wait for ready
  Invoke-MigrateAndStart $exe
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-MmpStep $share 'other' 'fail' 'fatal'
} finally { Write-MmpShare $share $script:exit }
exit $script:exit
