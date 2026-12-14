<#
.SYNOPSIS
  Install EMS from a release folder, step by step: check the files, copy them, create the schema and the first
  administrator, store the secrets, register the task, wait until EMS says it is ready. Ends with a share block.

.DESCRIPTION
  Run in an elevated Windows PowerShell from the extracted release folder (.\ops\install.ps1 ...). Every step checks
  before it acts, so after a failure fix the cause and run the same command again.
  The database and its logins are the DBA's (or yours, with a server administrator's login in SSMS): -PrintSql prints
  the two blocks of T-SQL - before the first run (database, the schema owner, the runtime login and user) and after the
  schema exists (the runtime user into ems_runtime). EMS itself never creates logins.
  Steps (the share block names them): verify (SHA256SUMS, mark of the web) - copy - sleep (a PC that sleeps on mains
  power: warn) - migrate (schema, grants, first administrator) - secrets (with -SecretsFile) - task - ready (ems.log) -
  health (loopback / plain HTTP only).
  Passwords are typed when asked; for unattended use they can be given as SecureString / PSCredential parameters.
  Exit 0 installed - 1 a step failed (the share block says which and why).

.EXAMPLE
  .\ops\install.ps1 -PrintSql -DbName ems
  .\ops\install.ps1 -DbServer localhost -DbTrustCert -RunAs ems-svc -Loopback -SecretsFile C:\ProgramData\EMS\secrets\secrets.bin
  .\ops\install.ps1 -DbServer db.example.local -RunAs 'CORP\ems-svc' -PfxPath C:\ProgramData\EMS\ems.pfx -HostNames ems.example.local
#>
[CmdletBinding()]
param(
  [string]$Folder = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'EMS'),
  [string]$DbServer,
  [int]$DbPort = 1433,
  [string]$DbName = 'ems',
  [string]$MigrateUser = 'ems_schema',
  [string]$DbUser = 'ems_app',
  [string]$RunAs,
  [int]$Port = 8480,
  [string]$PfxPath,
  [string]$PlainHttpProxy,
  [switch]$Loopback,
  [string[]]$HostNames,
  [string]$SecretsFile,
  [switch]$DbTrustCert,
  [switch]$GrantBatchLogon,
  [string]$LogDir = 'C:\ProgramData\EMS\logs',
  [string]$RunDir = 'C:\ProgramData\EMS\run',
  [switch]$PrintSql,
  [switch]$SkipVerify,
  [Security.SecureString]$MigratePassword,
  [Security.SecureString]$AdminPassword,
  [Security.SecureString]$DbPassword,
  [Security.SecureString]$PfxPassword,
  [Management.Automation.PSCredential]$Credential
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

if ($PrintSql) {
  $q = { param($n) '[' + ($n -replace '\]', ']]') + ']' }
  Write-Host @"
-- EMS, block 1: BEFORE the first install.ps1 run (as a server administrator; type the passwords in place of the <...>)
CREATE DATABASE $(& $q $DbName);
CREATE LOGIN $(& $q $MigrateUser) WITH PASSWORD = N'<schema owner password>';
CREATE LOGIN $(& $q $DbUser) WITH PASSWORD = N'<runtime password>';
USE $(& $q $DbName);
CREATE USER $(& $q $MigrateUser) FOR LOGIN $(& $q $MigrateUser);
ALTER ROLE db_owner ADD MEMBER $(& $q $MigrateUser);
CREATE USER $(& $q $DbUser) FOR LOGIN $(& $q $DbUser);

-- EMS, block 2: AFTER the schema exists (install.ps1 stops at "ready" with runtime_grants_missing until this is done)
USE $(& $q $DbName);
ALTER ROLE ems_runtime ADD MEMBER $(& $q $DbUser);
"@
  exit 0
}

$share = New-EmsShare 'install'
Set-EmsShareVersion $share (Get-EmsBuild $Folder)
$script:exit = 1
# the steps; each failure adds its line and returns (the share block is written in every case)
function Invoke-Steps {
  # (the script's parameters, read directly: $PSBoundParameters inside this function would be the function's own)
  if (-not $DbServer) { throw '-DbServer is required' }
  if (-not $RunAs) { throw '-RunAs is required' }
  if (@($PfxPath, $PlainHttpProxy, $Loopback.IsPresent | Where-Object { $_ }).Count -ne 1) { throw 'say how the web port is opened: -PfxPath <file>, -PlainHttpProxy <address> or -Loopback' }
  if (-not (Test-EmsElevated)) { Add-EmsStep $share 'verify' 'fail' 'not_elevated'; return }
  $RunAs = Resolve-EmsAccount $RunAs

  # 1. the files
  if ($SkipVerify) { Add-EmsStep $share 'verify' 'skip' }
  else {
    & (Join-Path $PSScriptRoot 'verify-release.ps1') -Folder $Folder -NoShare
    $v = $LASTEXITCODE
    if ($v -eq 2) { Add-EmsStep $share 'verify' 'fail' 'sha_mismatch'; return }
    if ($v -eq 3) { Add-EmsStep $share 'verify' 'fail' 'file_missing'; return }
    if ($v -eq 4) { Add-EmsStep $share 'motw' 'fail' 'motw_blocked'; return }
    if ($v -ne 0) { Add-EmsStep $share 'verify' 'fail' "exit_$v"; return }
    Add-EmsStep $share 'verify' 'ok'
  }

  # 2. copy (an installation of another build is upgrade.ps1's)
  $exe = Join-Path $InstallDir 'ems.exe'
  $newHash = (Get-FileHash -LiteralPath (Join-Path $Folder 'ems.exe') -Algorithm SHA256).Hash
  if (Test-Path -LiteralPath $exe) {
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $newHash) { Write-Host "$InstallDir holds another build: use ops\upgrade.ps1"; Add-EmsStep $share 'copy' 'fail' 'installed_other'; return }
    Add-EmsStep $share 'copy' 'skip' 'same_build'
  } else {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    foreach ($f in Get-ChildItem -LiteralPath $Folder -File) { Copy-Item -LiteralPath $f.FullName -Destination $InstallDir -Force }
    foreach ($d in 'ops', 'docs') { if (Test-Path -LiteralPath (Join-Path $Folder $d)) { Copy-Item -LiteralPath (Join-Path $Folder $d) -Destination $InstallDir -Recurse -Force } }
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $newHash) { Add-EmsStep $share 'copy' 'fail' 'copy_failed'; return }
    Add-EmsStep $share 'copy' 'ok'
  }

  # 3. a PC that sleeps on mains power stops monitoring while it sleeps (not changed here)
  $sleep = Get-EmsSleepOnAc
  if ($null -eq $sleep) { Add-EmsStep $share 'sleep' 'skip' 'no_sleep_info' }
  elseif ($sleep -gt 0) { Write-Host "this machine sleeps after $([int]($sleep / 60)) minutes on mains power: EMS does not run while it sleeps"; Add-EmsStep $share 'sleep' 'warn' 'sleep_on_ac' }
  else { Add-EmsStep $share 'sleep' 'ok' }

  # 4. schema, grants, first administrator (one transaction; again harmless). On a re-run the task may already have
  # started EMS (it holds the schema lock): stop it and keep it disabled until the task step registers it again
  if (Get-ScheduledTask -TaskName 'EMS' -ErrorAction SilentlyContinue) { & (Join-Path $InstallDir 'ops\stop.ps1') -Disable | Out-Host }
  $since = (Get-Date).ToUniversalTime()
  $env:EMS_LOG_DIR = $LogDir
  try {
    $m = @{ ExePath = $exe; MigrateUser = $MigrateUser; DbServer = $DbServer; DbPort = $DbPort; DbName = $DbName; FirstInstall = $true; TrustServerCert = $DbTrustCert }
    if ($MigratePassword) { $m.MigratePassword = $MigratePassword }
    if ($AdminPassword) { $m.AdminPassword = $AdminPassword }
    & (Join-Path $InstallDir 'ops\migrate.ps1') @m
    $mx = $LASTEXITCODE
  } finally { Remove-Item Env:EMS_LOG_DIR -ErrorAction SilentlyContinue }
  if ($mx -ne 0) { Add-EmsStep $share 'migrate' 'fail' (Get-EmsRunCode $LogDir $since $mx); return }
  Add-EmsStep $share 'migrate' 'ok'

  # 5. secrets file (the runtime password, and the PFX password with HTTPS)
  if ($SecretsFile) {
    $names = @('EMS_DB_PASSWORD') + @(if ($PfxPath) { 'EMS_TLS_PFX_PASSWORD' })
    $given = @{ EMS_DB_PASSWORD = $DbPassword; EMS_TLS_PFX_PASSWORD = $PfxPassword }
    foreach ($n in $names) {
      $ss = Join-Path $InstallDir 'ops\set-secret.ps1'
      if ($given[$n]) { ConvertFrom-EmsSecure $given[$n] | & $ss -Name $n -File $SecretsFile -Account $RunAs }
      else { & $ss -Name $n -File $SecretsFile -Account $RunAs }
    }
    Add-EmsStep $share 'secrets' 'ok'
  } else { Add-EmsStep $share 'secrets' 'skip' }

  # 6. the task (checks the account, registers, starts)
  $since = (Get-Date).ToUniversalTime()
  $t = @{ ExePath = $exe; RunAs = $RunAs; DbServer = $DbServer; DbPort = $DbPort; DbName = $DbName; DbUser = $DbUser; Port = $Port; LogDir = $LogDir; RunDir = $RunDir; DbTrustCert = $DbTrustCert; GrantBatchLogon = $GrantBatchLogon }
  if ($PfxPath) { $t.PfxPath = $PfxPath } elseif ($PlainHttpProxy) { $t.PlainHttpProxy = $PlainHttpProxy } else { $t.Loopback = $true }
  if ($HostNames) { $t.HostNames = $HostNames }
  if ($SecretsFile) { $t.SecretsFile = $SecretsFile }
  if ($Credential) { $t.Credential = $Credential }
  if ($DbPassword -and -not $SecretsFile) { $t.DbPassword = $DbPassword }
  if ($PfxPassword -and -not $SecretsFile) { $t.PfxPassword = $PfxPassword }
  & (Join-Path $InstallDir 'ops\install-task.ps1') @t
  $tx = $LASTEXITCODE
  if ($tx -ne 0) {
    $c = $script:EmsTaskCodes[[int]$tx]; if (-not $c) { $c = "exit_$tx" }
    if ($tx -eq 15) { $tc = Get-EmsTaskCode 'EMS'; if ($tc) { $c = $tc } }
    Add-EmsStep $share 'task' 'fail' $c; return
  }
  Add-EmsStep $share 'task' 'ok'

  # 7. EMS says ready, or why not
  $r = Wait-EmsReady $LogDir $since 150
  if (-not $r.ok) {
    Add-EmsStep $share 'ready' 'fail' $r.code
    # nothing in the log: what Task Scheduler knows of the start (the program's exit code, or that it never ran)
    if ($r.code -eq 'ready_timeout') { $tc = Get-EmsTaskCode 'EMS'; if ($tc) { Add-EmsStep $share 'task' 'warn' $tc } }
    if ($r.code -eq 'runtime_grants_missing') { Write-Host 'the runtime user is not in ems_runtime yet: run block 2 of .\ops\install.ps1 -PrintSql, then wait a minute (the task starts EMS again)' }
    return
  }
  Add-EmsStep $share 'ready' 'ok'
  if ($PfxPath) { Add-EmsStep $share 'health' 'skip' }
  else {
    $h = Wait-EmsHealth $Port 60
    if ($h -eq 200) { Add-EmsStep $share 'health' 'ok' } else { Add-EmsStep $share 'health' 'warn' "http_$([int]$h)" }
  }
  $script:exit = 0
}
try { Invoke-Steps } catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-EmsStep $share 'other' 'fail' 'fatal'
} finally { Write-EmsShare $share $script:exit }
exit $script:exit
