<#
.SYNOPSIS
  Apply database migrations and runtime grants (S-24/S-25) with the schema owner's login: mmp.exe --migrate-only.

.DESCRIPTION
  The schema owner's password (and, on the first install, the first administrator's password) are typed here and
  passed to this one process only - never stored in the machine environment. The database comes from -DbServer/-DbPort/
  -DbName, or from the machine variables install-task.ps1 sets. MMP refuses to migrate while a platform is running (it
  holds the schema lock): stop it first with .\stop.ps1 -Disable.
  Everything (migrations, grants.sql, first administrator) is one transaction: it lands whole or not at all.

.EXAMPLE
  .\migrate.ps1 -ExePath D:\mmp\mmp.exe -MigrateUser mmp_schema -DbServer db.example.local -FirstInstall
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string]$ExePath,
  [Parameter(Mandatory)] [string]$MigrateUser,
  # (omitted: the installation's settings - its settings file, or the machine variables of an older installation)
  [string]$DbServer,
  [int]$DbPort,
  [string]$DbName,
  [string]$EnvFile,
  [switch]$FirstInstall,
  # the storage server's certificate is not checked (a stock local SQL Server Express): as MMP_DB_TRUST_CERT=1; the
  # machine variable install-task.ps1 -DbTrustCert writes is used when this is not given
  [switch]$TrustServerCert,
  # non-interactive use (CI, install.ps1, upgrade.ps1): prompted when omitted
  [Security.SecureString]$MigratePassword,
  [Security.SecureString]$AdminPassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $EnvFile) { $EnvFile = $script:MmpEnvFile }
$db = Get-MmpDbEnv $DbServer $DbPort $DbName -TrustServerCert:$TrustServerCert -EnvFile $EnvFile
$DbServer = $db.MMP_DB_SERVER; $DbPort = [int]$db.MMP_DB_PORT; $DbName = $db.MMP_DB_NAME
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
$env:MMP_DB_SERVER = $DbServer; $env:MMP_DB_PORT = "$DbPort"; $env:MMP_DB_NAME = $DbName
$env:MMP_MIGRATE_USER = $MigrateUser
foreach ($k in 'MMP_DB_TRUST_CERT', 'MMP_DB_CA_FILE') { if ($db[$k]) { Set-Item "Env:$k" $db[$k] } else { Remove-Item "Env:$k" -ErrorAction SilentlyContinue } }
$env:MMP_SECRETS_FILE = $null
if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser" -AsSecureString }
$env:MMP_MIGRATE_PASSWORD = & $plain $MigratePassword
if ($FirstInstall) {
  if (-not $AdminPassword) { $AdminPassword = Read-Host 'first administrator password (12+ characters)' -AsSecureString }
  $env:MMP_ADMIN_PASSWORD = & $plain $AdminPassword
}
try {
  # (--no-settings: this run is given its settings here, the installation's file is not laid over them)
  & $ExePath --migrate-only --no-settings
  if ($LASTEXITCODE -ne 0) { $code = $LASTEXITCODE; Write-Host "migrate failed (exit code $code) - see the log lines above; nothing was changed"; exit $code }
} finally {
  Remove-Item Env:MMP_MIGRATE_PASSWORD, Env:MMP_ADMIN_PASSWORD, Env:MMP_MIGRATE_USER -ErrorAction SilentlyContinue
}
