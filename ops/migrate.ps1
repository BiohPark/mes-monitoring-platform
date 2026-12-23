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
  [switch]$FirstInstall,
  # the storage server's certificate is not checked (a stock local SQL Server Express): as MMP_DB_TRUST_CERT=1; the
  # machine variable install-task.ps1 -DbTrustCert writes is used when this is not given
  [switch]$TrustServerCert,
  # non-interactive use (CI, install.ps1, upgrade.ps1): prompted when omitted
  [Security.SecureString]$MigratePassword,
  [Security.SecureString]$AdminPassword,
  # the CA that signed the storage server's certificate (a PEM file): as MMP_DB_CA_FILE; not together with -TrustServerCert
  [string]$DbCaFile,
  # install.ps1 -Settings: the checked settings, taken as they are (no other source is asked)
  $SettingsMap
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if ($DbCaFile) { $DbCaFile = Get-MmpFullPath $DbCaFile }
$db = Get-MmpDbEnv $DbServer $DbPort $DbName -TrustServerCert:$TrustServerCert -DbCaFile $DbCaFile -SettingsMap $SettingsMap
if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser" -AsSecureString }
if (-not $MigratePassword.Length) { throw "the password for $MigrateUser is empty" }
if ($FirstInstall -and -not $AdminPassword) { $AdminPassword = Read-Host 'first administrator password (12+ characters)' -AsSecureString }
# the run's settings are given to that one process and taken out of this one again (Invoke-MmpExe restores what was
# there); the first administrator's password only on a first install. A log folder the caller set for this run stays.
$child = @{} + $db
$child.MMP_LOG_DIR = $(if ($SettingsMap) { $SettingsMap['MMP_LOG_DIR'] } elseif ($env:MMP_LOG_DIR) { $env:MMP_LOG_DIR } else { Get-MmpSetting 'MMP_LOG_DIR' })
# (never the runtime login's password in place of the schema owner's)
$child.MMP_DB_PASSWORD = $null
$child.MMP_MIGRATE_USER = $MigrateUser
$child.MMP_MIGRATE_PASSWORD = (ConvertFrom-MmpSecure $MigratePassword)
$child.MMP_ADMIN_PASSWORD = $(if ($FirstInstall) { ConvertFrom-MmpSecure $AdminPassword } else { $null })
$r = Invoke-MmpExe $ExePath @('--migrate-only') $child
$child.MMP_MIGRATE_PASSWORD = $null; $child.MMP_ADMIN_PASSWORD = $null
if ($r.exit -ne 0) { Write-Host "migrate failed (exit code $($r.exit)) - see the log lines above; nothing was changed"; exit $r.exit }
exit 0
