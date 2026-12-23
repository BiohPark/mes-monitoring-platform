<#
.SYNOPSIS
  Register MMP as a Windows scheduled task (Windows Server or Windows 10/11 with the ScheduledTasks module): start at boot, come back after a
  crash. No extra service wrapper.

.DESCRIPTION
  - Trigger 1: at system startup.
  - Trigger 2: every minute, forever. With MultipleInstances = IgnoreNew this is a no-op while MMP runs and
    restarts it within a minute or two if the process died (after a kill MMP waits until two cycles + 10 s have passed
    since the dead one's last heartbeat; Task Scheduler's own "restart on failure" only covers a failed *start*).
  - Runs as a dedicated local/domain account (not SYSTEM, not an administrator) with "run whether user is logged on or
    not". A bare name (-RunAs mmp-svc) means the local account of that name when one exists - also on a domain-joined PC.
  - Order: the account is checked and the task registered (Task Scheduler checks the password) BEFORE any machine
    variable or folder permission is written, so a wrong password or a refused account changes nothing else.
  - Settings (database, port, folders) are written into the installation's settings file
    (C:\ProgramData\MMP\config\mmp.env) - nothing into the machine environment. The task
    starts mmp.exe with --settings <that file>.
  - Passwords: with -SecretsFile in the DPAPI secrets file (ops/set-secret.ps1), none in the machine environment;
    without it the runtime login's password is a machine variable, entered here as secure input.
  - The run folder (MMP_RUN_DIR) holds run.json and stop requests (stop.ps1): only the task account, Administrators
    and SYSTEM may write there.
  Exit 0 registered and started - 10 not elevated - 11 account not found - 12 account is an administrator -
  13 Task Scheduler refused the password - 14 the account may not log on as a batch job (a policy; -GrantBatchLogon
  gives the right locally) - 15 the task did not start for another reason, or was never started. The last line printed is "code: <name>".

.EXAMPLE
  .\install-task.ps1 -ExePath 'C:\Program Files\MMP\mmp.exe' -RunAs 'SVR\mmp-svc' -DbServer 'db.example.local' -PfxPath 'C:\Program Files\MMP\mmp.pfx' -HostNames mmp.example.local -SecretsFile C:\ProgramData\MMP\secrets\secrets.bin
  .\install-task.ps1 -ExePath 'C:\Program Files\MMP\mmp.exe' -RunAs mmp-svc -DbServer localhost -Loopback
  .\install-task.ps1 -Uninstall                 # the task only (variables, folders and the secrets file stay)
  .\install-task.ps1 -Uninstall -PurgeSecrets   # also the secrets file and every MMP_* machine variable
  .\install-task.ps1 ... -DryRun                # print the task XML only
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'MMP',
  [string]$ExePath,
  [string]$RunAs,
  [string]$DbServer,
  [int]$DbPort = 1433,
  [string]$DbName = 'mmp',
  [string]$DbUser = 'mmp_app',
  [int]$Port = 8480,
  [string]$LogDir = 'C:\ProgramData\MMP\logs',
  [string]$RunDir = 'C:\ProgramData\MMP\run',
  [string]$PfxPath,
  [string]$PlainHttpProxy,
  [switch]$Loopback,
  [string[]]$HostNames,
  [string]$SecretsFile,
  # the CA that signed the storage server's certificate (a PEM file); not together with -DbTrustCert
  [string]$DbCaFile,
  # the storage server's certificate is not checked (MMP_DB_TRUST_CERT=1): a stock SQL Server on this same machine
  [switch]$DbTrustCert,
  # give the task account the right "Log on as a batch job" (local security policy). Without it Task Scheduler cannot
  # start the program for an ordinary account; a site whose policy is managed centrally grants it there instead
  [switch]$GrantBatchLogon,
  # non-interactive use (CI, install.ps1): the task account's credential and the runtime login's password; prompted when omitted
  [Management.Automation.PSCredential]$Credential,
  [Security.SecureString]$DbPassword,
  [Security.SecureString]$PfxPassword,
  # install.ps1 -Settings: the checked settings, written as they are instead of the parameters above (nothing of an
  # earlier settings file is kept)
  $SettingsMap,
  # install.ps1: .registered is set once the task is this run's (before that, a failure has changed nothing)
  [hashtable]$Progress = @{},
  [switch]$Uninstall,
  [switch]$PurgeSecrets,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$EnvFile = $script:MmpEnvFile   # one installation a machine: its settings are C:\ProgramData\MMP\config\mmp.env
function Done([int]$Exit, [string]$Code) { Write-Host "code: $Code"; exit $Exit }

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "removed task $TaskName"
  } else { Write-Host "task $TaskName not found" }
  if ($PurgeSecrets) {
    # the secrets file this installation names (in its settings file, or - an older installation - the machine variable)
    $file = Get-MmpSetting 'MMP_SECRETS_FILE' 'C:\ProgramData\MMP\secrets\secrets.bin'
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force; Write-Host 'removed the secrets file' }
    if (Test-Path -LiteralPath $EnvFile) { Remove-Item -LiteralPath $EnvFile -Force; Write-Host 'removed the settings file' }
    $names = @([Environment]::GetEnvironmentVariables('Machine').Keys | Where-Object { $_ -like 'MMP_*' })
    foreach ($k in $names) { [Environment]::SetEnvironmentVariable($k, $null, 'Machine') }
    Write-Host "removed $($names.Count) MMP_* machine variables"
    Done 0 'purged'
  }
  Write-Host '(the settings file, folders and the secrets file are left in place: -PurgeSecrets removes the settings and the secrets)'
  Done 0 'ok'
}

if ($SettingsMap) {
  $DbServer = $SettingsMap['MMP_DB_SERVER']; $PfxPath = $SettingsMap['MMP_TLS_PFX']; $SecretsFile = $SettingsMap['MMP_SECRETS_FILE']
  $LogDir = $SettingsMap['MMP_LOG_DIR']; $RunDir = $SettingsMap['MMP_RUN_DIR']; $Port = [int]$SettingsMap['MMP_PORT']
  if (-not $DbServer -or -not $LogDir -or -not $RunDir) { throw 'the settings are not complete' }
}
foreach ($p in @('ExePath', 'RunAs') + @(if (-not $SettingsMap) { 'DbServer' })) { if (-not $PSBoundParameters.ContainsKey($p)) { throw "-$p is required" } }
if (-not $DryRun -and -not (Test-Path $ExePath)) { throw "not found: $ExePath" }
# (the task starts in another folder than this one: what is written down for it is a full path)
if (-not $SettingsMap) {
  if ($DbCaFile) { $DbCaFile = Get-MmpFullPath $DbCaFile }
  if ($PfxPath) { $PfxPath = Get-MmpFullPath $PfxPath }
  if ($SecretsFile) { $SecretsFile = Get-MmpFullPath $SecretsFile }
}
# the web port - exactly one of: -PfxPath (HTTPS with that certificate file), -PlainHttpProxy <address> (plain HTTP for
# the approved HTTPS proxy at that address only), -Loopback (this machine only: a proxy or tunnel on this server, or a trial)
if (-not $SettingsMap -and @($PfxPath, $PlainHttpProxy, $Loopback.IsPresent | Where-Object { $_ }).Count -ne 1) { throw 'say how the web port is opened: -PfxPath <file>, -PlainHttpProxy <address> or -Loopback' }

# the task starts MMP with its settings file named (quoted: a path may have a space in it)
$action   = New-ScheduledTaskAction -Execute $ExePath -Argument "--settings `"$EnvFile`"" -WorkingDirectory (Split-Path $ExePath -Parent)
$boot     = New-ScheduledTaskTrigger -AtStartup
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
# (registered disabled, so that no trigger starts it before its settings are written; enabled at the end)
$settings = New-ScheduledTaskSettingsSet -Disable `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
$task = New-ScheduledTask -Action $action -Trigger $boot, $watchdog -Settings $settings -Description 'MMP monitoring platform (single executable)'

if ($DryRun) { $task | Export-ScheduledTask -ErrorAction SilentlyContinue; Write-Host '(dry run - nothing registered)'; return }
if (-not (Test-MmpElevated)) { Write-Host 'run this in an elevated PowerShell (as an administrator)'; Done 10 'not_elevated' }

# 1. the account: a bare name is the local account when there is one (on a domain PC it would otherwise mean the domain's)
$RunAs = Resolve-MmpAccount $RunAs
$sid = $null
try { $sid = (New-Object Security.Principal.NTAccount $RunAs).Translate([Security.Principal.SecurityIdentifier]) } catch { $sid = $null }
if (-not $sid) { Write-Host "account not found: $RunAs"; Done 11 'account_missing' }
# a direct member of the local Administrators group (nested domain groups are not evaluated: the site check says more)
$admins = @(); try { $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { $_.SID.Value }) } catch { $admins = @() }
if ($admins -contains $sid.Value) { Write-Host "$RunAs is an administrator: give MMP an ordinary account of its own"; Done 12 'account_is_admin' }

if ($GrantBatchLogon) {
  if (-not (Grant-MmpBatchLogon $sid.Value)) { Write-Host 'could not write the local security policy (Log on as a batch job)'; Done 14 'batch_right_failed' }
  Write-Host "granted 'Log on as a batch job' to $RunAs"
}

if ((Test-MmpTaskIsOurs $TaskName $ExePath) -eq $false) { Write-Host "a scheduled task named $TaskName exists and runs something else: not replaced (-TaskName gives MMP's task another name)"; Done 15 'task_name_taken' }

# the settings file's content: everything this script was told, and nothing in the machine environment. Put together
# and checked here, BEFORE the task is registered: a value the file cannot hold stops the script with nothing changed.
# (a proxy given as an IPv6 address reaches MMP over IPv6: every address of both families then)
$bind = if ($Loopback) { '127.0.0.1' } elseif ($PlainHttpProxy -match ':') { '::' } else { '0.0.0.0' }
$vars = [ordered]@{ MMP_DB_SERVER = $DbServer; MMP_DB_PORT = "$DbPort"; MMP_DB_NAME = $DbName; MMP_DB_USER = $DbUser
  MMP_DB_TRUST_CERT = $(if ($DbTrustCert) { '1' } else { '' }); MMP_DB_CA_FILE = "$DbCaFile"
  MMP_PORT = "$Port"; MMP_HOST = $bind; MMP_HOSTS = $(if ($HostNames) { $HostNames -join ',' } else { '' })
  # exactly one way of opening the web port is written (two together is a start refusal)
  MMP_TLS_PFX = "$PfxPath"; MMP_PLAIN_HTTP = $(if ($PlainHttpProxy) { '1' } else { '' }); MMP_PROXY = "$PlainHttpProxy"
  MMP_SECRETS_FILE = "$SecretsFile"; MMP_LOG_DIR = $LogDir; MMP_RUN_DIR = $RunDir }
# what the file already has and this script has no parameter for stays (a CA file, HSTS, timings set by hand)
# (from the file when there is one; from the machine variables when this run switches an older installation over)
$keep = @('MMP_HSTS', 'MMP_COOKIE_SECURE', 'MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_TLS_CHECK_MS', 'MMP_MIGRATE_LOCK_MS',
  'MMP_LDAP_URL', 'MMP_LDAP_DOMAIN', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_MAX_FAILURES', 'MMP_LDAP_FAILURE_MINUTES') + @(if (-not $DbCaFile -and -not $DbTrustCert) { 'MMP_DB_CA_FILE' })
if ($SettingsMap) { $vars = $SettingsMap } else { foreach ($k in $keep) { $v = Get-MmpSetting $k; if ($v) { $vars[$k] = $v } } }
if ($DbTrustCert -and $DbCaFile) { throw '-DbTrustCert (do not check the certificate) and -DbCaFile (check it against this CA) cannot go together' }
Test-MmpEnvValues $vars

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
$Progress.registered = $true

# 3. the two passwords: in the secrets file (set-secret.ps1), or - without one - machine variables as before
if (-not $SecretsFile) {
  # a password kept from before belongs to the server and the login it was given for: with another one it is asked for
  # again (looked at before the new settings are written; a run that stopped half-way asks again too)
  $moved = @('MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_USER' | Where-Object { $was = Get-MmpInstalledSetting $_; $was -and $was -ine "$($vars[$_])" }).Count -gt 0
  $given = @{ MMP_DB_PASSWORD = $DbPassword; MMP_TLS_PFX_PASSWORD = $PfxPassword }
  foreach ($k in @('MMP_DB_PASSWORD') + @(if ($PfxPath) { 'MMP_TLS_PFX_PASSWORD' })) {
    $s = $given[$k]
    if (-not $s -and [Environment]::GetEnvironmentVariable($k, 'Machine') -and -not ($moved -and $k -eq 'MMP_DB_PASSWORD')) { continue }   # kept from before
    if (-not $s) { $s = Read-Host "$k" -AsSecureString }
    [Environment]::SetEnvironmentVariable($k, (ConvertFrom-MmpSecure $s), 'Machine')
  }
} else { foreach ($k in 'MMP_DB_PASSWORD', 'MMP_TLS_PFX_PASSWORD') { if ([Environment]::GetEnvironmentVariable($k, 'Machine')) { [Environment]::SetEnvironmentVariable($k, $null, 'Machine') } } }
# the settings file (its content was put together and checked above, before the task was touched)
Write-MmpEnvFile $EnvFile $vars $sid
Write-Host "settings: $EnvFile"
# settings an earlier installation left in the machine environment are not used any more (the file is): said, not removed
$stale = @([Environment]::GetEnvironmentVariables('Machine').Keys | Where-Object { "$_" -like 'MMP_*' -and "$_" -notmatch '^MMP_(SRC_.*|[A-Z_]*PASSWORD|SETTINGS_FILE)$' })
if ($stale.Count) { Write-Host "note: $($stale.Count) MMP_* setting(s) are still in the machine environment; MMP ignores them now (remove them when convenient)" }
# log and run folders: the ACL is replaced, not merged - no inherited or earlier entries; full control for SYSTEM and
# Administrators, modify for the task account. Anyone else can neither read the logs nor ask MMP to stop.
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
  [IO.Directory]::SetAccessControl($dir, $acl)   # (Set-Acl -Path would read [ ] in a folder's name as a pattern)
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
# LastTaskResult is MMP's own exit code once it ran (1, 3, 4, 5: a start refusal, said in mmp.log - not this script's
# business); Task Scheduler's own failures to start it are HRESULTs (0x8xxxxxxx)
if ($state -ne 'Running' -and $result -ge [uint32]2147483648) {
  if ($result -eq $BATCH_DENIED) { Write-Host "the account may not log on as a batch job here (a local or domain policy): ask for 'Log on as a batch job' for $RunAs"; Done 14 'batch_logon_denied' }
  if ($result -eq $BAD_PASSWORD) { Write-Host 'the stored password does not work for the account'; Done 13 'bad_password' }
  Write-Host ('the task did not start: 0x{0:X8}' -f $result); Done 15 'task_start_failed'
}
# never started at all: Task Scheduler could not log the account on (most often the batch-logon right is missing)
if ($state -ne 'Running' -and $result -eq $NOT_YET_RUN) { Write-Host "Task Scheduler did not start the program for $RunAs - does the account hold 'Log on as a batch job'? (-GrantBatchLogon)"; Done 15 'task_not_run' }
Write-Host "registered and started $TaskName -> $(if ($PfxPath) { 'https' } else { 'http' })://localhost:$Port/"
Write-Host "check: Get-ScheduledTaskInfo -TaskName $TaskName ; kill test: Stop-Process -Name mmp -Force, then wait up to 2 minutes"
Done 0 'ok'
