<#
.SYNOPSIS
  A copy-only backup of the MMP database into a new file, with the schema owner's login (mmp.exe --backup).

.DESCRIPTION
  The file is written by the SQL Server service on ITS machine: -Folder is a folder there that the service may write
  (omitted: the instance's default backup folder). Each run makes a new file (<db>_<UTC time>_<random>.bak); nothing is
  written over. COPY_ONLY: the site's own backup chain (full / differential / log) is not disturbed. WITH CHECKSUM.
  A running MMP does not have to stop; a migrate run in progress makes the backup wait (then refuse: backup_locked).
  The printed lines (file, backup_set_id, LSNs, schema_version, sha256 when the file is on this machine) are what an
  upgrade record keeps. Checking that the file restores needs a login that may create databases: ops\restore-check.ps1.
  Scheduled backups are the DBA's (SQL Agent, or a task with its own backup-operator login) - the MMP task account and
  its secrets file never hold the schema owner's password.
  Exit 0 written - 3 a migration holds the schema - other: see the printed event.

.EXAMPLE
  .\ops\backup.ps1 -MigrateUser mmp_schema
  .\ops\backup.ps1 -MigrateUser mmp_schema -Folder 'E:\SQLBackup\MMP'
#>
[CmdletBinding()]
param(
  [string]$ExePath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'mmp.exe'),
  [string]$MigrateUser = 'mmp_schema',
  [string]$Folder,
  [string]$DbServer, [int]$DbPort, [string]$DbName, [switch]$TrustServerCert,
  [Security.SecureString]$MigratePassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-MmpShare 'backup'
$r = Invoke-MmpBackup $ExePath (Get-MmpDbEnv $DbServer $DbPort $DbName -TrustServerCert:$TrustServerCert) $MigrateUser $MigratePassword $Folder $null
if ($r.exit -eq 0) { Add-MmpStep $share 'backup' 'ok' } elseif ($r.exit -eq 3) { Add-MmpStep $share 'backup' 'fail' 'backup_locked' } else { Add-MmpStep $share 'backup' 'fail' "exit_$($r.exit)" }
Write-MmpShare $share $r.exit
exit $r.exit
