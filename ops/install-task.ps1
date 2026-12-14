<#
.SYNOPSIS
  Register EMS as a Windows scheduled task (Windows Server 2016 or later, Windows 10/11): start at boot, come back after a
  crash. No extra service wrapper.

.DESCRIPTION
  - Trigger 1: at system startup.
  - Trigger 2: every minute, forever. With MultipleInstances = IgnoreNew this is a no-op while EMS runs and
    restarts it within a minute or two if the process died (after a kill EMS waits until two cycles + 10 s have passed
    since the dead one's last heartbeat; Task Scheduler's own "restart on failure" only covers a failed *start*).
  - Runs as a dedicated local/domain account (not SYSTEM, not an administrator) with "run whether user is logged on or
    not". A bare name (-RunAs ems-svc) means the local account of that name when one exists - also on a domain-joined PC.
  - Order: the account is checked and the task registered (Task Scheduler checks the password) BEFORE any machine
    variable or folder permission is written, so a wrong password or a refused account changes nothing else.
  - Credentials are machine environment variables (EMS_DB_PASSWORD of the runtime login) entered here as secure input,
    or - with -SecretsFile - the DPAPI secrets file (ops/set-secret.ps1); then no password is left in the machine
    environment (one set there before is removed).
  - The run folder (EMS_RUN_DIR) holds run.json and stop requests (stop.ps1): only the task account, Administrators
    and SYSTEM may write there.
  Exit 0 registered and started - 10 not elevated - 11 account not found - 12 account is an administrator -
  13 Task Scheduler refused the password - 14 the account may not log on as a batch job (a policy; -GrantBatchLogon
  gives the right locally) - 15 the task did not start for another reason, or was never started. The last line printed is "code: <name>".

.EXAMPLE
  .\install-task.ps1 -ExePath 'C:\Program Files\EMS\ems.exe' -RunAs 'SVR\ems-svc' -DbServer 'db.example.local' -PfxPath 'C:\Program Files\EMS\ems.pfx' -HostNames ems.example.local -SecretsFile C:\ProgramData\EMS\secrets\secrets.bin
  .\install-task.ps1 -ExePath 'C:\Program Files\EMS\ems.exe' -RunAs ems-svc -DbServer localhost -Loopback
  .\install-task.ps1 -Uninstall                 # the task only (variables, folders and the secrets file stay)
  .\install-task.ps1 -Uninstall -PurgeSecrets   # also the secrets file and every EMS_* machine variable
  .\install-task.ps1 ... -DryRun                # print the task XML only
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
  # the storage server's certificate is not checked (EMS_DB_TRUST_CERT=1): a stock SQL Server on this same machine
  [switch]$DbTrustCert,
  # give the task account the right "Log on as a batch job" (local security policy). Without it Task Scheduler cannot
  # start the program for an ordinary account; a site whose policy is managed centrally grants it there instead
  [switch]$GrantBatchLogon,
  # non-interactive use (CI, install.ps1): the task account's credential and the runtime login's password; prompted when omitted
  [Management.Automation.PSCredential]$Credential,
  [Security.SecureString]$DbPassword,
  [Security.SecureString]$PfxPassword,
  [switch]$Uninstall,
  [switch]$PurgeSecrets,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
function Done([int]$Exit, [string]$Code) { Write-Host "code: $Code"; exit $Exit }

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "removed task $TaskName"
  } else { Write-Host "task $TaskName not found" }
  if ($PurgeSecrets) {
    $file = [Environment]::GetEnvironmentVariable('EMS_SECRETS_FILE', 'Machine')
    if (-not $file) { $file = 'C:\ProgramData\EMS\secrets\secrets.bin' }
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force; Write-Host 'removed the secrets file' }
    $names = @([Environment]::GetEnvironmentVariables('Machine').Keys | Where-Object { $_ -like 'EMS_*' })
    foreach ($k in $names) { [Environment]::SetEnvironmentVariable($k, $null, 'Machine') }
    Write-Host "removed $($names.Count) EMS_* machine variables"
    Done 0 'purged'
  }
  Write-Host '(environment variables, folders and the secrets file are left in place: -PurgeSecrets removes the secrets)'
  Done 0 'ok'
}

foreach ($p in 'ExePath', 'RunAs', 'DbServer') { if (-not $PSBoundParameters.ContainsKey($p)) { throw "-$p is required" } }
if (-not $DryRun -and -not (Test-Path $ExePath)) { throw "not found: $ExePath" }
# the web port - exactly one of: -PfxPath (HTTPS with that certificate file), -PlainHttpProxy <address> (plain HTTP for
# the approved HTTPS proxy at that address only), -Loopback (this machine only: a proxy or tunnel on this server, or a trial)
if (@($PfxPath, $PlainHttpProxy, $Loopback.IsPresent | Where-Object { $_ }).Count -ne 1) { throw 'say how the web port is opened: -PfxPath <file>, -PlainHttpProxy <address> or -Loopback' }

$action   = New-ScheduledTaskAction -Execute $ExePath -WorkingDirectory (Split-Path $ExePath -Parent)
$boot     = New-ScheduledTaskTrigger -AtStartup
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
$task = New-ScheduledTask -Action $action -Trigger $boot, $watchdog -Settings $settings -Description 'EMS monitoring platform (single executable)'

if ($DryRun) { $task | Export-ScheduledTask -ErrorAction SilentlyContinue; Write-Host '(dry run - nothing registered)'; return }
if (-not (Test-EmsElevated)) { Write-Host 'run this in an elevated PowerShell (as an administrator)'; Done 10 'not_elevated' }

# 1. the account: a bare name is the local account when there is one (on a domain PC it would otherwise mean the domain's)
$RunAs = Resolve-EmsAccount $RunAs
$sid = $null
try { $sid = (New-Object Security.Principal.NTAccount $RunAs).Translate([Security.Principal.SecurityIdentifier]) } catch { $sid = $null }
if (-not $sid) { Write-Host "account not found: $RunAs"; Done 11 'account_missing' }
# a direct member of the local Administrators group (nested domain groups are not evaluated: the site check says more)
$admins = @(); try { $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { $_.SID.Value }) } catch { $admins = @() }
if ($admins -contains $sid.Value) { Write-Host "$RunAs is an administrator: give EMS an ordinary account of its own"; Done 12 'account_is_admin' }

if ($GrantBatchLogon) {
  if (-not (Grant-EmsBatchLogon $sid.Value)) { Write-Host 'could not write the local security policy (Log on as a batch job)'; Done 14 'batch_right_failed' }
  Write-Host "granted 'Log on as a batch job' to $RunAs"
}

# 2. register (Task Scheduler checks the password here) - disabled until the machine settings below are written
if (-not $Credential) { $Credential = Get-Credential -UserName $RunAs -Message "Password for $RunAs (stored by Task Scheduler)" }
try {
  Register-ScheduledTask -TaskName $TaskName -InputObject $task -User $RunAs -Password $Credential.GetNetworkCredential().Password -Force -ErrorAction Stop | Out-Null
} catch {
  # a CIM error: the Win32 code is in the error id (HRESULT 0x8007052e) and in ErrorData (1326), the message is localized
  $code = $null; try { $code = $_.Exception.ErrorData.error_Code } catch { $code = $null }
  if ("$($_.FullyQualifiedErrorId)" -match '0x8007052e' -or $code -eq 1326) { Write-Host 'Task Scheduler refused the user name or password'; Done 13 'bad_password' }
  throw
}
Disable-ScheduledTask -TaskName $TaskName | Out-Null

# 3. machine environment: names only in this script, values typed by the operator (or given as SecureString)
# (a proxy given as an IPv6 address reaches EMS over IPv6: every address of both families then)
$bind = if ($Loopback) { '127.0.0.1' } elseif ($PlainHttpProxy -match ':') { '::' } else { '0.0.0.0' }
$vars = @{ EMS_DB_SERVER = $DbServer; EMS_DB_PORT = "$DbPort"; EMS_DB_NAME = $DbName; EMS_DB_USER = $DbUser; EMS_PORT = "$Port"; EMS_HOST = $bind; EMS_LOG_DIR = $LogDir; EMS_RUN_DIR = $RunDir }
# the settings of the other ways are removed (both together is a start refusal)
$vars.EMS_TLS_PFX = if ($PfxPath) { $PfxPath } else { $null }
$vars.EMS_PLAIN_HTTP = if ($PlainHttpProxy) { '1' } else { $null }
$vars.EMS_PROXY = if ($PlainHttpProxy) { $PlainHttpProxy } else { $null }
if ($HostNames) { $vars.EMS_HOSTS = ($HostNames -join ',') }
$vars.EMS_DB_TRUST_CERT = if ($DbTrustCert) { '1' } else { $null }
# without -SecretsFile the setting is removed (an installation made with one before would otherwise still demand the file)
$vars.EMS_SECRETS_FILE = if ($SecretsFile) { $SecretsFile } else { $null }
if ($SecretsFile) { $vars.EMS_DB_PASSWORD = $null; $vars.EMS_TLS_PFX_PASSWORD = $null }   # the file holds them; none stays in the machine environment
foreach ($k in $vars.Keys) { [Environment]::SetEnvironmentVariable($k, $vars[$k], 'Machine') }
if (-not $SecretsFile) {
  $given = @{ EMS_DB_PASSWORD = $DbPassword; EMS_TLS_PFX_PASSWORD = $PfxPassword }
  foreach ($k in @('EMS_DB_PASSWORD') + @(if ($PfxPath) { 'EMS_TLS_PFX_PASSWORD' })) {
    $s = $given[$k]
    if (-not $s -and [Environment]::GetEnvironmentVariable($k, 'Machine')) { continue }   # kept from before
    if (-not $s) { $s = Read-Host "$k" -AsSecureString }
    [Environment]::SetEnvironmentVariable($k, (ConvertFrom-EmsSecure $s), 'Machine')
  }
}
# log and run folders: the ACL is replaced, not merged - no inherited or earlier entries; full control for SYSTEM and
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
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'Modify', $inherit, 'None', 'Allow')))
  Set-Acl -Path $dir -AclObject $acl
}

# 4. enable and start; Task Scheduler says within a few seconds whether the account could log on
Enable-ScheduledTask -TaskName $TaskName | Out-Null
Start-ScheduledTask -TaskName $TaskName
# HRESULTs as unsigned numbers (a hex literal above 0x7FFFFFFF is a negative int in PowerShell 5.1)
$NOT_YET_RUN = [uint32]267011; $RUNNING = [uint32]267009; $BATCH_DENIED = [uint32]2147943785; $BAD_PASSWORD = [uint32]2147943726
$result = $null
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  $result = [uint32]$info.LastTaskResult
  if ($state -eq 'Running') { break }
  if ($result -ne $NOT_YET_RUN -and $result -ne $RUNNING -and $result -ne 0) { break }
}
# LastTaskResult is EMS's own exit code once it ran (1, 3, 4, 5: a start refusal, said in ems.log - not this script's
# business); Task Scheduler's own failures to start it are HRESULTs (0x8xxxxxxx)
if ($state -ne 'Running' -and $result -ge [uint32]2147483648) {
  if ($result -eq $BATCH_DENIED) { Write-Host "the account may not log on as a batch job here (a local or domain policy): ask for 'Log on as a batch job' for $RunAs"; Done 14 'batch_logon_denied' }
  if ($result -eq $BAD_PASSWORD) { Write-Host 'the stored password does not work for the account'; Done 13 'bad_password' }
  Write-Host ('the task did not start: 0x{0:X8}' -f $result); Done 15 'task_start_failed'
}
# never started at all: Task Scheduler could not log the account on (most often the batch-logon right is missing)
if ($state -ne 'Running' -and $result -eq $NOT_YET_RUN) { Write-Host "Task Scheduler did not start the program for $RunAs - does the account hold 'Log on as a batch job'? (-GrantBatchLogon)"; Done 15 'task_not_run' }
Write-Host "registered and started $TaskName -> $(if ($PfxPath) { 'https' } else { 'http' })://localhost:$Port/"
Write-Host "check: Get-ScheduledTaskInfo -TaskName $TaskName ; kill test: Stop-Process -Name ems -Force, then wait up to 2 minutes"
Done 0 'ok'
