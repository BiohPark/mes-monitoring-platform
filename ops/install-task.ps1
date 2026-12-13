<#
.SYNOPSIS
  Register EMS as a Windows Server 2022 scheduled task: start at boot, come back after a crash. No extra service wrapper.

.DESCRIPTION
  - Trigger 1: at system startup.
  - Trigger 2: every minute, forever. With MultipleInstances = IgnoreNew this is a no-op while EMS runs and
    restarts it within a minute if the process died (Task Scheduler's own "restart on failure" only covers
    a failed *start*, not a process that exits later — both are set).
  - Runs as a dedicated local/domain account (not SYSTEM) with "run whether user is logged on or not".
  - Credentials are machine environment variables (EMS_DB_PASSWORD of the runtime login), entered here as secure
    input, never written to files or the task definition. The first administrator is created by migrate.ps1, so its
    password never stays in the machine environment.
  - The run folder (EMS_RUN_DIR) holds run.json and stop requests (stop.ps1): only the task account, Administrators
    and SYSTEM may write there.

.EXAMPLE
  .\install-task.ps1 -ExePath D:\ems\ems.exe -RunAs 'SVR\ems-svc' -DbServer 'db.example.local' -PfxPath D:\ems\ems.pfx -HostNames ems.example.local -SecretsFile C:\ProgramData\EMS\secrets\secrets.bin
  .\install-task.ps1 -ExePath D:\ems\ems.exe -RunAs 'SVR\ems-svc' -DbServer 'db.example.local' -Loopback
  .\install-task.ps1 -Uninstall
  .\install-task.ps1 -ExePath D:\ems\ems.exe -RunAs 'SVR\ems-svc' -DbServer 'db.example.local' -DryRun   # print the task XML only
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'EMS',
  [string]$ExePath,
  [string]$RunAs,
  [string]$DbServer,
  [int]$DbPort = 1433,
  [string]$DbName = 'ems',
  [string]$DbUser = 'ems_app',
  [int]$Port = 8480,
  [string]$LogDir = 'C:\ProgramData\EMS\logs',
  [string]$RunDir = 'C:\ProgramData\EMS\run',
  [string]$PfxPath,
  [string]$PlainHttpProxy,
  [switch]$Loopback,
  [string[]]$HostNames,
  [string]$SecretsFile,
  [switch]$Uninstall,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "removed task $TaskName (environment variables are left in place)"
  } else { Write-Host "task $TaskName not found" }
  return
}

foreach ($p in 'ExePath', 'RunAs', 'DbServer') { if (-not $PSBoundParameters.ContainsKey($p)) { throw "-$p is required" } }
if (-not $DryRun -and -not (Test-Path $ExePath)) { throw "not found: $ExePath" }

$action   = New-ScheduledTaskAction -Execute $ExePath -WorkingDirectory (Split-Path $ExePath -Parent)
$boot     = New-ScheduledTaskTrigger -AtStartup
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
$task = New-ScheduledTask -Action $action -Trigger $boot, $watchdog -Settings $settings -Description 'EMS monitoring platform (single executable)'

if ($DryRun) { $task | Export-ScheduledTask -ErrorAction SilentlyContinue; Write-Host '(dry run — nothing registered)'; return }

# machine environment: names only in this script, values typed by the operator
# the web port — exactly one of: -PfxPath (HTTPS with that certificate file), -PlainHttpProxy <address> (plain HTTP for
# the approved HTTPS proxy at that address only), -Loopback (this machine only: a proxy or tunnel on this server, or a trial)
if (@($PfxPath, $PlainHttpProxy, $Loopback.IsPresent | Where-Object { $_ }).Count -ne 1) { throw 'say how the web port is opened: -PfxPath <file>, -PlainHttpProxy <address> or -Loopback' }
# (a proxy given as an IPv6 address reaches EMS over IPv6: every address of both families then)
$bind = if ($Loopback) { '127.0.0.1' } elseif ($PlainHttpProxy -match ':') { '::' } else { '0.0.0.0' }
$vars = @{ EMS_DB_SERVER = $DbServer; EMS_DB_PORT = "$DbPort"; EMS_DB_NAME = $DbName; EMS_DB_USER = $DbUser; EMS_PORT = "$Port"; EMS_HOST = $bind; EMS_LOG_DIR = $LogDir; EMS_RUN_DIR = $RunDir }
# the settings of the other ways are removed (both together is a start refusal)
$vars.EMS_TLS_PFX = if ($PfxPath) { $PfxPath } else { $null }
$vars.EMS_PLAIN_HTTP = if ($PlainHttpProxy) { '1' } else { $null }
$vars.EMS_PROXY = if ($PlainHttpProxy) { $PlainHttpProxy } else { $null }
if ($HostNames) { $vars.EMS_HOSTS = ($HostNames -join ',') }
# without -SecretsFile the setting is removed (an installation made with one before would otherwise still demand the file)
$vars.EMS_SECRETS_FILE = if ($SecretsFile) { $SecretsFile } else { $null }
foreach ($k in $vars.Keys) { [Environment]::SetEnvironmentVariable($k, $vars[$k], 'Machine') }
# with a secrets file (ops/set-secret.ps1, run as the task account) no password goes into the machine environment
foreach ($k in @('EMS_DB_PASSWORD') + $(if ($PfxPath) { 'EMS_TLS_PFX_PASSWORD' })) {
  if (-not $SecretsFile -and -not [Environment]::GetEnvironmentVariable($k, 'Machine')) {
    $s = Read-Host "$k" -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
    [Environment]::SetEnvironmentVariable($k, $plain, 'Machine'); $plain = $null
  }
}
# log and run folders: the ACL is replaced, not merged — no inherited or earlier entries; full control for SYSTEM and
# Administrators, modify for the task account. Anyone else can neither read the logs nor ask EMS to stop.
foreach ($dir in $LogDir, $RunDir) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'))   # an earlier owner could change the ACL back
  $inherit = 'ContainerInherit, ObjectInherit'
  foreach ($who in 'S-1-5-18', 'S-1-5-32-544') {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $who), 'FullControl', $inherit, 'None', 'Allow')))
  }
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($RunAs, 'Modify', $inherit, 'None', 'Allow')))
  Set-Acl -Path $dir -AclObject $acl
}

$cred = Get-Credential -UserName $RunAs -Message "Password for $RunAs (stored by Task Scheduler)"
Register-ScheduledTask -TaskName $TaskName -InputObject $task -User $cred.UserName -Password $cred.GetNetworkCredential().Password -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "registered and started $TaskName → $(if ($PfxPath) { 'https' } else { 'http' })://localhost:$Port/"
Write-Host "check: Get-ScheduledTaskInfo -TaskName $TaskName ; kill test: Stop-Process -Name ems -Force, then wait 1 minute"
