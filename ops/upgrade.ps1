<#
.SYNOPSIS
  Upgrade an installed EMS from a new release folder: check it, record what is there, back up the database while the old
  EMS still runs, stop it, keep the old executable and scripts, copy, migrate, start, wait until it is ready.

.DESCRIPTION
  Run in an elevated Windows PowerShell from the NEW release folder (.\ops\upgrade.ps1).
  The record of an attempt is written to upgrade.pending.json in the installation folder first; when the old files have
  been kept (the whole old release in prev\) it becomes upgrade.json - the record ops\rollback.ps1 trusts - with the SHA-256 of
  the kept and the new executable. A failed attempt before that point never replaces the record of the last real upgrade.
  No secret is in either file.
  - The backup is made by the NEW executable (ems.exe --backup) while the old EMS still runs.
  - A failure BEFORE the new files are copied puts the old EMS back as it was (enabled and started if it was).
  - A failure AFTER that stops and says so; run this again with -Resume (migrate and start), or ops\rollback.ps1.
  - -NoBackup is accepted only when the new release brings no migration (then a rollback never needs a restore).
  Exit 0 upgraded - 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\upgrade.ps1 -MigrateUser ems_schema
  .\ops\upgrade.ps1 -MigrateUser ems_schema -BackupFolder 'E:\SQLBackup\EMS'
  .\ops\upgrade.ps1 -MigrateUser ems_schema -Resume      # after a failure once the new files were copied
#>
[CmdletBinding()]
param(
  [string]$From = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'EMS'),
  [string]$TaskName = 'EMS',
  [string]$MigrateUser = 'ems_schema',
  [string]$BackupFolder,
  [switch]$NoBackup,
  [switch]$Resume,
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
$pendingFile = Join-Path $InstallDir 'upgrade.pending.json'
$script:rec = $null
$script:recFile = $pendingFile
function Save-Record([string]$Phase) {
  $script:rec.phase = $Phase; $script:rec.updated_utc = (Get-Date).ToUniversalTime().ToString('o')
  $script:rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $script:recFile -Encoding UTF8
}
$LogDir = [Environment]::GetEnvironmentVariable('EMS_LOG_DIR', 'Machine'); if (-not $LogDir) { $LogDir = 'C:\ProgramData\EMS\logs' }
$Incomplete = @('copied', 'copy_failed', 'migrate_failed', 'migrated', 'start_failed')

function Invoke-Migrate($exe) {
  # (what the migrate run prints goes to the console, not into this function's result)
  # a hard stop leaves the heartbeat unclosed: wait until the dead platform's heartbeat is old enough (a few minutes at most)
  $mig = $null
  for ($i = 0; $i -lt 6; $i++) {
    $since = (Get-Date).ToUniversalTime()
    $env:EMS_LOG_DIR = $LogDir
    try { & (Join-Path $InstallDir 'ops\migrate.ps1') -ExePath $exe -MigrateUser $MigrateUser -MigratePassword $MigratePassword -TrustServerCert:$TrustServerCert | Out-Host; $mx = $LASTEXITCODE } finally { Remove-Item Env:EMS_LOG_DIR -ErrorAction SilentlyContinue }
    $mig = if ($mx -eq 0) { 'ok' } else { Get-EmsRunCode $LogDir $since $mx }
    if ($mig -ne 'migrate_locked') { break }
    Start-Sleep -Seconds 30
  }
  return $mig
}
function Invoke-MigrateAndStart($exe) {
  $mig = Invoke-Migrate $exe
  if ($mig -ne 'ok') { Write-Host 'the migration did not run (nothing changed in the database): fix the cause and run this again with -Resume, or run .\ops\rollback.ps1'; Add-EmsStep $share 'migrate' 'fail' $mig; Save-Record 'migrate_failed'; return }
  Save-Record 'migrated'
  Add-EmsStep $share 'migrate' 'ok'
  $since = (Get-Date).ToUniversalTime()
  Enable-ScheduledTask -TaskName $TaskName | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  $r = Wait-EmsReady $LogDir $since 180
  if (-not $r.ok) { Write-Host 'the new build did not start: see ems.log; .\ops\rollback.ps1 puts the old one back'; Add-EmsStep $share 'ready' 'fail' $r.code; Save-Record 'start_failed'; return }
  Add-EmsStep $share 'ready' 'ok'
  Save-Record 'done'
  $script:exit = 0
}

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
  $newHash = (Get-FileHash -LiteralPath $newExe -Algorithm SHA256).Hash
  $last = $null; if (Test-Path -LiteralPath $recordFile) { $last = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json }
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }

  # an attempt that stopped after the new files were copied: finish it (-Resume) or say so - never "nothing to do"
  if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -eq $newHash) {
    if ($last -and $Incomplete -contains [string]$last.phase -and [string]$last.new_sha256 -eq $newHash) {
      if (-not $Resume) { Write-Host "the last upgrade to this build stopped at '$($last.phase)': run this again with -Resume, or .\ops\rollback.ps1"; Add-EmsStep $share 'copy' 'fail' 'upgrade_incomplete'; return }
      $script:rec = $last; $script:recFile = $recordFile
      Add-EmsStep $share 'copy' 'skip' 'resumed'
      Invoke-MigrateAndStart $exe
      return
    }
    Add-EmsStep $share 'copy' 'skip' 'same_build'; $script:exit = 0; return
  }
  if ($Resume) { Write-Host 'nothing to resume: the installed build is not the one in this folder'; Add-EmsStep $share 'copy' 'fail' 'no_record'; return }

  # 1. the record of this attempt (pending until the old files are kept)
  $db = Get-EmsDbEnv $null 0 $null -TrustServerCert:$TrustServerCert
  $st = Invoke-EmsExe $newExe @('--schema-status') ($db + @{ EMS_MIGRATE_USER = $MigrateUser; EMS_MIGRATE_PASSWORD = (ConvertFrom-EmsSecure $MigratePassword); EMS_LOG_DIR = $LogDir }) -Capture
  $status = ConvertFrom-EmsKv $st.out
  if ($st.exit -ne 0 -or -not $status.applied_max) { Add-EmsStep $share 'record' 'fail' "exit_$($st.exit)"; return }
  if ($status.problems -ne '-') { Write-Host "the database does not fit the new release: $($status.problems)"; Add-EmsStep $share 'record' 'fail' 'schema_refused'; return }
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $script:rec = [ordered]@{ old_build = (Get-EmsBuild $InstallDir); new_build = (Get-EmsBuild $From); task_enabled = [bool]($t -and $t.State -ne 'Disabled');
    schema_version_before = [int]$status.applied_max; migrations_pending = [int]$status.pending; backup = $null;
    prev_sha256 = $null; new_sha256 = $newHash; phase = $null; updated_utc = $null;
    db_server = $db.EMS_DB_SERVER; db_port = $db.EMS_DB_PORT; db_name = $db.EMS_DB_NAME }
  Save-Record 'recorded'
  Add-EmsStep $share 'record' 'ok'

  # 2. backup while the old EMS runs (by the new executable: an old one may not know --backup)
  if ($NoBackup) {
    if ($script:rec.migrations_pending -gt 0) { Write-Host "the new release brings $($script:rec.migrations_pending) migration(s): a backup is required"; Add-EmsStep $share 'backup' 'fail' 'has_migrations'; return }
    Add-EmsStep $share 'backup' 'skip' 'no_backup'
  } else {
    $b = Invoke-EmsBackup $newExe $db $MigrateUser $MigratePassword $BackupFolder $LogDir
    if ($b.exit -ne 0) { Add-EmsStep $share 'backup' 'fail' $(if ($b.exit -eq 3) { 'backup_locked' } else { "exit_$($b.exit)" }); return }
    $script:rec.backup = [ordered]@{ file = $b.kv.file; backup_set_id = $b.kv.backup_set_id; sha256 = $b.kv.sha256; schema_version = $b.kv.schema_version; first_lsn = $b.kv.first_lsn; last_lsn = $b.kv.last_lsn }
    Save-Record 'backed_up'
    Add-EmsStep $share 'backup' 'ok'
  }

  # 3. stop
  & (Join-Path $InstallDir 'ops\stop.ps1') -TaskName $TaskName -Disable
  $sx = $LASTEXITCODE
  Add-EmsStep $share 'stop' $(if ($sx -eq 0) { 'ok' } else { 'warn' }) $(if ($sx -eq 0) { $null } else { 'hard_kill' })
  Save-Record 'stopped'
  $restoreOld = {
    if ($script:rec.task_enabled) { Enable-ScheduledTask -TaskName $TaskName | Out-Null; Start-ScheduledTask -TaskName $TaskName; Add-EmsStep $share 'start' 'ok' 'old_build_started' }
    Save-Record 'reverted'
  }

  # 4. keep the whole old release (executable, scripts, docs, lists) in prev\; from here the record is the one rollback reads
  try {
    $prevDir = Join-Path $InstallDir 'prev'
    if (Test-Path -LiteralPath $prevDir) { Remove-Item -LiteralPath $prevDir -Recurse -Force }
    New-Item -ItemType Directory -Path $prevDir | Out-Null
    foreach ($f in Get-ChildItem -LiteralPath $InstallDir -File) { if ($f.Name -notlike 'upgrade*.json') { Copy-Item -LiteralPath $f.FullName -Destination $prevDir } }
    foreach ($d in 'ops', 'docs') { $p = Join-Path $InstallDir $d; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $prevDir -Recurse } }
    $script:rec.prev_sha256 = (Get-FileHash -LiteralPath (Join-Path $prevDir 'ems.exe') -Algorithm SHA256).Hash
    $script:recFile = $recordFile
    Save-Record 'kept'
    Remove-Item -LiteralPath $pendingFile -ErrorAction SilentlyContinue
  } catch { Write-Host "could not keep the old files: $($_.Exception.Message)"; Add-EmsStep $share 'swap' 'fail' 'copy_failed'; & $restoreOld; return }
  try {
    foreach ($f in Get-ChildItem -LiteralPath $From -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir -Force }
    foreach ($d in 'ops', 'docs') { if (Test-Path -LiteralPath (Join-Path $From $d)) { Copy-Item -LiteralPath (Join-Path $From $d) -Destination $InstallDir -Recurse -Force } }
  } catch { Write-Host "copy failed: $($_.Exception.Message) - run .\ops\rollback.ps1 from $InstallDir"; Add-EmsStep $share 'copy' 'fail' 'copy_failed'; Save-Record 'copy_failed'; return }
  Save-Record 'copied'
  Add-EmsStep $share 'copy' 'ok'

  # 5. migrate, start, wait for ready
  Invoke-MigrateAndStart $exe
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-EmsStep $share 'other' 'fail' 'fatal'
} finally { Write-EmsShare $share $script:exit }
exit $script:exit
