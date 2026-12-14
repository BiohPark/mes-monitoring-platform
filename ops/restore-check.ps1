<#
.SYNOPSIS
  Prove that a backup file restores: verify it, restore it into a new throwaway database, read it, drop it
  (ems.exe --restore-check). The live database is never touched.

.DESCRIPTION
  Needs a login that may create databases (dbcreator or sysadmin) — typed here, used for this one run. The copy gets a
  fresh name (<db>_rc_<UTC time>_<random>) and fresh file names in the instance's default data and log folders; it is
  dropped at the end, also after a failure. Free space is checked when the login may see it.
  What is printed: verify ok, the schema history compared with this ems.exe (match · prefix = an older release ·
  foreign), administrators, row counts, dropped yes. Record it as the restore drill (docs/operations.md, Backup).
  Exit 0 restorable · 2 the file is not a usable backup · 3 foreign schema history · 5 the login may not restore.

.EXAMPLE
  .\ops\restore-check.ps1 -File 'E:\SQLBackup\EMS\ems_20261214T083000Z_a1b2c3.bak' -DbaUser sa
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string]$File,
  [Parameter(Mandatory)] [string]$DbaUser,
  [string]$ExePath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'ems.exe'),
  [string]$DbServer, [int]$DbPort, [switch]$TrustServerCert,
  [Security.SecureString]$DbaPassword
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$share = New-EmsShare 'restore_check'
if (-not $DbaPassword) { $DbaPassword = Read-Host "password for $DbaUser" -AsSecureString }
$e = Get-EmsDbEnv $DbServer $DbPort 'master' -TrustServerCert:$TrustServerCert
$e.EMS_DBA_USER = $DbaUser; $e.EMS_DBA_PASSWORD = (ConvertFrom-EmsSecure $DbaPassword)
$r = Invoke-EmsExe $ExePath @('--restore-check', $File) $e -Capture
$e.EMS_DBA_PASSWORD = $null
$r.out | Where-Object { $_ -notmatch '^\{' } | ForEach-Object { Write-Host $_ }
$kv = ConvertFrom-EmsKv $r.out
$codes = @{ 2 = 'backup_unusable'; 3 = 'restore_check_foreign'; 5 = 'restore_not_permitted' }
if ($r.exit -eq 0) { Add-EmsStep $share 'restore_check' 'ok' } else { $c = $codes[[int]$r.exit]; if (-not $c) { $c = "exit_$($r.exit)" }; Add-EmsStep $share 'restore_check' 'fail' $c }
if ($kv.dropped -and $kv.dropped -ne 'yes') { Write-Warning "the copy $($kv.copy) was not dropped: drop it by hand" }
Write-EmsShare $share $r.exit
exit $r.exit
