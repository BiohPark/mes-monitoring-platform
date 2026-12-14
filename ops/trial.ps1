<#
.SYNOPSIS
  The trial kit: MMP on one PC with synthetic data only - look first (-Plan), install (-Install), make an alert
  (-Provoke), check (-Check), and take everything away again (-Remove).

.DESCRIPTION
  For a trial on a single Windows PC (docs\trial-checklist.md). Run in an elevated Windows PowerShell from the
  extracted release folder. MMP then watches only what this kit makes: a small database of its own with three numbers
  in it, and MMP's own health address. Nothing of the PC or its network is measured.

  Needs a SQL Server on this PC where YOU are sysadmin through Windows sign-in (an Express you installed is), with SQL
  logins allowed (mixed mode) and TCP on a fixed port for 127.0.0.1. The kit checks this first and changes none of it:
  it does not touch SQL Server's settings, services, the firewall, power settings, execution policy or any security
  product.

  What -Install creates (and -Plan lists, and -Remove removes - only these, and only when they are still the ones it
  made): the local account mmp-trial (ordinary, with the right to log on as a batch job); the scheduled task MMP;
  C:\Program Files\MMP and C:\ProgramData\MMP; the MMP_* machine variables; the databases mmp_trial (MMP's storage)
  and mmp_trial_probe (the synthetic numbers); the SQL logins mmp_trial_schema, mmp_trial_app, mmp_trial_reader;
  and its own journal in C:\ProgramData\MMP-trial. Task Scheduler keeps the account's password, as for any task that
  runs without a signed-in user. Passwords are made at random and never shown; the one you type is the web sign-in
  "admin". What Windows and SQL Server record by themselves (event logs, backup history) is not removed.

  Every verb ends with a share block: step names and codes only.
  Exit 0 done - 1 a step failed or something was left - 2 wrong use.

.EXAMPLE
  .\ops\trial.ps1                      # the same as -Plan: what would be made, what is in the way
  .\ops\trial.ps1 -Install
  .\ops\trial.ps1 -Provoke red         # then: amber, clear
  .\ops\trial.ps1 -Check               # add -Kill to try the restart after a kill
  .\ops\trial.ps1 -Remove              # add -KeepLogs to keep C:\ProgramData\MMP\logs
#>
[CmdletBinding()]
param(
  [switch]$Plan,
  [switch]$Install,
  [ValidateSet('red', 'amber', 'clear')] [string]$Provoke,
  [switch]$Check,
  [switch]$Kill,
  [switch]$Remove,
  [switch]$KeepLogs,
  [string]$Folder = (Split-Path -Parent $PSScriptRoot),
  [string]$SqlInstance = '.',     # how THIS script reaches SQL Server with your Windows sign-in: ".", ".\SQLEXPRESS", ...
  [int]$SqlPort = 1433,           # the fixed TCP port of that instance on 127.0.0.1 (what MMP will use)
  [int]$Port = 8480,
  [Security.SecureString]$AdminPassword,   # the web sign-in "admin"; asked for when omitted
  [string]$StopAfter,             # test hook: stop -Install after a step (account | sql)
  [string]$JournalDir = 'C:\ProgramData\MMP-trial'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$verb = if ($Install) { 'install' } elseif ($Remove) { 'remove' } elseif ($Check) { 'check' } elseif ($Provoke) { 'provoke' } else { 'plan' }
if (@($Install, $Remove, $Check, [bool]$Provoke | Where-Object { $_ }).Count -gt 1) { Write-Host 'one verb at a time: -Plan, -Install, -Provoke, -Check or -Remove'; exit 2 }
$share = New-MmpShare "trial-$verb"
Set-MmpShareVersion $share (Get-MmpBuild $Folder)
$script:exit = 1

# --- the fixed names of everything the kit makes
$N = @{
  Task = 'MMP'; Account = 'mmp-trial'
  InstallDir = (Join-Path $env:ProgramFiles 'MMP'); DataDir = 'C:\ProgramData\MMP'
  Db = 'mmp_trial'; ProbeDb = 'mmp_trial_probe'
  Schema = 'mmp_trial_schema'; App = 'mmp_trial_app'; Reader = 'mmp_trial_reader'
}
$N.Secrets = Join-Path $N.DataDir 'secrets\secrets.bin'
$N.LogDir = Join-Path $N.DataDir 'logs'; $N.RunDir = Join-Path $N.DataDir 'run'
$VarNames = @('MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_NAME', 'MMP_DB_USER', 'MMP_PORT', 'MMP_HOST', 'MMP_LOG_DIR', 'MMP_RUN_DIR', 'MMP_SECRETS_FILE', 'MMP_DB_TRUST_CERT',
  'MMP_TLS_PFX', 'MMP_PLAIN_HTTP', 'MMP_PROXY', 'MMP_HOSTS', 'MMP_DB_PASSWORD', 'MMP_TLS_PFX_PASSWORD')
$journalFile = Join-Path $JournalDir 'journal.json'
$Levels = @{ red = @(95, 20, 30); amber = @(60, 20, 30); clear = @(20, 20, 30) }   # line_a, line_b, queue

# --- SQL Server, with your Windows sign-in (.NET's own client: nothing to install)
function Open-Sql([string]$DataSource, [string]$Database = 'master') {
  $c = New-Object System.Data.SqlClient.SqlConnection("Data Source=$DataSource;Initial Catalog=$Database;Integrated Security=SSPI;Connect Timeout=8;Application Name=mmp-trial-kit")
  $c.Open(); return $c
}
function Invoke-Sql($Conn, [string]$Text, [hashtable]$P = @{}) {
  $cmd = $Conn.CreateCommand(); $cmd.CommandText = $Text; $cmd.CommandTimeout = 60
  foreach ($k in $P.Keys) { [void]$cmd.Parameters.AddWithValue("@$k", $P[$k]) }
  $rows = @(); $r = $cmd.ExecuteReader()
  try { while ($r.Read()) { $row = @{}; for ($i = 0; $i -lt $r.FieldCount; $i++) { $row[$r.GetName($i)] = if ($r.IsDBNull($i)) { $null } else { $r.GetValue($i) } }; $rows += $row } } finally { $r.Close() }
  return ,$rows
}
function Get-SqlScalar($Conn, [string]$Text, [hashtable]$P = @{}) { $r = Invoke-Sql $Conn $Text $P; if ($r.Count) { return @($r[0].Values)[0] } return $null }
# what must be true of the instance before anything is made; -> @{ ok; code; conn (shared memory, open) }
function Test-SqlPrereq {
  $conn = $null
  try { $conn = Open-Sql $SqlInstance } catch { return @{ ok = $false; code = 'sql_unreachable'; hint = "no SQL Server answered at '$SqlInstance' for your Windows sign-in (-SqlInstance names it: '.', '.\SQLEXPRESS', ...)" } }
  $f = (Invoke-Sql $conn "SELECT IS_SRVROLEMEMBER('sysadmin') AS sa, CAST(SERVERPROPERTY('IsIntegratedSecurityOnly') AS int) AS winonly, CAST(SERVERPROPERTY('ProcessID') AS int) AS pid")[0]
  if ($f.sa -ne 1) { $conn.Close(); return @{ ok = $false; code = 'sql_not_sysadmin'; hint = 'your Windows account is not sysadmin on this SQL Server' } }
  if ($f.winonly -eq 1) { $conn.Close(); return @{ ok = $false; code = 'sql_windows_auth_only'; hint = 'this SQL Server allows Windows sign-in only: MMP needs SQL logins (mixed mode). See docs\trial-checklist.md, "The SQL Server for the trial"' } }
  $tcp = $null
  try { $tcp = Open-Sql "tcp:127.0.0.1,$SqlPort" } catch { $tcp = $null }
  $same = $false
  if ($tcp) { try { $same = ((Get-SqlScalar $tcp "SELECT CAST(SERVERPROPERTY('ProcessID') AS int)") -eq $f.pid) } finally { $tcp.Close() } }
  if (-not $same) { $conn.Close(); return @{ ok = $false; code = 'sql_tcp_off'; hint = "this SQL Server does not answer on TCP 127.0.0.1:$SqlPort (TCP/IP is off, or the port is another: -SqlPort). See the checklist" } }
  $dyn = Invoke-Sql $conn "SELECT value_name, CAST(value_data AS nvarchar(100)) AS v FROM sys.dm_server_registry WHERE registry_key LIKE N'%SuperSocketNetLib\Tcp\IPAll' AND value_name IN (N'TcpPort', N'TcpDynamicPorts')"
  $fixed = @($dyn | Where-Object { $_.value_name -eq 'TcpPort' -and "$($_.v)".Trim() }).Count -gt 0
  if (-not $fixed) { $conn.Close(); return @{ ok = $false; code = 'sql_dynamic_port'; hint = 'this SQL Server takes a new TCP port at every start (dynamic port): give it a fixed one. See the checklist' } }
  return @{ ok = $true; conn = $conn }
}

# --- the journal: what the kit set out to make and what it made (kept apart from everything -Remove deletes)
function Read-Journal { if (Test-Path -LiteralPath $journalFile) { return (Get-Content -LiteralPath $journalFile -Raw | ConvertFrom-Json) } return $null }
function Save-Journal($J) { $tmp = "$journalFile.new"; $J | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmp -Encoding UTF8; Move-Item -LiteralPath $tmp -Destination $journalFile -Force }
function New-Journal {
  New-Item -ItemType Directory -Force -Path $JournalDir | Out-Null
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'))
  foreach ($who in 'S-1-5-18', 'S-1-5-32-544') { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $who), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))) }
  Set-Acl -Path $JournalDir -AclObject $acl
  $j = [pscustomobject]@{ id = [Guid]::NewGuid().ToString('N'); started_utc = (Get-Date).ToUniversalTime().ToString('o'); sql_instance = $SqlInstance; sql_port = $SqlPort; port = $Port; probe = 'clear'; entries = @() }
  Save-Journal $j; return $j
}
# an entry is written "pending" before the object is made and "created" (with what identifies it) after
function Start-Entry($J, [string]$Kind, [string]$Name) { $e = [pscustomobject]@{ kind = $Kind; name = $Name; state = 'pending'; at_utc = (Get-Date).ToUniversalTime().ToString('o'); id = $null }; $J.entries = @($J.entries) + $e; Save-Journal $J; return $e }
function Complete-Entry($J, $E, $Id) { $E.state = 'created'; $E.id = $Id; Save-Journal $J }
function Get-Entry($J, [string]$Kind, [string]$Name) { return @($J.entries | Where-Object { $_.kind -eq $Kind -and $_.name -eq $Name }) | Select-Object -Last 1 }

function New-RandomPassword {
  # 28 characters from four classes (the first four are one of each, so any password policy's classes are met)
  $sets = 'ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '-_+.'
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $b = New-Object byte[] 28; $rng.GetBytes($b)
  $all = -join $sets
  $sec = New-Object Security.SecureString
  for ($i = 0; $i -lt 28; $i++) { $from = if ($i -lt 4) { $sets[$i] } else { $all }; $sec.AppendChar($from[$b[$i] % $from.Length]) }
  $sec.MakeReadOnly(); return $sec
}

# what stands in the way, or is there already: name -> $true/$false
function Get-Presence($Conn) {
  $p = [ordered]@{}
  $p["scheduled task $($N.Task)"] = [bool](Get-ScheduledTask -TaskName $N.Task -ErrorAction SilentlyContinue)
  $acct = $null; try { $acct = Get-LocalUser -Name $N.Account -ErrorAction Stop } catch { $acct = $null }
  $p["local account $($N.Account) (and its profile, once the task has run)"] = [bool]$acct
  $p["folder $($N.InstallDir)"] = Test-Path -LiteralPath $N.InstallDir
  $p["folder $($N.DataDir)"] = Test-Path -LiteralPath $N.DataDir
  $vars = @($VarNames | Where-Object { [Environment]::GetEnvironmentVariable($_, 'Machine') })
  $p["machine variables MMP_* ($($VarNames.Count) names)"] = $vars.Count -gt 0
  if ($Conn) {
    foreach ($d in $N.Db, $N.ProbeDb) { $p["database $d"] = $null -ne (Get-SqlScalar $Conn 'SELECT DB_ID(@n)' @{ n = $d }) }
    foreach ($l in $N.Schema, $N.App, $N.Reader) { $p["SQL login $l"] = $null -ne (Get-SqlScalar $Conn 'SELECT SUSER_ID(@n)' @{ n = $l }) }
  }
  $p["the kit's journal $JournalDir"] = Test-Path -LiteralPath $journalFile
  return $p
}

function Invoke-Plan {
  $pre = Test-SqlPrereq
  if (-not $pre.ok) { Write-Host $pre.hint; Add-MmpStep $share 'prereq' 'fail' $pre.code } else { Add-MmpStep $share 'prereq' 'ok' }
  $p = Get-Presence $pre.conn
  if ($pre.conn) { $pre.conn.Close() }
  Write-Host ''
  Write-Host '-Install would create (and -Remove would remove):'
  foreach ($k in $p.Keys) { Write-Host ("  {0}  {1}" -f $(if ($p[$k]) { 'EXISTS' } else { '      ' }), $k) }
  Write-Host '  also: the right "Log on as a batch job" for that account (local security policy); Task Scheduler keeps the account''s password'
  Write-Host 'It changes nothing else: not SQL Server''s settings, services, the firewall, power settings or any security product.'
  $n = @($p.Values | Where-Object { $_ }).Count
  if ($n) { Add-MmpStep $share 'collision' 'warn' 'exists_already' } else { Add-MmpStep $share 'collision' 'ok' 'nothing_left' }
  $script:exit = if ($pre.ok) { 0 } else { 1 }
}

function Invoke-Install {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'prereq' 'fail' 'not_elevated'; return }
  if ([IntPtr]::Size -ne 8) { Write-Host 'run the 64-bit Windows PowerShell'; Add-MmpStep $share 'prereq' 'fail' 'not_elevated'; return }
  & (Join-Path $PSScriptRoot 'verify-release.ps1') -Folder $Folder -NoShare
  if ($LASTEXITCODE -ne 0) { Add-MmpStep $share 'verify' 'fail' $(if ($LASTEXITCODE -eq 2) { 'sha_mismatch' } elseif ($LASTEXITCODE -eq 4) { 'motw_blocked' } else { 'file_missing' }); return }
  Add-MmpStep $share 'verify' 'ok'
  $pre = Test-SqlPrereq
  if (-not $pre.ok) { Write-Host $pre.hint; Add-MmpStep $share 'prereq' 'fail' $pre.code; return }
  Add-MmpStep $share 'prereq' 'ok'
  $sql = $pre.conn
  try {
    $legacy = Find-MmpLegacy
    if ($legacy.failed -or $legacy.found.Count) { Write-Host 'an installation under the earlier name is on this PC (or Task Scheduler could not be read): see ops\install.ps1'; Add-MmpStep $share 'legacy' 'fail' 'legacy_install_found'; return }
    $p = Get-Presence $sql
    $taken = @($p.Keys | Where-Object { $p[$_] })
    if ($taken.Count) { Write-Host 'in the way (nothing was changed):'; $taken | ForEach-Object { Write-Host "  $_" }; Write-Host 'a trial that is already here is removed with -Remove; anything else is not the kit''s to touch'; Add-MmpStep $share 'collision' 'fail' $(if ($p["the kit's journal $JournalDir"]) { 'journal_exists' } else { 'exists_already' }); return }
    Add-MmpStep $share 'collision' 'ok'
    if (-not $AdminPassword) { $AdminPassword = Read-Host 'choose the password of the web sign-in "admin" (12 characters or more; you will type it in the browser)' -AsSecureString }
    if ($AdminPassword.Length -lt 12) { Add-MmpStep $share 'migrate' 'fail' 'admin_password_short'; return }

    $J = New-Journal
    Add-MmpStep $share 'journal' 'ok'

    # 1. the account MMP runs as
    $acctPw = New-RandomPassword
    $e = Start-Entry $J 'account' $N.Account
    try {
      New-LocalUser -Name $N.Account -Password $acctPw -PasswordNeverExpires -UserMayNotChangePassword -Description "MMP trial kit $($J.id)" -ErrorAction Stop | Out-Null
      $sid = (Get-LocalUser -Name $N.Account).SID.Value
      Complete-Entry $J $e $sid
      Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $N.Account -ErrorAction Stop
    } catch { Write-Host "the local account could not be made: $($_.Exception.Message)"; Add-MmpStep $share 'account' 'fail' 'account_failed'; return }
    Add-MmpStep $share 'account' 'ok'
    if ($StopAfter -eq 'account') { Add-MmpStep $share 'sql' 'skip' 'stopped_by_hook'; return }

    # 2. the two databases, the three logins, the probe
    $pw = @{ Schema = (New-RandomPassword); App = (New-RandomPassword); Reader = (New-RandomPassword) }
    foreach ($d in $N.Db, $N.ProbeDb) {
      $e = Start-Entry $J 'database' $d
      # (created and marked in one batch: a database of the kit's name without the mark is one that was cut off here)
      [void](Invoke-Sql $sql "CREATE DATABASE [$d]; EXEC [$d].sys.sp_addextendedproperty @name = N'mmp_trial_kit', @value = @id" @{ id = $J.id })
      Complete-Entry $J $e $J.id
    }
    foreach ($k in 'Schema', 'App', 'Reader') {
      $e = Start-Entry $J 'login' $N[$k]
      # CREATE LOGIN takes no parameter for the password: the statement is put together on the server (QUOTENAME)
      [void](Invoke-Sql $sql "DECLARE @s nvarchar(max) = N'CREATE LOGIN [$($N[$k])] WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF, DEFAULT_DATABASE = [master]'; EXEC (@s)" @{ p = (ConvertFrom-MmpSecure $pw[$k]) })
      $lsid = Get-SqlScalar $sql "SELECT CONVERT(varchar(200), SUSER_SID(@n), 1)" @{ n = $N[$k] }
      Complete-Entry $J $e $lsid
    }
    [void](Invoke-Sql $sql "USE [$($N.Db)]; CREATE USER [$($N.Schema)] FOR LOGIN [$($N.Schema)]; ALTER ROLE db_owner ADD MEMBER [$($N.Schema)]; CREATE USER [$($N.App)] FOR LOGIN [$($N.App)]; USE master")
    [void](Invoke-Sql $sql "USE [$($N.ProbeDb)]; CREATE TABLE dbo.probe (name nvarchar(32) NOT NULL PRIMARY KEY, v float NOT NULL); INSERT dbo.probe (name, v) VALUES (N'line_a', 20), (N'line_b', 20), (N'queue', 30); CREATE USER [$($N.Reader)] FOR LOGIN [$($N.Reader)]; GRANT SELECT ON dbo.probe TO [$($N.Reader)]; USE master")
    Add-MmpStep $share 'sql' 'ok'
    if ($StopAfter -eq 'sql') { Add-MmpStep $share 'migrate' 'skip' 'stopped_by_hook'; return }

    # 3. the collector's credentials into the secrets file, before MMP ever starts (names only reach MMP's configuration)
    $e = Start-Entry $J 'folder' $N.DataDir; Complete-Entry $J $e $N.DataDir
    $e = Start-Entry $J 'folder' $N.InstallDir; Complete-Entry $J $e $N.InstallDir
    $e = Start-Entry $J 'variables' 'MMP_*'; Complete-Entry $J $e ($VarNames -join ',')
    $setSecret = Join-Path $PSScriptRoot 'set-secret.ps1'
    $N.Reader | & $setSecret -Name MMP_SRC_TRIAL_READER_USER -File $N.Secrets -Account $N.Account | Out-Host
    ConvertFrom-MmpSecure $pw.Reader | & $setSecret -Name MMP_SRC_TRIAL_READER_PASSWORD -File $N.Secrets -Account $N.Account | Out-Host
    Add-MmpStep $share 'secrets' 'ok'

    # 4. the schema (with the release folder's executable), then the runtime user into its role
    $env:MMP_LOG_DIR = $N.LogDir
    try {
      & (Join-Path $PSScriptRoot 'migrate.ps1') -ExePath (Join-Path $Folder 'mmp.exe') -MigrateUser $N.Schema -DbServer '127.0.0.1' -DbPort $SqlPort -DbName $N.Db -FirstInstall -TrustServerCert -MigratePassword $pw.Schema -AdminPassword $AdminPassword | Out-Host
      $mx = $LASTEXITCODE
    } finally { Remove-Item Env:MMP_LOG_DIR -ErrorAction SilentlyContinue }
    if ($mx -ne 0) { Add-MmpStep $share 'migrate' 'fail' "exit_$mx"; return }
    [void](Invoke-Sql $sql "USE [$($N.Db)]; ALTER ROLE mmp_runtime ADD MEMBER [$($N.App)]; USE master")
    Add-MmpStep $share 'migrate' 'ok'

    # 5. install (copy, secrets, task, ready, health) - its own steps are in its own share block above ours
    $e = Start-Entry $J 'task' $N.Task
    $ip = @{ Folder = $Folder; InstallDir = $N.InstallDir; DbServer = '127.0.0.1'; DbPort = $SqlPort; DbName = $N.Db; MigrateUser = $N.Schema; DbUser = $N.App; RunAs = $N.Account; Port = $Port
      Loopback = $true; DbTrustCert = $true; GrantBatchLogon = $true; SecretsFile = $N.Secrets; LogDir = $N.LogDir; RunDir = $N.RunDir; SkipVerify = $true
      MigratePassword = $pw.Schema; AdminPassword = $AdminPassword; DbPassword = $pw.App
      Credential = (New-Object Management.Automation.PSCredential("$env:COMPUTERNAME\$($N.Account)", $acctPw)) }
    & (Join-Path $PSScriptRoot 'install.ps1') @ip | Out-Host
    $ix = $LASTEXITCODE
    if (Get-ScheduledTask -TaskName $N.Task -ErrorAction SilentlyContinue) { Complete-Entry $J $e (Join-Path $N.InstallDir 'mmp.exe') }
    if ($ix -ne 0) { Add-MmpStep $share 'task' 'fail' "exit_$ix"; return }
    Add-MmpStep $share 'task' 'ok'
    if ((Wait-MmpHealth $Port 90) -ne 200) { Add-MmpStep $share 'health' 'fail' 'ready_timeout'; return }
    Add-MmpStep $share 'health' 'ok'
    # the schema owner is not needed again: its login is switched off (and dropped by -Remove)
    [void](Invoke-Sql $sql "ALTER LOGIN [$($N.Schema)] DISABLE")

    # 6. the synthetic site, through the configuration import (preview, then exactly that plan)
    $valuesFile = Join-Path $JournalDir 'trial.values.json'
    try {
      (@{ SQL_HOST = '127.0.0.1'; SQL_PORT = $SqlPort; HEALTH_URL = "http://127.0.0.1:$Port/api/v1/health" } | ConvertTo-Json) | Set-Content -LiteralPath $valuesFile -Encoding UTF8
      $exe = Join-Path $N.InstallDir 'mmp.exe'; $bundle = Join-Path $Folder 'examples\trial.mmp.json'
      $cliEnv = @{ MMP_ADMIN_PASSWORD = (ConvertFrom-MmpSecure $AdminPassword) }
      $pv = Invoke-MmpExe $exe @('--config-preview', $bundle, '--values', $valuesFile, '--url', "http://127.0.0.1:$Port") $cliEnv -Capture
      $print = ($pv.out | Where-Object { $_ -match '^fingerprint: ([0-9a-f]{64})$' } | Select-Object -First 1) -replace '^fingerprint: ', ''
      if ($pv.exit -ne 0 -or -not $print) { $pv.out | Write-Host; Add-MmpStep $share 'import' 'fail' 'import_refused'; return }
      $ap = Invoke-MmpExe $exe @('--config-apply', $bundle, '--values', $valuesFile, '--url', "http://127.0.0.1:$Port", '--plan', $print) $cliEnv -Capture
      $cliEnv.MMP_ADMIN_PASSWORD = $null
      if ($ap.exit -ne 0) { $ap.out | Write-Host; Add-MmpStep $share 'import' 'fail' 'import_refused'; return }
    } finally { Remove-Item -LiteralPath $valuesFile -ErrorAction SilentlyContinue }
    Add-MmpStep $share 'import' 'ok'
    Write-Host ''
    Write-Host "installed. Open http://localhost:$Port/ on this PC and sign in as admin. Next: docs\trial-checklist.md"
    $script:exit = 0
  } finally { $sql.Close() }
}

function Invoke-Provoke {
  $J = Read-Journal
  if (-not $J) { Write-Host 'no trial is installed here (no journal)'; Add-MmpStep $share 'provoke' 'fail' 'no_journal'; return }
  $sql = Open-Sql $J.sql_instance $N.ProbeDb
  try {
    if ((Get-SqlScalar $sql "SELECT CAST(value AS nvarchar(64)) FROM sys.extended_properties WHERE class = 0 AND name = N'mmp_trial_kit'") -ne $J.id) { Add-MmpStep $share 'provoke' 'fail' 'left_not_ours'; return }
    $v = $Levels[$Provoke]
    [void](Invoke-Sql $sql "UPDATE dbo.probe SET v = CASE name WHEN N'line_a' THEN @a WHEN N'line_b' THEN @b ELSE @q END" @{ a = [double]$v[0]; b = [double]$v[1]; q = [double]$v[2] })
  } finally { $sql.Close() }
  $J.probe = $Provoke; Save-Journal $J
  Write-Host "the synthetic value 'Line A load' is now $($Levels[$Provoke][0]) ($Provoke). MMP reads it every 10 seconds and needs two readings in a row: look at the summary in about half a minute."
  Add-MmpStep $share 'provoke' 'ok'
  $script:exit = 0
}

# the running MMP of this installation: its pid from the run file (never "any process of that name")
function Get-TrialPid {
  foreach ($f in Get-ChildItem -Path $N.RunDir -Filter 'run.*.json' -ErrorAction SilentlyContinue) {
    try { $r = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
    $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $([int]$r.pid)" -ErrorAction SilentlyContinue
    if ($p -and "$($p.ExecutablePath)" -ieq (Join-Path $N.InstallDir 'mmp.exe')) { return [int]$r.pid }
    if ($p -and -not $p.ExecutablePath -and $p.Name -ieq 'mmp.exe') { return [int]$r.pid }   # (another account's process: its path is not readable without the debug privilege)
  }
  return $null
}

function Invoke-Check {
  $J = Read-Journal
  if (-not $J) { Write-Host 'no trial is installed here (no journal)'; Add-MmpStep $share 'journal' 'fail' 'no_journal'; return }
  $bad = 0
  $h = Wait-MmpHealth $J.port 20
  if ($h -eq 200) { Add-MmpStep $share 'health' 'ok' } else { Add-MmpStep $share 'health' 'fail' "http_$([int]$h)"; $bad++ }
  $ours = Test-MmpTaskIsOurs $N.Task (Join-Path $N.InstallDir 'mmp.exe')
  $tc = if ($ours) { Get-MmpTaskCode $N.Task } else { 'task_name_taken' }
  if ($ours -and -not $tc) { Add-MmpStep $share 'task' 'ok' } else { Add-MmpStep $share 'task' 'fail' $(if ($tc) { $tc } else { 'not_installed' }); $bad++ }
  # started by itself since the PC started? (whether that was before you signed in is yours to say: the checklist)
  $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
  $ready = @(Get-MmpEvents $N.LogDir $boot | Where-Object { $_.event -eq 'ready' })
  if ($ready.Count) { Write-Host "the PC started at $($boot.ToLocalTime().ToString('HH:mm:ss')); MMP was first ready at $(([datetime]$ready[0].at).ToLocalTime().ToString('HH:mm:ss'))"; Add-MmpStep $share 'boot' 'ok' }
  else { Add-MmpStep $share 'boot' 'fail' 'no_ready_since_boot'; $bad++ }
  $sleep = Get-MmpSleepOnAc
  if ($null -eq $sleep) { Add-MmpStep $share 'sleep' 'skip' 'no_sleep_info' } elseif ($sleep -gt 0) { Add-MmpStep $share 'sleep' 'warn' 'sleep_on_ac' } else { Add-MmpStep $share 'sleep' 'ok' }
  try {
    $sql = Open-Sql $J.sql_instance $N.Db
    try {
      # every trial signal has a GOOD sample younger than three of its source's intervals
      $late = Get-SqlScalar $sql "SELECT COUNT(*) FROM signal s JOIN target t ON t.id = s.target_id JOIN source src ON src.id = s.source_id LEFT JOIN signal_state st ON st.signal_id = s.id
        WHERE t.name = N'trial-pc' AND (st.last_ok_utc IS NULL OR st.last_ok_utc < DATEADD(second, -3 * src.interval_s - 15, SYSUTCDATETIME()))"
      $n = Get-SqlScalar $sql "SELECT COUNT(*) FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name = N'trial-pc'"
      if ($n -eq 4 -and $late -eq 0) { Add-MmpStep $share 'collect' 'ok' } else { Write-Host "$late of $n trial signals have no fresh good sample"; Add-MmpStep $share 'collect' 'fail' 'not_collected'; $bad++ }
      $got = Get-SqlScalar $sql "SELECT st.last_value FROM signal s JOIN target t ON t.id = s.target_id JOIN signal_state st ON st.signal_id = s.id WHERE t.name = N'trial-pc' AND s.metric = N'line_a'"
      if ($null -ne $got -and [double]$got -eq [double]$Levels[[string]$J.probe][0]) { Add-MmpStep $share 'probe' 'ok' } else { Add-MmpStep $share 'probe' 'fail' 'probe_mismatch'; $bad++ }
      $skew = Get-SqlScalar $sql 'SELECT DATEDIFF(second, SYSUTCDATETIME(), @now)' @{ now = (Get-Date).ToUniversalTime() }
      if ([math]::Abs([int]$skew) -le 5) { Add-MmpStep $share 'clock' 'ok' } else { Add-MmpStep $share 'clock' 'warn' 'other' }
    } finally { $sql.Close() }
  } catch { Add-MmpStep $share 'collect' 'fail' 'sql_unreachable'; $bad++ }
  $dir = Split-Path $N.Secrets -Parent
  try {
    $acl = [IO.Directory]::GetAccessControl($dir, 'Access')
    $own = @([IO.File]::GetAccessControl($N.Secrets, 'Access').GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))
    if ($acl.AreAccessRulesProtected -and -not $own.Count) { Add-MmpStep $share 'secrets' 'ok' } else { Add-MmpStep $share 'secrets' 'fail' 'acl_open'; $bad++ }
  } catch { Add-MmpStep $share 'secrets' 'fail' 'file_missing'; $bad++ }
  if ($Kill) {
    $procId = Get-TrialPid
    if (-not $procId) { Add-MmpStep $share 'kill' 'fail' 'not_running'; $bad++ }
    else {
      $before = @(Get-MmpEvents $N.LogDir ([datetime]'2000-01-01') | Where-Object { $_.event -eq 'ready' })[-1].restart_count
      $since = (Get-Date).ToUniversalTime()
      [Diagnostics.Process]::EnterDebugMode()
      Stop-Process -Id $procId -Force
      Write-Host 'killed; the task brings it back within about two minutes...'
      $r = Wait-MmpReady $N.LogDir $since 200 -UntilReady
      if ($r.ok -and [int]$r.event.restart_count -eq [int]$before + 1) { Add-MmpStep $share 'kill' 'ok' } else { Add-MmpStep $share 'kill' 'fail' $(if ($r.ok) { 'other' } else { 'ready_timeout' }); $bad++ }
    }
  }
  $script:exit = if ($bad) { 1 } else { 0 }
}

function Invoke-Remove {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'remove' 'fail' 'not_elevated'; return }
  $J = Read-Journal
  if (-not $J) { Write-Host "no journal in ${JournalDir}: the kit made nothing here that it knows of, and removes nothing"; Add-MmpStep $share 'journal' 'fail' 'no_journal'; return }
  $left = @()
  $say = { param($what) Write-Host "  left alone (not the kit's, or changed since): $what"; $script:leftNotOurs = $true }
  $script:leftNotOurs = $false
  $exePath = Join-Path $N.InstallDir 'mmp.exe'

  # 1. MMP: stopped through its own run file, the task only if it is ours
  $ours = Test-MmpTaskIsOurs $N.Task $exePath
  if ($ours) {
    if (Test-Path -LiteralPath (Join-Path $N.InstallDir 'ops\stop.ps1')) { & (Join-Path $N.InstallDir 'ops\stop.ps1') -TaskName $N.Task -RunDir $N.RunDir -Disable | Out-Host }
    Stop-ScheduledTask -TaskName $N.Task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $N.Task -Confirm:$false
  } elseif ($ours -eq $false) { & $say "scheduled task $($N.Task) (it runs something else)" }
  for ($i = 0; $i -lt 20 -and (Get-TrialPid); $i++) { Start-Sleep -Seconds 1 }

  # 2. machine variables: the names the kit wrote, when they still point at this installation
  if ((Get-Entry $J 'variables' 'MMP_*')) {
    $logVar = [Environment]::GetEnvironmentVariable('MMP_LOG_DIR', 'Machine')
    if (-not $logVar -or $logVar -ieq $N.LogDir) { foreach ($v in $VarNames) { [Environment]::SetEnvironmentVariable($v, $null, 'Machine') } }
    else { & $say 'the MMP_* machine variables (they point somewhere else now)' }
  }

  # 3. SQL: logins off and their sessions ended, databases with the kit's mark dropped, logins dropped by their SID
  $sql = $null
  try { $sql = Open-Sql $J.sql_instance } catch { Write-Host "SQL Server at '$($J.sql_instance)' does not answer: its objects are left until it does"; $left += 'sql' }
  if ($sql) {
    try {
      $started = ([datetime]$J.started_utc).ToUniversalTime()
      $logins = @()
      foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'login' })) {
        $row = Invoke-Sql $sql "SELECT CONVERT(varchar(200), sid, 1) AS sid, create_date FROM sys.server_principals WHERE name = @n" @{ n = $e.name }
        if (-not $row.Count) { continue }
        # ours: the SID recorded - or, for an entry cut off before it was recorded, made after the kit began
        $mine = if ($e.state -eq 'created') { $row[0].sid -eq $e.id } else { $row[0].create_date.ToUniversalTime() -ge $started.AddMinutes(-1) }
        if ($mine) { $logins += $e.name } else { & $say "SQL login $($e.name)" }
      }
      foreach ($l in $logins) {
        [void](Invoke-Sql $sql "ALTER LOGIN [$l] DISABLE")
        foreach ($s in (Invoke-Sql $sql 'SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = @n AND session_id <> @@SPID' @{ n = $l })) { try { [void](Invoke-Sql $sql "KILL $([int]$s.session_id)") } catch { } }
      }
      foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'database' })) {
        $row = Invoke-Sql $sql 'SELECT create_date, state_desc FROM sys.databases WHERE name = @n' @{ n = $e.name }
        if (-not $row.Count) { continue }
        $mark = $null
        if ($row[0].state_desc -eq 'ONLINE') { try { $mark = Get-SqlScalar $sql "SELECT CAST(value AS nvarchar(64)) FROM [$($e.name)].sys.extended_properties WHERE class = 0 AND name = N'mmp_trial_kit'" } catch { $mark = $null } }
        $mine = ($mark -eq $J.id) -or ($e.state -ne 'created' -and -not $mark -and $row[0].create_date.ToUniversalTime() -ge $started.AddMinutes(-1))
        if (-not $mine) { & $say "database $($e.name)"; continue }
        [void](Invoke-Sql $sql "IF DATABASEPROPERTYEX(N'$($e.name)', 'Status') = 'ONLINE' ALTER DATABASE [$($e.name)] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$($e.name)]")
      }
      foreach ($l in $logins) { [void](Invoke-Sql $sql "DROP LOGIN [$l]") }
    } finally { $sql.Close() }
  }

  # 4. the account: by its SID (or, cut off before that was recorded, by the description the kit gave it)
  $ae = Get-Entry $J 'account' $N.Account
  if ($ae) {
    $acct = $null; try { $acct = Get-LocalUser -Name $N.Account -ErrorAction Stop } catch { $acct = $null }
    if ($acct) {
      $mine = if ($ae.state -eq 'created') { $acct.SID.Value -eq $ae.id } else { "$($acct.Description)" -eq "MMP trial kit $($J.id)" }
      if (-not $mine) { & $say "local account $($N.Account)" }
      else {
        $sid = $acct.SID.Value
        if (-not (Revoke-MmpBatchLogon $sid)) { Write-Host 'the local security policy could not be read: the batch-logon entry of the account is left'; $left += 'policy' }
        $prof = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID = '$sid'" -ErrorAction SilentlyContinue
        if ($prof) { try { $prof | Remove-CimInstance -ErrorAction Stop } catch { Write-Host 'the account''s profile is in use: sign out its sessions or restart, then -Remove again'; $left += 'profile' } }
        if (-not ($left -contains 'profile')) { Remove-LocalUser -SID $sid }
      }
    }
  }

  # 5. the folders the kit made
  foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'folder' })) {
    if (-not (Test-Path -LiteralPath $e.name)) { continue }
    if ($KeepLogs -and $e.name -ieq $N.DataDir) {
      foreach ($c in Get-ChildItem -LiteralPath $e.name -Force) { if ($c.FullName -ine $N.LogDir) { Remove-Item -LiteralPath $c.FullName -Recurse -Force } }
      continue
    }
    try { Remove-Item -LiteralPath $e.name -Recurse -Force -ErrorAction Stop } catch { Write-Host "could not remove $($e.name): a file is in use"; $left += 'folder' }
  }

  # 6. what is still there?
  $sql2 = $null; try { $sql2 = Open-Sql $J.sql_instance } catch { $sql2 = $null }
  $p = Get-Presence $sql2
  if ($sql2) { $sql2.Close() }
  $still = @($p.Keys | Where-Object { $p[$_] -and $_ -notlike "the kit's journal*" -and -not ($KeepLogs -and $_ -eq "folder $($N.DataDir)") })
  if ($script:leftNotOurs) { Add-MmpStep $share 'left' 'warn' 'left_not_ours' }
  if ($KeepLogs) { Write-Host "kept: $($N.LogDir)"; Add-MmpStep $share 'remove' 'ok' 'kept_logs' }
  if ($still.Count -or $left.Count) {
    Write-Host 'still there:'; $still | ForEach-Object { Write-Host "  $_" }
    Write-Host "the journal is kept ($JournalDir): run -Remove again when the cause is gone"
    Add-MmpStep $share 'remove' 'fail' $(if ($script:leftNotOurs) { 'left_not_ours' } else { 'other' })
    return
  }
  Remove-Item -LiteralPath $JournalDir -Recurse -Force
  Write-Host 'the trial is removed. What Windows and SQL Server record by themselves (event logs, backup history) stays.'
  Add-MmpStep $share 'remove' 'ok' 'nothing_left'
  $script:exit = 0
}

try {
  switch ($verb) {
    'install' { Invoke-Install }
    'remove' { Invoke-Remove }
    'check' { Invoke-Check }
    'provoke' { Invoke-Provoke }
    default { Invoke-Plan }
  }
} catch {
  Write-Host "stopped: $($_.Exception.Message)"
  Add-MmpStep $share 'other' 'fail' 'fatal'
} finally { Write-MmpShare $share $script:exit }
exit $script:exit
