<#
.SYNOPSIS
  Install MMP from a release folder, step by step: check the files, copy them, create the schema and the first
  administrator, store the secrets, register the task, wait until MMP says it is ready. Ends with a share block.

.DESCRIPTION
  Run in an elevated Windows PowerShell from the extracted release folder (.\ops\install.ps1 ...). Every step checks
  before it acts, so after a failure fix the cause and run the same command again.
  The database and its logins are the DBA's (or yours, with a server administrator's login in SSMS): -PrintSql prints
  the two blocks of T-SQL - before the first run (database, the schema owner, the runtime login and user) and after the
  schema exists (the runtime user into mmp_runtime). MMP itself never creates logins.
  Steps (the share block names them): verify (SHA256SUMS, mark of the web) - copy - sleep (a PC that sleeps on mains
  power: warn) - migrate (schema, grants, first administrator) - secrets (with -SecretsFile) - task - ready (mmp.log) -
  health (loopback / plain HTTP only).
  -Settings <file>: the settings of the installation, prepared beforehand as one file (examples\mmp.env.example, filled
  in and kept outside the release folder; mmp.exe --check-settings <file> says whether it is right). The file replaces
  every parameter that says the same thing, is checked before anything is changed, and becomes the installation's
  settings file as it stands; a line it does not have is not set, whatever an earlier installation had.
  Run again, a failure before the task is registered puts the secrets file back and starts the MMP that was running.
  Passwords are typed when asked; for unattended use they can be given as SecureString / PSCredential parameters.
  Exit 0 installed - 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\install.ps1 -PrintSql -DbName mmp
  .\ops\install.ps1 -Settings C:\prep\mmp.env -RunAs mmp-svc -GrantBatchLogon
  .\ops\install.ps1 -DbServer localhost -DbTrustCert -RunAs mmp-svc -Loopback -SecretsFile C:\ProgramData\MMP\secrets\secrets.bin
  .\ops\install.ps1 -DbServer db.example.local -RunAs 'CORP\mmp-svc' -PfxPath C:\ProgramData\MMP\mmp.pfx -HostNames mmp.example.local
#>
[CmdletBinding()]
param(
  [string]$Folder = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'MMP'),
  [string]$DbServer,
  [int]$DbPort = 1433,
  [string]$DbName = 'mmp',
  [string]$MigrateUser = 'mmp_schema',
  [string]$DbUser = 'mmp_app',
  [string]$RunAs,
  [int]$Port = 8480,
  [string]$PfxPath,
  [string]$PlainHttpProxy,
  [switch]$Loopback,
  [string[]]$HostNames,
  [string]$SecretsFile,
  [switch]$DbTrustCert,
  [switch]$GrantBatchLogon,
  [switch]$IgnoreLegacy,
  [string]$LogDir = 'C:\ProgramData\MMP\logs',
  [string]$RunDir = 'C:\ProgramData\MMP\run',
  [switch]$PrintSql,
  [switch]$SkipVerify,
  [Security.SecureString]$MigratePassword,
  [Security.SecureString]$AdminPassword,
  [Security.SecureString]$DbPassword,
  [Security.SecureString]$PfxPassword,
  [Management.Automation.PSCredential]$Credential,
  # a settings file prepared beforehand, instead of the parameters that say the same
  [string]$Settings,
  # the CA that signed the storage server's certificate (a PEM file); not together with -DbTrustCert
  [string]$DbCaFile
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
# (kept here: $PSBoundParameters inside a function below would be the function's own)
$conflicts = @(if ($Settings) { Get-MmpSettingConflicts $PSBoundParameters })
if ($Settings) { $Settings = Get-MmpFullPath $Settings }
$InstallDir = Get-MmpFullPath $InstallDir
# (the task starts in another folder than this one: what is written down for it is a full path)
if ($DbCaFile) { $DbCaFile = Get-MmpFullPath $DbCaFile }
if ($PfxPath) { $PfxPath = Get-MmpFullPath $PfxPath }
if ($SecretsFile) { $SecretsFile = Get-MmpFullPath $SecretsFile }

if ($PrintSql) {
  if ($conflicts.Count) { throw "in the settings file and as a parameter: -$($conflicts -join ', -'). Say it in the file only." }
  if ($Settings) { $f = ConvertFrom-MmpSettingsBytes ([IO.File]::ReadAllBytes($Settings)); $DbName = $f['MMP_DB_NAME']; $DbUser = $f['MMP_DB_USER'] }
  $q = { param($n) '[' + ($n -replace '\]', ']]') + ']' }
  Write-Host @"
-- MMP, block 1: BEFORE the first install.ps1 run (as a server administrator; type the passwords in place of the <...>)
CREATE DATABASE $(& $q $DbName);
CREATE LOGIN $(& $q $MigrateUser) WITH PASSWORD = N'<schema owner password>';
CREATE LOGIN $(& $q $DbUser) WITH PASSWORD = N'<runtime password>';
USE $(& $q $DbName);
CREATE USER $(& $q $MigrateUser) FOR LOGIN $(& $q $MigrateUser);
ALTER ROLE db_owner ADD MEMBER $(& $q $MigrateUser);
CREATE USER $(& $q $DbUser) FOR LOGIN $(& $q $DbUser);

-- MMP, block 2: AFTER the schema exists (install.ps1 stops at "ready" with runtime_grants_missing until this is done)
USE $(& $q $DbName);
ALTER ROLE mmp_runtime ADD MEMBER $(& $q $DbUser);
"@
  exit 0
}

$share = New-MmpShare 'install'
Set-MmpShareVersion $share (Get-MmpBuild $Folder)
$script:exit = 1
# what a failed run on top of an existing installation puts back (Restore-Before)
$script:before = $null
# the file, read once: what is checked is what is installed. Returns its settings, or $null with the reason in the block
function Read-Settings {
  if (-not (Test-Path -LiteralPath $Settings -PathType Leaf)) { Write-Host "not found: $Settings"; Add-MmpStep $share 'settings' 'fail' 'env_file_missing'; return $null }
  try { $bytes = [IO.File]::ReadAllBytes($Settings) } catch { Add-MmpStep $share 'settings' 'fail' 'env_file_unreadable'; return $null }
  Write-Host "checking $Settings"
  $c = Test-MmpSettingsFile (Join-Path $Folder 'mmp.exe') $Settings $bytes
  if (-not $c.ok) { foreach ($k in $c.codes) { Add-MmpStep $share 'settings' 'fail' $k }; return $null }
  $s = ConvertFrom-MmpSettingsBytes $bytes
  # the folders whose permissions are replaced and the program's folder stay apart (mmp.exe checked the standard one)
  foreach ($k in 'MMP_LOG_DIR', 'MMP_RUN_DIR') { if ((Test-MmpInside $InstallDir $s[$k]) -or (Test-MmpInside $s[$k] $InstallDir)) { Write-Host "$k and the installation folder lie in one another"; Add-MmpStep $share 'settings' 'fail' 'path_collision'; return $null } }
  # the collectors' passwords are in the secrets file this installation has: another name would leave them behind unseen
  $had = Get-MmpInstalledSetting 'MMP_SECRETS_FILE'
  if ($had -and (Test-Path -LiteralPath $had) -and -not ($s['MMP_SECRETS_FILE'] -and [IO.Path]::GetFullPath($had) -ieq [IO.Path]::GetFullPath($s['MMP_SECRETS_FILE']))) {
    Write-Host "this installation keeps its secrets in $had, and the settings file $(if ($s['MMP_SECRETS_FILE']) { 'names another file' } else { 'does not name it' }): write MMP_SECRETS_FILE=$had"
    Add-MmpStep $share 'settings' 'fail' 'settings_secrets_changed'; return $null
  }
  # what these settings will do, before anything is done
  $web = if ($s['MMP_TLS_PFX']) { 'HTTPS' } elseif ($s['MMP_PLAIN_HTTP'] -eq '1') { 'plain HTTP for the proxy' } else { 'plain HTTP' }
  $bindTo = if ($s['MMP_HOST']) { $s['MMP_HOST'] } else { '127.0.0.1' }
  Write-Host "database $($s['MMP_DB_NAME']) on $($s['MMP_DB_SERVER']):$($s['MMP_DB_PORT']) as $($s['MMP_DB_USER']); web port $($s['MMP_PORT']) on ${bindTo}, $web"
  if (@('127.0.0.1', '::1', 'localhost') -contains $bindTo) { Write-Host '  (this machine only: other machines cannot open it)' }
  Add-MmpStep $share 'settings' 'ok'
  return $s
}
# An installation that was running and is not this run's yet: its secrets as they were, its task on again
function Restore-Before {
  $b = $script:before
  if (-not $b) { return }
  # the task is this run's already (Task Scheduler does not give the earlier one's password back): not undone, but said
  if ($b.progress.registered) {
    $t = Get-ScheduledTask -TaskName 'MMP' -ErrorAction SilentlyContinue
    if ($script:exit -ne 0 -and $t -and "$($t.State)" -eq 'Disabled') { Write-Host 'MMP is stopped, and its task disabled: correct the cause and run this again'; Add-MmpStep $share 'start' 'fail' 'not_running' }
    return
  }
  # (each on its own: secrets that could not be put back are no reason to leave MMP stopped)
  try {
    # (the permissions first: the account of the failed run has none any more when the earlier secrets are written)
    if ($b.acl) {
      # (from its text form: .NET writes nothing for an access list that was read and not changed)
      $acl = New-Object Security.AccessControl.DirectorySecurity
      $acl.SetSecurityDescriptorSddlForm($b.acl, 'Access')
      [IO.Directory]::SetAccessControl([IO.Path]::GetDirectoryName($b.file), $acl)
    }
    if ($b.secrets) {
      $tmp = "$($b.file).$PID.tmp"
      [IO.File]::WriteAllBytes($tmp, $b.secrets)
      if ([IO.File]::Exists($b.file)) { [IO.File]::Replace($tmp, $b.file, [NullString]::Value) } else { [IO.File]::Move($tmp, $b.file) }
    }
  } catch { Write-Host "the secrets file could not be put back: $($_.Exception.Message)"; Add-MmpStep $share 'secrets' 'fail' 'not_restored' }
  try {
    if ($b.on) {
      Enable-ScheduledTask -TaskName 'MMP' | Out-Null; Start-ScheduledTask -TaskName 'MMP'
      Write-Host 'MMP was started again with its earlier settings'
      Add-MmpStep $share 'start' 'ok' 'resumed'
    }
  } catch { Write-Host "the earlier installation could not be started again: $($_.Exception.Message)"; Add-MmpStep $share 'start' 'fail' 'task_start_failed' }
}
# the steps; each failure adds its line and returns (the share block is written in every case)
function Invoke-Steps {
  # (the script's parameters, read directly: $PSBoundParameters inside this function would be the function's own)
  if ($conflicts.Count) { Write-Host "in the settings file and as a parameter: -$($conflicts -join ', -'). Say it in the file only."; Add-MmpStep $share 'settings' 'fail' 'settings_conflict'; return }
  if ($Settings -and (Test-MmpInside $Settings (Get-MmpFullPath $Folder))) { Write-Host 'the settings file lies in the release folder, which is checked and installed as it was shipped: keep the file elsewhere'; Add-MmpStep $share 'settings' 'fail' 'settings_in_release'; return }
  if (-not $Settings -and -not $DbServer) { throw '-DbServer (or -Settings <file>) is required' }
  if (-not $RunAs) { throw '-RunAs is required' }
  if ($DbTrustCert -and $DbCaFile) { throw '-DbTrustCert (do not check the certificate) and -DbCaFile (check it against this CA) cannot go together' }
  if (-not $Settings -and @($PfxPath, $PlainHttpProxy, $Loopback.IsPresent | Where-Object { $_ }).Count -ne 1) { throw 'say how the web port is opened: -PfxPath <file>, -PlainHttpProxy <address> or -Loopback' }
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'verify' 'fail' 'not_elevated'; return }
  $RunAs = Resolve-MmpAccount $RunAs

  # 0. an installation of this product under its earlier name is not taken over: it is removed first (or, when what
  # was found belongs to other software that uses the same letters, the operator says so with -IgnoreLegacy)
  if (-not $IgnoreLegacy) {
    $legacy = Find-MmpLegacy
    if ($legacy.failed) { Write-Host 'Task Scheduler could not be read: cannot tell whether an earlier installation is here (-IgnoreLegacy skips this check)'; Add-MmpStep $share 'legacy' 'fail' 'legacy_check_failed'; return }
    if ($legacy.found.Count) {
      Write-Host 'signs of an installation under the earlier name:'
      foreach ($f in $legacy.found) { Write-Host "  - $f" }
      Write-Host 'If this is an earlier TRIAL of this product: stop it (its ops\stop.ps1 -Disable), then from ITS folder run'
      if ($legacy.tasks.Count) { foreach ($t in $legacy.tasks) { Write-Host "    .\ops\install-task.ps1 -Uninstall -PurgeSecrets -TaskName '$(Split-Path $t -Leaf)'" } }
      else { Write-Host '    .\ops\install-task.ps1 -Uninstall -PurgeSecrets' }
      Write-Host '(a build too old to know -PurgeSecrets, or a folder that is gone: unregister that task, delete its secrets file and'
      Write-Host ' remove the machine variables listed above by hand)'
      Write-Host 'and have its trial database dropped. Then run this again.'
      Write-Host 'If it belongs to OTHER software, change nothing and run this again with -IgnoreLegacy.'
      Add-MmpStep $share 'legacy' 'fail' 'legacy_install_found'; return
    }
  }
  # a task of our name that runs something else is not ours to stop or replace
  $exePath = Join-Path $InstallDir 'mmp.exe'
  if ((Test-MmpTaskIsOurs 'MMP' $exePath) -eq $false) { Write-Host "a scheduled task named MMP exists and does not run $exePath"; Add-MmpStep $share 'task' 'fail' 'task_name_taken'; return }

  # 1. the files
  if ($SkipVerify) { Add-MmpStep $share 'verify' 'skip' }
  else {
    & (Join-Path $PSScriptRoot 'verify-release.ps1') -Folder $Folder -NoShare
    $v = $LASTEXITCODE
    if ($v -eq 2) { Add-MmpStep $share 'verify' 'fail' 'sha_mismatch'; return }
    if ($v -eq 3) { Add-MmpStep $share 'verify' 'fail' 'file_missing'; return }
    if ($v -eq 4) { Add-MmpStep $share 'motw' 'fail' 'motw_blocked'; return }
    if ($v -ne 0) { Add-MmpStep $share 'verify' 'fail' "exit_$v"; return }
    Add-MmpStep $share 'verify' 'ok'
  }
  # the settings, judged by the executable that was just verified; nothing on the machine is changed before this
  $map = $null
  if ($Settings) {
    $map = Read-Settings
    if (-not $map) { return }
    # (what the steps below look at themselves; the settings are handed on whole)
    $LogDir = $map['MMP_LOG_DIR']; $SecretsFile = $map['MMP_SECRETS_FILE']; $PfxPath = $map['MMP_TLS_PFX']; $Port = [int]$map['MMP_PORT']
  }

  # 2. copy (an installation of another build is upgrade.ps1's)
  $exe = Join-Path $InstallDir 'mmp.exe'
  $newHash = (Get-FileHash -LiteralPath (Join-Path $Folder 'mmp.exe') -Algorithm SHA256).Hash
  if (Test-Path -LiteralPath $exe) {
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $newHash) { Write-Host "$InstallDir holds another build: use ops\upgrade.ps1"; Add-MmpStep $share 'copy' 'fail' 'installed_other'; return }
    Add-MmpStep $share 'copy' 'skip' 'same_build'
  } else {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    foreach ($f in Get-ChildItem -LiteralPath $Folder -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir -Force }
    foreach ($d in 'ops', 'docs') { if (Test-Path -LiteralPath (Join-Path $Folder $d)) { Copy-Item -LiteralPath (Join-Path $Folder $d) -Destination $InstallDir -Recurse -Force } }
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $newHash) { Add-MmpStep $share 'copy' 'fail' 'copy_failed'; return }
    Add-MmpStep $share 'copy' 'ok'
  }

  # 3. a PC that sleeps on mains power stops monitoring while it sleeps (not changed here)
  $sleep = Get-MmpSleepOnAc
  if ($null -eq $sleep) { Add-MmpStep $share 'sleep' 'skip' 'no_sleep_info' }
  elseif ($sleep -gt 0) { Write-Host "this machine sleeps after $([int]($sleep / 60)) minutes on mains power: MMP does not run while it sleeps"; Add-MmpStep $share 'sleep' 'warn' 'sleep_on_ac' }
  else { Add-MmpStep $share 'sleep' 'ok' }

  # 4. schema, grants, first administrator (one transaction; again harmless). On a re-run the task may already have
  # started MMP (it holds the schema lock): stop it and keep it disabled until the task step registers it again
  $progress = @{}
  $task = Get-ScheduledTask -TaskName 'MMP' -ErrorAction SilentlyContinue
  if ($task) {
    $script:before = @{ on = ("$($task.State)" -ne 'Disabled'); progress = $progress; secrets = $null }
    & (Join-Path $InstallDir 'ops\stop.ps1') -Disable -RunDir (Get-MmpInstalledSetting 'MMP_RUN_DIR' 'C:\ProgramData\MMP\run') | Out-Host
    if ($LASTEXITCODE -ne 0) { Add-MmpStep $share 'stop' 'warn' 'hard_kill' }
  }
  $since = (Get-Date).ToUniversalTime()
  $env:MMP_LOG_DIR = $LogDir
  try {
    $m = @{ ExePath = $exe; MigrateUser = $MigrateUser; FirstInstall = $true }
    if ($map) { $m.SettingsMap = $map } else { $m += @{ DbServer = $DbServer; DbPort = $DbPort; DbName = $DbName; TrustServerCert = $DbTrustCert; DbCaFile = $DbCaFile } }
    if ($MigratePassword) { $m.MigratePassword = $MigratePassword }
    if ($AdminPassword) { $m.AdminPassword = $AdminPassword }
    & (Join-Path $InstallDir 'ops\migrate.ps1') @m
    $mx = $LASTEXITCODE
  } finally { Remove-Item Env:MMP_LOG_DIR -ErrorAction SilentlyContinue }
  if ($mx -ne 0) { Add-MmpStep $share 'migrate' 'fail' (Get-MmpRunCode $LogDir $since $mx); return }
  Add-MmpStep $share 'migrate' 'ok'

  # 5. secrets file (the runtime password, and the PFX password with HTTPS)
  if ($SecretsFile) {
    # (the folder may be there without the file, with the certificate the running MMP reads)
    if ($script:before -and (Test-Path -LiteralPath ([IO.Path]::GetDirectoryName($SecretsFile)) -PathType Container)) {
      $script:before.file = $SecretsFile
      $script:before.acl = [IO.Directory]::GetAccessControl([IO.Path]::GetDirectoryName($SecretsFile), 'Access').GetSecurityDescriptorSddlForm('Access')
      if (Test-Path -LiteralPath $SecretsFile) { $script:before.secrets = [IO.File]::ReadAllBytes($SecretsFile) }   # (as it lies there: encrypted)
    }
    $names = @('MMP_DB_PASSWORD') + @(if ($PfxPath) { 'MMP_TLS_PFX_PASSWORD' })
    $given = @{ MMP_DB_PASSWORD = $DbPassword; MMP_TLS_PFX_PASSWORD = $PfxPassword }
    foreach ($n in $names) {
      $ss = Join-Path $InstallDir 'ops\set-secret.ps1'
      if ($given[$n]) { ConvertFrom-MmpSecure $given[$n] | & $ss -Name $n -File $SecretsFile -Account $RunAs }
      else { & $ss -Name $n -File $SecretsFile -Account $RunAs }
    }
    Add-MmpStep $share 'secrets' 'ok'
  } else { Add-MmpStep $share 'secrets' 'skip' }

  # 6. the task (checks the account, registers, starts)
  $since = (Get-Date).ToUniversalTime()
  $t = @{ ExePath = $exe; RunAs = $RunAs; GrantBatchLogon = $GrantBatchLogon; Progress = $progress }
  if ($map) { $t.SettingsMap = $map }
  else {
    $t += @{ DbServer = $DbServer; DbPort = $DbPort; DbName = $DbName; DbUser = $DbUser; Port = $Port; LogDir = $LogDir; RunDir = $RunDir; DbTrustCert = $DbTrustCert }
    if ($DbCaFile) { $t.DbCaFile = $DbCaFile }
    if ($PfxPath) { $t.PfxPath = $PfxPath } elseif ($PlainHttpProxy) { $t.PlainHttpProxy = $PlainHttpProxy } else { $t.Loopback = $true }
    if ($HostNames) { $t.HostNames = $HostNames }
    if ($SecretsFile) { $t.SecretsFile = $SecretsFile }
  }
  if ($Credential) { $t.Credential = $Credential }
  if ($DbPassword -and -not $SecretsFile) { $t.DbPassword = $DbPassword }
  if ($PfxPassword -and -not $SecretsFile) { $t.PfxPassword = $PfxPassword }
  & (Join-Path $InstallDir 'ops\install-task.ps1') @t
  $tx = $LASTEXITCODE
  if ($tx -ne 0) {
    $c = $script:MmpTaskCodes[[int]$tx]; if (-not $c) { $c = "exit_$tx" }
    if ($tx -eq 15) { $tc = Get-MmpTaskCode 'MMP'; if ($tc) { $c = $tc } }
    Add-MmpStep $share 'task' 'fail' $c; return
  }
  Add-MmpStep $share 'task' 'ok'

  # 7. MMP says ready, or why not
  $r = Wait-MmpReady $LogDir $since 150
  if (-not $r.ok) {
    Add-MmpStep $share 'ready' 'fail' $r.code
    # nothing in the log: what Task Scheduler knows of the start (the program's exit code, or that it never ran)
    if ($r.code -eq 'ready_timeout') { $tc = Get-MmpTaskCode 'MMP'; if ($tc) { Add-MmpStep $share 'task' 'warn' $tc } }
    if ($r.code -eq 'runtime_grants_missing') { Write-Host "the runtime user is not in mmp_runtime yet: run block 2 of .\ops\install.ps1 -PrintSql (with the same $(if ($Settings) { '-Settings' } else { '-DbName and -DbUser' }) as this run), then wait a minute (the task starts MMP again)" }
    return
  }
  Add-MmpStep $share 'ready' 'ok'
  $at = if ($map) { Get-MmpHealthAddress $map } elseif ($PfxPath) { $null } else { '127.0.0.1' }
  if (-not $at) { Add-MmpStep $share 'health' 'skip' }
  else {
    $h = Wait-MmpHealth $Port 60 $at
    if ($h -eq 200) { Add-MmpStep $share 'health' 'ok' } else { Add-MmpStep $share 'health' 'warn' "http_$([int]$h)" }
  }
  $script:exit = 0
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-MmpStep $share 'other' 'fail' 'fatal'
} finally {
  Restore-Before
  Write-MmpShare $share $script:exit
}
exit $script:exit
