<#
.SYNOPSIS
  Apply database migrations and runtime grants (S-24/S-25) with the schema owner's login: ems.exe --migrate-only.

.DESCRIPTION
  The schema owner's password (and, on the first install, the first administrator's password) are typed here and
  passed to this one process only — never stored in the machine environment. EMS refuses to migrate while a platform
  wrote a heartbeat in the last two minutes: stop it first with .\stop.ps1 -Disable.
  Everything (migrations, grants.sql, first administrator) is one transaction: it lands whole or not at all.

.EXAMPLE
  .\migrate.ps1 -ExePath D:\ems\ems.exe -MigrateUser ems_schema -FirstInstall
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string]$ExePath,
  [Parameter(Mandatory)] [string]$MigrateUser,
  [switch]$FirstInstall
)
$ErrorActionPreference = 'Stop'
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
$env:EMS_MIGRATE_USER = $MigrateUser
$env:EMS_MIGRATE_PASSWORD = & $plain (Read-Host "password for $MigrateUser" -AsSecureString)
if ($FirstInstall) { $env:EMS_ADMIN_PASSWORD = & $plain (Read-Host 'first administrator password (12+ characters)' -AsSecureString) }
try {
  & $ExePath --migrate-only
  if ($LASTEXITCODE -ne 0) { throw "migrate failed (exit code $LASTEXITCODE) — see the log lines above; nothing was changed" }
} finally {
  Remove-Item Env:EMS_MIGRATE_PASSWORD, Env:EMS_ADMIN_PASSWORD, Env:EMS_MIGRATE_USER -ErrorAction SilentlyContinue
}
