<#
.SYNOPSIS
  Shared by the MMP scripts (dot-sourced): the share block, reading mmp.log, small Windows helpers.
  Windows PowerShell 5.1 and PowerShell 7.

.DESCRIPTION
  The share block is what may leave the machine for support: step names, results and codes from the fixed lists below,
  exit codes and counts. Anything else - a host or account name that looks like a code, a path, an address - is written
  "other". The scripts' own console output (paths, names) stays on the machine.
#>

$script:MmpSteps = @('settings', 'prereq', 'collision', 'journal', 'sql', 'probe', 'import', 'collect', 'boot', 'kill', 'clock', 'remove', 'left', 'provoke', 'legacy', 'verify', 'motw', 'copy', 'account', 'sleep', 'secrets', 'migrate', 'task', 'start', 'ready', 'health',
  'backup', 'stop', 'swap', 'scripts', 'grants', 'record', 'restore_check', 'rollback', 'uninstall')
$script:MmpResults = @('ok', 'skip', 'warn', 'fail')
$script:MmpCodes = @(
  # files
  'sha_mismatch', 'file_missing', 'list_missing', 'motw_blocked', 'installed_other', 'same_build', 'copy_failed',
  # accounts and the machine
  'not_elevated', 'account_missing', 'account_is_admin', 'account_ambiguous', 'batch_logon_denied', 'bad_password', 'task_start_failed',
  'sleep_on_ac', 'no_sleep_info',
  # the executable's own refusals and events (docs/operations.md, Start refusals)
  'schema_behind', 'migration_running', 'schema_lock_lost', 'instance_running', 'instance_lock_lost', 'lock_not_held', 'schema_refused',
  'admin_missing', 'admin_disabled', 'admin_password_short', 'runtime_privileged', 'runtime_grants_missing',
  'secrets_unreadable', 'plain_http_refused', 'plain_http_needs_proxy', 'tls_config_conflict', 'tls_pfx_unreadable',
  'db_cert_config_conflict', 'db_ca_file_unreadable', 'env_file_missing', 'env_file_unreadable', 'env_file_invalid', 'env_file_secret', 'db_connect_failed', 'migrate_locked', 'migrate_denied', 'heartbeat_recent',
  'backup_locked', 'backup_unusable', 'restore_not_permitted', 'restore_check_foreign', 'restore_space_short', 'fatal',
  # a prepared settings file (mmp.exe --check-settings, install.ps1 -Settings)
  'settings_invalid', 'required_missing', 'port_invalid', 'number_invalid', 'switch_invalid', 'path_not_full', 'path_collision', 'ldap_url_invalid', 'ldap_domain_invalid', 'ldap_needs_https',
  'settings_conflict', 'settings_in_release', 'settings_changed', 'settings_secrets_changed', 'settings_check_failed',
  # the scripts' own
  'ready_timeout', 'not_running', 'hard_kill', 'no_record', 'restore_needed', 'no_backup', 'has_migrations', 'old_build_started', 'purged',
  'task_not_run', 'batch_right_failed', 'legacy_install_found', 'legacy_check_failed', 'task_name_taken', 'not_restored',
  # the trial kit (ops/trial.ps1)
  'sql_unreachable', 'sql_not_sysadmin', 'sql_windows_auth_only', 'sql_tcp_off', 'sql_dynamic_port', 'exists_already', 'no_journal', 'journal_exists', 'left_not_ours', 'nothing_left', 'kept_logs',
  'not_collected', 'no_ready_since_boot', 'probe_mismatch', 'acl_open', 'not_installed', 'stopped_by_hook', 'import_refused', 'account_failed', 'policy_unreadable', 'profile_in_use', 'rollback_incompatible', 'settings_newer', 'wrong_database', 'upgrade_incomplete', 'resumed', 'backup_file_reused', 'restore_check_copy_left', 'wrong_database', 'prev_changed', 'wrong_recovery_point', 'unlisted_file')

function New-MmpShare([string]$Script) {
  return @{ script = $Script; version = 'unknown'; lines = New-Object Collections.Generic.List[string]; exit = $null }
}
# one line: step result [code]; what is not on the lists becomes "other"
function Add-MmpStep($Share, [string]$Step, [string]$Result, [string]$Code) {
  $s = if ($script:MmpSteps -contains $Step) { $Step } else { 'other' }
  $r = if ($script:MmpResults -contains $Result) { $Result } else { 'other' }
  $line = "step $s $r"
  if ($Code) {
    $c = if ($script:MmpCodes -contains $Code) { $Code } elseif ($Code -match '^(exit|http)_\d{1,3}$') { $Code } else { 'other' }
    $line += " $c"
  }
  $Share.lines.Add($line)
}
function Set-MmpShareVersion($Share, [string]$Version) {
  # the build's own form only: 0.1.0+0123456789ab
  if ($Version -match '^\d{1,3}\.\d{1,3}\.\d{1,3}(\+[0-9a-f]{7,40})?$') { $Share.version = $Version } else { $Share.version = 'other' }
}
function Write-MmpShare($Share, [int]$Exit) {
  $Share.exit = $Exit
  Write-Host ''
  Write-Host '----- MMP-SHARE (this block may be sent to support) -----'
  Write-Host "MMP-SHARE v1 $($Share.script) $($Share.version)"
  foreach ($l in $Share.lines) { Write-Host $l }
  Write-Host "exit $Exit"
  Write-Host '----- end -----'
}

# the build an executable reports: "<version>+<commit>" from build-info.json next to it (the release folder), else unknown
function Get-MmpBuild([string]$Folder) {
  $f = Join-Path $Folder 'build-info.json'
  if (-not (Test-Path -LiteralPath $f)) { return 'unknown' }
  try { $b = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json; return "$($b.version)+$($b.commit)" } catch { return 'unknown' }
}

# events of mmp.log written after $Since (UTC), parsed; lines that are not JSON are skipped
function Get-MmpEvents([string]$LogDir, [datetime]$Since) {
  $f = Join-Path $LogDir 'mmp.log'
  if (-not (Test-Path -LiteralPath $f)) { return @() }
  $out = @()
  foreach ($line in (Get-Content -LiteralPath $f -Tail 2000 -ErrorAction SilentlyContinue)) {
    try { $e = $line | ConvertFrom-Json } catch { continue }
    if (-not $e.at) { continue }
    try { $t = ([datetime]$e.at).ToUniversalTime() } catch { continue }
    if ($t -ge $Since) { $out += $e }
  }
  return $out
}

# wait for MMP to say ready (after $Since) or refuse to start; returns @{ ok; code; event }
$script:MmpRefusals = @('schema_behind', 'migration_running', 'schema_lock_lost', 'instance_running', 'instance_lock_lost', 'lock_not_held', 'schema_refused',
  'admin_missing', 'runtime_privileged', 'runtime_grants_missing', 'secrets_unreadable', 'plain_http_refused', 'plain_http_needs_proxy',
  'tls_config_conflict', 'tls_pfx_unreadable', 'db_cert_config_conflict', 'db_ca_file_unreadable', 'env_file_missing', 'env_file_unreadable', 'env_file_invalid', 'env_file_secret', 'fatal')
# -UntilReady: a refusal is not an answer (after a kill the first restarts are refused until the old heartbeat is old enough)
function Wait-MmpReady([string]$LogDir, [datetime]$Since, [int]$TimeoutSec = 150, [switch]$UntilReady) {
  $start = Get-Date
  $deadline = $start.AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $refusal = $null
    $beside = Join-Path (Split-Path (Split-Path $script:MmpEnvFile -Parent) -Parent) 'logs'
    $events = @(Get-MmpEvents $LogDir $Since) + @(if ($beside -ine $LogDir) { Get-MmpEvents $beside $Since | Where-Object { "$($_.event)" -like 'env_file_*' } })
    foreach ($e in $events) {
      if ($e.event -eq 'ready') { return @{ ok = $true; code = $null; event = $e } }
      # "another MMP wrote its heartbeat moments ago" passes by itself (after a kill, or a restore of a backup taken while
      # MMP ran): the task tries again every minute - not an answer
      if ($e.event -eq 'instance_running' -and [string]$e.reason -eq 'heartbeat_recent') { continue }
      if ($script:MmpRefusals -contains $e.event) { $refusal = $e }
    }
    # the task retries a refused start every minute; a refusal that is still the last word after 20 s is the answer
    if ($refusal -and -not $UntilReady -and ((Get-Date) -gt $start.AddSeconds(20))) { return @{ ok = $false; code = [string]$refusal.event; event = $refusal } }
    Start-Sleep -Seconds 2
  }
  return @{ ok = $false; code = 'ready_timeout'; event = $null }
}

# administrator? (the token's groups, not IsInRole: works the same in every language mode)
function Test-MmpElevated {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return [bool]($id.Groups | Where-Object { $_.Value -eq 'S-1-5-32-544' }) -and (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# a SecureString as text, for the one process that needs it (never written anywhere)
function ConvertFrom-MmpSecure([Security.SecureString]$S) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($S)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

# a bare account name means the local account of that name when one exists (on a domain-joined PC it would otherwise
# mean the domain's); anything with \ or @ is left as it is
function Resolve-MmpAccount([string]$Name) {
  if ($Name -match '[\\@]') { return $Name }
  $local = $null; try { $local = Get-LocalUser -Name $Name -ErrorAction Stop } catch { $local = $null }
  if ($local) { return "$env:COMPUTERNAME\$Name" }
  return $Name
}

# run mmp.exe with extra variables for that one process only (passwords included), then take them out again.
# Returns the exit code; the executable's standard output is passed through to the console unless -Capture.
function Invoke-MmpExe([string]$ExePath, [string[]]$Arguments, [hashtable]$Env, [switch]$Capture) {
  # a line on standard error must not end the calling script (Windows PowerShell turns redirected native stderr into
  # error records, and the scripts stop on errors): the exit code is the answer
  $ErrorActionPreference = 'Continue'
  $old = @{}
  foreach ($k in $Env.Keys) { $old[$k] = [Environment]::GetEnvironmentVariable($k, 'Process'); [Environment]::SetEnvironmentVariable($k, $Env[$k], 'Process') }
  try {
    # a tool run is given its settings by the caller (the child's environment): the executable must not lay the
    # installation's settings file over them
    if (-not ($Arguments -contains '--settings') -and -not ($Arguments -contains '--no-settings')) { $Arguments = @($Arguments) + '--no-settings' }
    if ($Capture) {
      # mmp.exe writes UTF-8; Windows PowerShell would decode it with the console's code page (a path in Korean, garbled)
      $enc = [Console]::OutputEncoding
      try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); $out = & $ExePath @Arguments 2>&1 | ForEach-Object { "$_" } } finally { [Console]::OutputEncoding = $enc }
      return @{ exit = $LASTEXITCODE; out = @($out) }
    }
    & $ExePath @Arguments | Out-Host
    return @{ exit = $LASTEXITCODE; out = @() }
  } finally { foreach ($k in $Env.Keys) { [Environment]::SetEnvironmentVariable($k, $old[$k], 'Process') } }
}

# the machine's sleep timeout on mains power, in seconds (0 = never), read by setting GUID and value position - the labels
# of powercfg's output are in the language of Windows. $null when it cannot be read.
function Get-MmpSleepOnAc {
  try {
    $q = & powercfg.exe /query SCHEME_CURRENT 238c9fa8-0aad-41ed-83f4-97be242c8f20 29f6c1db-86da-48c5-9fdb-f2b67b1f44da 2>$null
    $vals = @($q | ForEach-Object { if ("$_" -match ':\s*0x([0-9a-fA-F]{8})\s*$') { [Convert]::ToUInt32($Matches[1], 16) } })
    if ($vals.Count -lt 2) { return $null }
    return $vals[$vals.Count - 2]   # the last two are the AC and DC values, in that order
  } catch { return $null }
}

# HTTP health of a local MMP (loopback or plain HTTP): 200 within the time, or the last status
function Wait-MmpHealth([int]$Port, [int]$TimeoutSec = 60, [string]$Address = '127.0.0.1') {
  $deadline = (Get-Date).AddSeconds($TimeoutSec); $last = $null
  while ((Get-Date) -lt $deadline) {
    try { $r = Invoke-WebRequest -Uri "http://${Address}:$Port/api/v1/health" -UseBasicParsing -TimeoutSec 5; if ($r.StatusCode -eq 200) { return 200 }; $last = $r.StatusCode }
    catch { if ($_.Exception.Response) { $last = [int]$_.Exception.Response.StatusCode } }
    Start-Sleep -Seconds 3
  }
  return $last
}

# where this machine can ask an installation for its health over plain HTTP; $null when it cannot (HTTPS: the certificate
# is for the users' name; an address that answers its proxy only; a name instead of an address)
function Get-MmpHealthAddress($Settings) {
  if ($Settings['MMP_TLS_PFX']) { return $null }
  $h = "$($Settings['MMP_HOST'])".Trim('[', ']')
  if (-not $h -or $h -ieq 'localhost') { return '127.0.0.1' }
  $ip = $null
  if (-not [Net.IPAddress]::TryParse($h, [ref]$ip)) { return $null }
  if ($ip.Equals([Net.IPAddress]::Any) -or $ip.Equals([Net.IPAddress]::IPv6Any)) { return '127.0.0.1' }   # (every address: loopback is one of them)
  if (-not [Net.IPAddress]::IsLoopback($ip) -and $Settings['MMP_PROXY'] -and $Settings['MMP_PROXY'] -ne $h) { return $null }
  if ($ip.AddressFamily -eq 'InterNetworkV6') { return "[$h]" }
  return $h
}

# exit codes of install-task.ps1 -> share codes
$script:MmpTaskCodes = @{ 10 = 'not_elevated'; 11 = 'account_missing'; 12 = 'account_is_admin'; 13 = 'bad_password'; 14 = 'batch_logon_denied'; 15 = 'task_start_failed' }

# the log events of a run that ended (migrate, backup): its refusal event if there was one, else exit_<n>
function Get-MmpRunCode([string]$LogDir, [datetime]$Since, [int]$Exit) {
  foreach ($e in (Get-MmpEvents $LogDir $Since)) { if ($script:MmpCodes -contains [string]$e.event -and $e.event -ne 'db_connect_failed') { return [string]$e.event } }
  if (@(Get-MmpEvents $LogDir $Since | Where-Object { $_.event -eq 'db_connect_failed' }).Count) { return 'db_connect_failed' }
  return "exit_$Exit"
}

# the storage settings for a tool run of mmp.exe: what was given, else the machine variables install-task.ps1 wrote
# --- the settings file (C1): C:\ProgramData\MMP\config\mmp.env, NAME=value lines. The executable has the strict
# parser (src/server/envfile.js); this reader follows the same rules for what the scripts need to know.
$script:MmpEnvFile = 'C:\ProgramData\MMP\config\mmp.env'
# -> the settings in the file, in its order; $null when there is no file
function Read-MmpEnvFile([string]$Path = $script:MmpEnvFile) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
  return (ConvertFrom-MmpEnvText ([IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding($false)))))
}
function ConvertFrom-MmpEnvText([string]$Text) {
  if ($Text.Contains([string][char]0)) { throw 'the settings file is not UTF-8 text: save it as UTF-8' }
  $h = [ordered]@{}; $seen = @{}; $lineNo = 0
  $trim = { param($t) "$t".Trim().Trim([char]0xFEFF).Trim() }   # (as the executable trims: blanks and a byte-order mark)
  foreach ($raw in ($Text -split "`r?`n")) {
    $lineNo++
    $line = & $trim $raw
    if (-not $line -or $line.StartsWith('#')) { continue }
    $eq = $line.IndexOf('=')
    # what the executable would refuse is not acted on here either (the line number only: the content is the site's)
    if ($eq -lt 1) { throw "the settings file has a line that is not NAME=value (line $lineNo)" }
    $name = & $trim $line.Substring(0, $eq)
    if ($seen.ContainsKey($name)) { throw "the settings file gives a setting twice (line $lineNo)" }
    $seen[$name] = $true
    $v = & $trim $line.Substring($eq + 1)
    if ($v -match '^(".*"|''.*'')$') { throw "the settings file has a value in quotes (line $lineNo)" }
    if ($v) { $h[$name] = $v }
  }
  return $h
}
# one setting of the installation: from its settings file when it has one (the file is then the whole truth: a name it
# does not have is not set), else from the machine environment (an installation made before the file existed)
function Get-MmpSetting([string]$Name, [string]$Default = $null, [string]$EnvFile = $script:MmpEnvFile) {
  $f = Read-MmpEnvFile $EnvFile
  $v = if ($null -ne $f) { $f[$Name] } else { [Environment]::GetEnvironmentVariable($Name, 'Machine') }
  if ($v) { return $v }
  return $Default
}
# the same for a run that replaces the settings: an installed file the scripts refuse to read must not stop a good one from
# taking its place, so its one line is looked for
function Get-MmpInstalledSetting([string]$Name, [string]$Default = $null) {
  try { return (Get-MmpSetting $Name $Default) } catch {
    foreach ($l in [IO.File]::ReadAllLines($script:MmpEnvFile)) { if ($l -match "^\s*$Name\s*=\s*(.+?)\s*$") { return $Matches[1] } }
    return $Default
  }
}
# --- a settings file prepared beforehand (install.ps1 -Settings): once mmp.exe has checked it, its content is the
# installation's settings as they stand. Nothing of an earlier settings file or of the machine environment is mixed in.
# the parameters of install.ps1 that say the same thing as a line of the file: together they are refused, also when the
# file does not have the line (which of the two is meant is for the operator to say, in one place)
$script:MmpSettingParams = @('DbServer', 'DbPort', 'DbName', 'DbUser', 'Port', 'PfxPath', 'PlainHttpProxy', 'Loopback', 'HostNames', 'SecretsFile', 'DbTrustCert', 'DbCaFile', 'LogDir', 'RunDir')
function Get-MmpSettingConflicts($Bound) { return @($script:MmpSettingParams | Where-Object { $Bound.ContainsKey($_) }) }
# a path as this PowerShell means it, in full (.NET has a current folder of its own: often another one)
function Get-MmpFullPath([string]$Path) { return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path) }
function Test-MmpInside([string]$Path, [string]$Folder) {
  $s = [IO.Path]::DirectorySeparatorChar
  return ([IO.Path]::GetFullPath($Path) + $s).StartsWith([IO.Path]::GetFullPath($Folder).TrimEnd('\', '/') + $s, [StringComparison]::OrdinalIgnoreCase)
}
function Get-MmpSha256([byte[]]$Bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}
# the file's bytes -> its settings, with install.ps1's defaults written out where the file says nothing
function ConvertFrom-MmpSettingsBytes([byte[]]$Bytes) {
  $s = ConvertFrom-MmpEnvText ((New-Object Text.UTF8Encoding($false, $true)).GetString($Bytes))   # (strict, as the executable: UTF-16 is refused)
  $defaults = [ordered]@{ MMP_DB_PORT = '1433'; MMP_DB_NAME = 'mmp'; MMP_DB_USER = 'mmp_app'; MMP_PORT = '8480'; MMP_LOG_DIR = 'C:\ProgramData\MMP\logs'; MMP_RUN_DIR = 'C:\ProgramData\MMP\run' }
  foreach ($k in $defaults.Keys) { if (-not $s[$k]) { $s[$k] = $defaults[$k] } }
  return $s
}
# ask the executable about the file -> @{ ok; codes }. $Bytes is what the caller read and will install: the executable
# says which bytes it judged, and other ones (the file was saved again in between) are not taken as checked.
function Test-MmpSettingsFile([string]$ExePath, [string]$Path, [byte[]]$Bytes) {
  $r = Invoke-MmpExe $ExePath @('--check-settings', $Path) @{} -Capture
  $kv = ConvertFrom-MmpKv $r.out
  $codes = @()
  foreach ($l in $r.out) { if ($l -match '^problem: ([a-z_]+)') { Write-Host "  $l"; $codes += $Matches[1] } }
  if ($r.exit -eq 0 -and $kv.settings -eq 'ok') {
    if ($kv.sha256 -ne (Get-MmpSha256 $Bytes)) { return @{ ok = $false; codes = @('settings_changed') } }
    return @{ ok = $true; codes = @() }
  }
  if ($kv.settings -ne 'refused') { return @{ ok = $false; codes = @('settings_check_failed') } }   # (no answer: blocked, or a build that does not know the question)
  $say = @(if ($kv.code -eq 'settings_invalid') { $codes | Select-Object -Unique } else { $kv.code }) | Where-Object { $_ }
  if (-not $say) { $say = 'settings_check_failed' }
  return @{ ok = $false; codes = @($say) }
}

# write the settings file: only the names given, in the order given, none with a line break in it; into a folder that
# only Administrators and SYSTEM may change and the task account may read; through a temporary file
# the values a settings file may be written with: none with a line break or wrapped in quotes (the executable would
# refuse the file at the next start). Called BEFORE anything on the machine is changed.
function Test-MmpEnvValues($Values) {
  foreach ($k in $Values.Keys) {
    $v = [string]$Values[$k]
    if ($v -match "[`r`n`0]") { throw "the value given for $k has a line break in it" }
    if ($v.Trim() -match '^(".*"|''.*'')$') { throw "the value given for $k is wrapped in quotes: give it without" }
  }
}
function Write-MmpEnvFile([string]$Path, $Values, [Security.Principal.SecurityIdentifier]$AccountSid) {
  $dir = [IO.Path]::GetDirectoryName($Path)
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'))
  $inherit = 'ContainerInherit, ObjectInherit'
  foreach ($who in 'S-1-5-18', 'S-1-5-32-544') { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $who), 'FullControl', $inherit, 'None', 'Allow'))) }
  if ($AccountSid) { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($AccountSid, 'ReadAndExecute', $inherit, 'None', 'Allow'))) }
  [IO.Directory]::SetAccessControl($dir, $acl)
  $lines = @('# MMP settings (docs\operations.md, "Settings and secrets"). NAME=value, one per line; no quotes; # starts a comment line.', '# Secrets do not go here: ops\set-secret.ps1. After a change: ops\stop.ps1, then Start-ScheduledTask.')
  foreach ($k in $Values.Keys) {
    $v = [string]$Values[$k]
    if (-not $v) { continue }
    $lines += "$k=$($v.Trim())"
  }
  # a file of its own name first, then put in place in one step: a reader never sees half a file
  $tmp = "$Path.$PID.tmp"
  [IO.File]::WriteAllText($tmp, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($false)))
  if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) } else { [IO.File]::Move($tmp, $Path) }   # (a plain $null reaches .NET as an empty string: not a path)
}

# the storage settings for a tool run of mmp.exe: what was given, else the installation's settings (its file, or the
# machine variables of an installation made before the file existed)
function Get-MmpDbEnv([string]$DbServer, [int]$DbPort, [string]$DbName, [switch]$TrustServerCert, [string]$DbCaFile, $SettingsMap) {
  # a prepared settings file: exactly what it says (a name it does not have is taken out of the run's environment)
  if ($SettingsMap) {
    $e = @{ MMP_SECRETS_FILE = $null }
    foreach ($k in 'MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_NAME', 'MMP_DB_TRUST_CERT', 'MMP_DB_CA_FILE', 'MMP_MIGRATE_LOCK_MS') { $e[$k] = $SettingsMap[$k] }
    if (-not $e.MMP_DB_SERVER) { throw 'the settings have no MMP_DB_SERVER' }
    return $e
  }
  if ($TrustServerCert -and $DbCaFile) { throw 'not checking the certificate and checking it against a CA file cannot go together' }
  $m = { param($k) Get-MmpSetting $k }
  $e = @{
    MMP_DB_SERVER = $(if ($DbServer) { $DbServer } else { & $m 'MMP_DB_SERVER' })
    MMP_DB_PORT = $(if ($DbPort) { "$DbPort" } elseif (& $m 'MMP_DB_PORT') { & $m 'MMP_DB_PORT' } else { '1433' })
    MMP_DB_NAME = $(if ($DbName) { $DbName } elseif (& $m 'MMP_DB_NAME') { & $m 'MMP_DB_NAME' } else { 'mmp' })
    MMP_DB_TRUST_CERT = $(if ($TrustServerCert) { '1' } elseif ($DbCaFile) { $null } else { & $m 'MMP_DB_TRUST_CERT' })
    # (asking not to check the certificate and naming a CA to check it against is a refusal: the explicit choice wins)
    MMP_DB_CA_FILE = $(if ($TrustServerCert) { $null } elseif ($DbCaFile) { $DbCaFile } else { & $m 'MMP_DB_CA_FILE' })
    # (not the log folder: each caller adds its own, with '+', and a key given twice stops that)
    MMP_MIGRATE_LOCK_MS = (& $m 'MMP_MIGRATE_LOCK_MS')
    # a tool run does not open the secrets file (it is the task account's)
    MMP_SECRETS_FILE = $null
  }
  if (-not $e.MMP_DB_SERVER) { throw '-DbServer is required (the installation has no MMP_DB_SERVER setting)' }
  return $e
}
# "key: value" lines of mmp.exe --backup / --restore-check -> hashtable
function ConvertFrom-MmpKv([string[]]$Lines) {
  $h = @{}
  foreach ($l in $Lines) { if ($l -match '^([a-z_0-9]+): (.*)$') { $h[$Matches[1]] = $Matches[2] } }
  return $h
}
# a copy-only backup with the schema owner's login -> @{ exit; kv }
function Invoke-MmpBackup([string]$ExePath, [hashtable]$DbEnv, [string]$MigrateUser, [Security.SecureString]$MigratePassword, [string]$Folder, [string]$LogDir) {
  if (-not $MigratePassword) { $MigratePassword = Read-Host "password for $MigrateUser (schema owner)" -AsSecureString }
  $env2 = @{} + $DbEnv
  $env2.MMP_MIGRATE_USER = $MigrateUser; $env2.MMP_MIGRATE_PASSWORD = (ConvertFrom-MmpSecure $MigratePassword)
  if ($LogDir) { $env2.MMP_LOG_DIR = $LogDir }
  $a = @('--backup'); if ($Folder) { $a += $Folder }
  $r = Invoke-MmpExe $ExePath $a $env2 -Capture
  $env2.MMP_MIGRATE_PASSWORD = $null
  $r.out | Where-Object { $_ -notmatch '^\{' } | ForEach-Object { Write-Host $_ }
  return @{ exit = $r.exit; kv = (ConvertFrom-MmpKv $r.out) }
}

# what Task Scheduler says of the task's last start, as a share code: batch_logon_denied, bad_password, task_not_run
# (it never started the program: usually the account may not log on as a batch job), exit_<n> (the program's own exit
# code), task_start_failed (another Task Scheduler error); $null while it runs or after a clean exit
function Get-MmpTaskCode([string]$TaskName) {
  try { $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop; $state = (Get-ScheduledTask -TaskName $TaskName).State } catch { return 'task_start_failed' }
  if ($state -eq 'Running') { return $null }
  $r = [uint32]$info.LastTaskResult
  if ($r -eq [uint32]2147943785) { return 'batch_logon_denied' }
  if ($r -eq [uint32]2147943726) { return 'bad_password' }
  if ($r -eq [uint32]267011) { return 'task_not_run' }
  if ($r -eq [uint32]267009 -or $r -eq 0) { return $null }
  if ($r -ge [uint32]2147483648) { return 'task_start_failed' }
  return "exit_$r"
}

# "Log on as a batch job" for one account (local security policy; a domain policy can still take it away again).
# Only the one right is written: its current holders plus this account. Returns $true when the policy was applied.
# the accounts that hold a user right in the local security policy, as written there ("*S-1-5-..." or a name);
# $null when the policy could not be read (never an empty list by mistake: the caller must not write from that)
function Get-MmpRightHolders([string]$Right, [string]$Tmp) {
  & secedit.exe /export /cfg "$Tmp.cur" /areas USER_RIGHTS | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath "$Tmp.cur")) { return $null }
  $lines = @(Get-Content -LiteralPath "$Tmp.cur")
  if (-not ($lines -match '^\[Privilege Rights\]')) { return $null }
  $cur = ''
  foreach ($l in $lines) { if ($l -match ('^' + $Right + '\s*=\s*(.*)$')) { $cur = $Matches[1].Trim() } }
  return ,@($cur -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
function Set-MmpRightHolders([string]$Right, [string[]]$Holders, [string]$Tmp) {
  $inf = @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1', '[Privilege Rights]', ("$Right = " + ($Holders -join ',')))
  Set-Content -LiteralPath "$Tmp.inf" -Value $inf -Encoding Unicode
  & secedit.exe /configure /db "$Tmp.sdb" /cfg "$Tmp.inf" /areas USER_RIGHTS | Out-Null
  return ($LASTEXITCODE -eq 0)
}
# "Log on as a batch job" for one account (local security policy; a domain policy can still take it away again).
# Only the one right is written: its current holders plus (Grant) or minus (Revoke) this account's SID.
# Returns $true when the policy is as wanted afterwards.
# a holder as the policy file writes it - "*S-1-5-..." or an account name - as a SID string ($null: not resolvable)
function ConvertTo-MmpHolderSid([string]$Holder) {
  if ($Holder -match '^\*(S-[0-9-]+)$') { return $Matches[1] }
  try { return (New-Object Security.Principal.NTAccount $Holder).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}
function Grant-MmpBatchLogon([string]$Sid) {
  $tmp = Join-Path $env:TEMP ('secpol-' + [Guid]::NewGuid().ToString('N'))
  try {
    $holders = Get-MmpRightHolders 'SeBatchLogonRight' $tmp
    if ($null -eq $holders) { return $false }
    if (@($holders | Where-Object { (ConvertTo-MmpHolderSid $_) -eq $Sid }).Count) { return $true }
    return (Set-MmpRightHolders 'SeBatchLogonRight' (@($holders) + "*$Sid") $tmp)
  } catch { return $false }
  finally { foreach ($e in 'cur', 'inf', 'sdb', 'jfm') { Remove-Item -LiteralPath "$tmp.$e" -ErrorAction SilentlyContinue } }
}
function Revoke-MmpBatchLogon([string]$Sid) {
  $tmp = Join-Path $env:TEMP ('secpol-' + [Guid]::NewGuid().ToString('N'))
  try {
    $holders = Get-MmpRightHolders 'SeBatchLogonRight' $tmp
    if ($null -eq $holders) { return $false }
    # (the policy file may name the account instead of its SID: both are the same holder; the others stay as written)
    $rest = @($holders | Where-Object { (ConvertTo-MmpHolderSid $_) -ne $Sid })
    if ($rest.Count -eq @($holders).Count) { return $true }
    return (Set-MmpRightHolders 'SeBatchLogonRight' $rest $tmp)
  } catch { return $false }
  finally { foreach ($e in 'cur', 'inf', 'sdb', 'jfm') { Remove-Item -LiteralPath "$tmp.$e" -ErrorAction SilentlyContinue } }
}

# Signs of an installation of this product under its earlier name (the letters are put together here so that the name
# itself is not written in this file): a scheduled task that runs that executable (directly or through a wrapper's
# arguments), a running process of that name, or the machine variables its installer wrote. Other software may use
# the same three letters: only these exact signs count, and what was found is named so the operator can judge.
# Returns @{ found = <list of words for the console>; tasks = <task names>; failed = <bool: Task Scheduler could not be read> }
function Find-MmpLegacy {
  $old = 'e' + 'ms'; $OLD = $old.ToUpper()
  $found = @(); $tasks = @(); $failed = $false
  try {
    foreach ($t in Get-ScheduledTask -ErrorAction Stop) {
      foreach ($a in $t.Actions) {
        if ("$($a.Execute) $($a.Arguments)" -match "(^|[\\/\s`"'])$old\.exe") { $tasks += "$($t.TaskPath)$($t.TaskName)"; $found += "scheduled task '$($t.TaskPath)$($t.TaskName)' runs $old.exe" }
      }
    }
  } catch { $failed = $true }
  if (Get-Process -Name $old -ErrorAction SilentlyContinue) { $found += "a process $old.exe is running" }
  $known = @('DB_SERVER', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'LOG_DIR', 'RUN_DIR', 'PORT', 'HOST', 'SECRETS_FILE', 'TLS_PFX') | ForEach-Object { "${OLD}_$_" }
  $vars = @([Environment]::GetEnvironmentVariables('Machine').Keys | Where-Object { $known -contains $_ })
  if ($vars.Count) { $found += "machine variables: $($vars -join ', ')" }
  return @{ found = $found; tasks = $tasks; failed = $failed }
}

# Is the scheduled task of that name ours - does it run the mmp.exe of this installation folder? $null when there is no
# such task. A task of the same name that runs something else is somebody else's: never stopped, disabled or replaced.
function Test-MmpTaskIsOurs([string]$TaskName, [string]$ExePath) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { return $null }
  foreach ($a in $t.Actions) { if ("$($a.Execute)".Trim('"') -ieq $ExePath) { return $true } }
  return $false
}
