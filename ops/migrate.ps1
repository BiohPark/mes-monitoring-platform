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
  [string]$DbServer = [Environment]::GetEnvironmentVariable('MMP_DB_SERVER', 'Machine'),
  [int]$DbPort = $(if ($p = [Environment]::GetEnvironmentVariable('MMP_DB_PORT', 'Machine')) { [int]$p } else { 1433 }),
  [string]$DbName = $(if ($n = [Environment]::GetEnvironmentVariable('MMP_DB_NAME', 'Machine')) { $n } else { 'mmp' }),
  [switch]$FirstInstall,
  # the storage server's certificate is not checked (a stock local SQL Server Express): as MMP_DB_TRUST_CERT=1; the
  # machine variable install-task.ps1 -DbTrustCert writes is used when this is not given
  [switch]$TrustServerCert,
  # non-interactive use (CI, install.ps1, upgrade.ps1): prompted when omitted
  [Security.SecureString]$MigratePassword,
  [Security.SecureString]$AdminPassword
)
if (-not $DbServer) { throw '-DbServer is required (no MMP_DB_SERVER machine variable yet)' }
$ErrorActionPreference = 'Stop'
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
$env:MMP_DB_SERVER = $DbServer; $env:MMP_DB_PORT = "$DbPort"; $env:MMP_DB_NAME = $DbName
$env:MMP_MIGRATE_USER = $MigrateUser
foreach ($k in 'MMP_DB_TRUST_CERT', 'MMP_DB_CA_FILE') { if (-not (Test-Path "Env:$k")) { $v = [Environment]::GetEnvironmentVariable($k, 'Machine'); if ($v) { Set-Item "Env:$k" $v } } }
if ($TrustServerCert) { $env:MMP_DB_TRUST_CERT = '1' }
if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser" -AsSecureString }
$env:MMP_MIGRATE_PASSWORD = & $plain $MigratePassword
if ($FirstInstall) {
  if (-not $AdminPassword) { $AdminPassword = Read-Host 'first administrator password (12+ characters)' -AsSecureString }
  $env:MMP_ADMIN_PASSWORD = & $plain $AdminPassword
}
try {
  & $ExePath --migrate-only
  if ($LASTEXITCODE -ne 0) { $code = $LASTEXITCODE; Write-Host "migrate failed (exit code $code) - see the log lines above; nothing was changed"; exit $code }
} finally {
  Remove-Item Env:MMP_MIGRATE_PASSWORD, Env:MMP_ADMIN_PASSWORD, Env:MMP_MIGRATE_USER -ErrorAction SilentlyContinue
}
