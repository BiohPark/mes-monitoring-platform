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
  C:\Program Files\MMP and C:\ProgramData\MMP (its settings file is in there); the databases mmp_trial (MMP's storage)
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
if (@($Plan, $Install, $Remove, $Check, [bool]$Provoke | Where-Object { $_ }).Count -gt 1) { Write-Host 'one verb at a time: -Plan, -Install, -Provoke, -Check or -Remove'; exit 2 }
$share = New-MmpShare "trial-$verb"
Set-MmpShareVersion $share (Get-MmpBuild $Folder)
$script:exit = 1

# --- the fixed names of everything the kit makes
# (PowerShell variable names ignore case: this table has a long name so that no counter can hide it)
$Names = @{
  Task = 'MMP'; Account = 'mmp-trial'
  InstallDir = (Join-Path $env:ProgramFiles 'MMP'); DataDir = 'C:\ProgramData\MMP'
  Db = 'mmp_trial'; ProbeDb = 'mmp_trial_probe'
  Schema = 'mmp_trial_schema'; App = 'mmp_trial_app'; Reader = 'mmp_trial_reader'
}
$Names.Secrets = Join-Path $Names.DataDir 'secrets\secrets.bin'
$Names.LogDir = Join-Path $Names.DataDir 'logs'; $Names.RunDir = Join-Path $Names.DataDir 'run'
$VarNames = @('MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_NAME', 'MMP_DB_USER', 'MMP_PORT', 'MMP_HOST', 'MMP_LOG_DIR', 'MMP_RUN_DIR', 'MMP_SECRETS_FILE', 'MMP_DB_TRUST_CERT',
  'MMP_TLS_PFX', 'MMP_PLAIN_HTTP', 'MMP_PROXY', 'MMP_HOSTS', 'MMP_DB_PASSWORD', 'MMP_TLS_PFX_PASSWORD', 'MMP_DB_CA_FILE',
  'MMP_LDAP_URL', 'MMP_LDAP_DOMAIN', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_MAX_FAILURES', 'MMP_LDAP_FAILURE_MINUTES')
$journalFile = Join-Path $JournalDir 'journal.json'
$Levels = @{ red = @(95, 20, 30); amber = @(60, 20, 30); clear = @(20, 20, 30) }   # line_a, line_b, queue

# --- SQL Server, with your Windows sign-in (.NET's own client: nothing to install)
function Open-Sql([string]$DataSource, [string]$Database = 'master') {
  $c = New-Object System.Data.SqlClient.SqlConnection("Data Source=$DataSource;Initial Catalog=$Database;Integrated Security=SSPI;Connect Timeout=8;Pooling=false;Application Name=mmp-trial-kit")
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
  # fixed: some TCP entry of the instance (IPAll, or the loopback address's own) names this port as its TcpPort
  $reg = Invoke-Sql $conn "SELECT CAST(value_data AS nvarchar(100)) AS v FROM sys.dm_server_registry WHERE registry_key LIKE N'%SuperSocketNetLib\Tcp\IP%' AND value_name = N'TcpPort'"
  $fixed = @($reg | Where-Object { @("$($_.v)" -split ',' | ForEach-Object { $_.Trim() }) -contains "$SqlPort" }).Count -gt 0
  if (-not $fixed) { $conn.Close(); return @{ ok = $false; code = 'sql_dynamic_port'; hint = 'this SQL Server takes a new TCP port at every start (dynamic port): give it a fixed one. See the checklist' } }
  return @{ ok = $true; conn = $conn }
}

# --- the journal: what the kit set out to make and what it made (kept apart from everything -Remove deletes)
function Read-Journal { if (Test-Path -LiteralPath $journalFile) { return (Get-Content -LiteralPath $journalFile -Raw | ConvertFrom-Json) } return $null }
function Save-Journal($J) { $tmp = "$journalFile.new"; $J | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmp -Encoding UTF8; Move-Item -LiteralPath $tmp -Destination $journalFile -Force }
function New-Journal {
  New-Item -ItemType Directory -Path $JournalDir -ErrorAction Stop | Out-Null   # (fails when it exists: never taken over)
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
  $p["scheduled task $($Names.Task)"] = [bool](Get-ScheduledTask -TaskName $Names.Task -ErrorAction SilentlyContinue)
  $acct = $null; try { $acct = Get-LocalUser -Name $Names.Account -ErrorAction Stop } catch { $acct = $null }
  $p["local account $($Names.Account) (and its profile, once the task has run)"] = [bool]$acct
  $p["folder $($Names.InstallDir)"] = Test-Path -LiteralPath $Names.InstallDir
  $p["folder $($Names.DataDir)"] = Test-Path -LiteralPath $Names.DataDir
  $vars = @($VarNames | Where-Object { [Environment]::GetEnvironmentVariable($_, 'Machine') })
  $p["machine variables MMP_* ($($VarNames.Count) names)"] = $vars.Count -gt 0
  if ($Conn) {
    foreach ($d in $Names.Db, $Names.ProbeDb) { $p["database $d"] = $null -ne (Get-SqlScalar $Conn 'SELECT DB_ID(@n)' @{ n = $d }) }
    foreach ($l in $Names.Schema, $Names.App, $Names.Reader) { $p["SQL login $l"] = $null -ne (Get-SqlScalar $Conn 'SELECT SUSER_ID(@n)' @{ n = $l }) }
  }
  $p["the kit's journal $JournalDir"] = Test-Path -LiteralPath $JournalDir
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
  Write-Host "  MMP's settings are a file in its data folder ($($Names.DataDir)\config\mmp.env); nothing is put into the machine environment"
  Write-Host 'It changes nothing else: not SQL Server''s settings, services, the firewall, power settings or any security product.'
  $taken = @($p.Values | Where-Object { $_ }).Count
  if ($taken) { Add-MmpStep $share 'collision' 'warn' 'exists_already' } else { Add-MmpStep $share 'collision' 'ok' 'nothing_left' }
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
    if ($taken.Count) { Write-Host 'in the way (nothing was changed):'; $taken | ForEach-Object { Write-Host "  $_" }; Write-Host 'a trial that is already here is removed with -Remove; anything else is not the kit''s to touch'; Add-MmpStep $share 'collision' 'fail' $(if (Test-Path -LiteralPath $journalFile) { 'journal_exists' } else { 'exists_already' }); return }
    Add-MmpStep $share 'collision' 'ok'
    if (-not $AdminPassword) { $AdminPassword = Read-Host 'choose the password of the web sign-in "admin" (12 characters or more; you will type it in the browser)' -AsSecureString }
    if ($AdminPassword.Length -lt 12) { Add-MmpStep $share 'migrate' 'fail' 'admin_password_short'; return }

    $J = New-Journal
    Add-MmpStep $share 'journal' 'ok'

    # 1. the account MMP runs as
    $acctPw = New-RandomPassword
    $e = Start-Entry $J 'account' $Names.Account
    try {
      $user = New-LocalUser -Name $Names.Account -Password $acctPw -PasswordNeverExpires -UserMayNotChangePassword -Description "MMP trial kit $($J.id)" -ErrorAction Stop
      $sid = $user.SID.Value
      Complete-Entry $J $e $sid
      Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction Stop   # (the object: a domain account of the same name is never meant)
    } catch { Write-Host "the local account could not be made: $($_.Exception.Message)"; Add-MmpStep $share 'account' 'fail' 'account_failed'; return }
    Add-MmpStep $share 'account' 'ok'
    if ($StopAfter -eq 'account') { Add-MmpStep $share 'sql' 'skip' 'stopped_by_hook'; return }

    # 2. the two databases, the three logins, the probe
    $pw = @{ Schema = (New-RandomPassword); App = (New-RandomPassword); Reader = (New-RandomPassword) }
    foreach ($d in $Names.Db, $Names.ProbeDb) {
      $e = Start-Entry $J 'database' $d
      # (created and marked in one batch: a database of the kit's name without the mark is one that was cut off here)
      [void](Invoke-Sql $sql "CREATE DATABASE [$d]; EXEC [$d].sys.sp_addextendedproperty @name = N'mmp_trial_kit', @value = @id" @{ id = $J.id })
      Complete-Entry $J $e $J.id
    }
    foreach ($k in 'Schema', 'App', 'Reader') {
      # the login's SID is chosen here and written down BEFORE the login is made: a login of this name with another SID
      # is never the kit's, whatever happened in between
      $sb = New-Object byte[] 16; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($sb)
      $lsid = '0x' + (($sb | ForEach-Object { $_.ToString('X2') }) -join '')
      $e = Start-Entry $J 'login' $Names[$k]; $e.id = $lsid; Save-Journal $J
      # CREATE LOGIN takes no parameter for the password: the statement is put together on the server (QUOTENAME)
      [void](Invoke-Sql $sql "DECLARE @s nvarchar(max) = N'CREATE LOGIN [$($Names[$k])] WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', SID = $lsid, CHECK_POLICY = OFF, DEFAULT_DATABASE = [master]'; EXEC (@s)" @{ p = (ConvertFrom-MmpSecure $pw[$k]) })
      Complete-Entry $J $e $lsid
    }
    [void](Invoke-Sql $sql "USE [$($Names.Db)]; CREATE USER [$($Names.Schema)] FOR LOGIN [$($Names.Schema)]; ALTER ROLE db_owner ADD MEMBER [$($Names.Schema)]; CREATE USER [$($Names.App)] FOR LOGIN [$($Names.App)]; USE master")
    [void](Invoke-Sql $sql "USE [$($Names.ProbeDb)]; CREATE TABLE dbo.probe (name nvarchar(32) NOT NULL PRIMARY KEY, v float NOT NULL); INSERT dbo.probe (name, v) VALUES (N'line_a', 20), (N'line_b', 20), (N'queue', 30); CREATE USER [$($Names.Reader)] FOR LOGIN [$($Names.Reader)]; GRANT SELECT ON dbo.probe TO [$($Names.Reader)]; USE master")
    Add-MmpStep $share 'sql' 'ok'
    if ($StopAfter -eq 'sql') { Add-MmpStep $share 'migrate' 'skip' 'stopped_by_hook'; return }

    # 3. the collector's credentials into the secrets file, before MMP ever starts (names only reach MMP's configuration)
    # the two folders are made here (never taken over) and marked with the journal's id: only a marked folder is removed
    foreach ($d in $Names.DataDir, $Names.InstallDir) {
      $e = Start-Entry $J 'folder' $d
      New-Item -ItemType Directory -Path $d -ErrorAction Stop | Out-Null
      Set-Content -LiteralPath (Join-Path $d '.mmp-trial-kit') -Value $J.id -Encoding ASCII
      Complete-Entry $J $e $J.id
    }
    $setSecret = Join-Path $PSScriptRoot 'set-secret.ps1'
    $Names.Reader | & $setSecret -Name MMP_SRC_TRIAL_READER_USER -File $Names.Secrets -Account "$env:COMPUTERNAME\$($Names.Account)" | Out-Host
    ConvertFrom-MmpSecure $pw.Reader | & $setSecret -Name MMP_SRC_TRIAL_READER_PASSWORD -File $Names.Secrets -Account "$env:COMPUTERNAME\$($Names.Account)" | Out-Host
    Add-MmpStep $share 'secrets' 'ok'

    # 4. the schema (with the release folder's executable), then the runtime user into its role
    $env:MMP_LOG_DIR = $Names.LogDir
    try {
      & (Join-Path $PSScriptRoot 'migrate.ps1') -ExePath (Join-Path $Folder 'mmp.exe') -MigrateUser $Names.Schema -DbServer '127.0.0.1' -DbPort $SqlPort -DbName $Names.Db -FirstInstall -TrustServerCert -MigratePassword $pw.Schema -AdminPassword $AdminPassword | Out-Host
      $mx = $LASTEXITCODE
    } finally { Remove-Item Env:MMP_LOG_DIR -ErrorAction SilentlyContinue }
    if ($mx -ne 0) { Add-MmpStep $share 'migrate' 'fail' "exit_$mx"; return }
    [void](Invoke-Sql $sql "USE [$($Names.Db)]; ALTER ROLE mmp_runtime ADD MEMBER [$($Names.App)]; USE master")
    Add-MmpStep $share 'migrate' 'ok'

    # 5. install (copy, secrets, task, ready, health) - its own steps are in its own share block above ours
    $e = Start-Entry $J 'task' $Names.Task
    $ip = @{ Folder = $Folder; InstallDir = $Names.InstallDir; DbServer = '127.0.0.1'; DbPort = $SqlPort; DbName = $Names.Db; MigrateUser = $Names.Schema; DbUser = $Names.App; RunAs = $Names.Account; Port = $Port
      Loopback = $true; DbTrustCert = $true; GrantBatchLogon = $true; SecretsFile = $Names.Secrets; LogDir = $Names.LogDir; RunDir = $Names.RunDir; SkipVerify = $true
      MigratePassword = $pw.Schema; AdminPassword = $AdminPassword; DbPassword = $pw.App
      Credential = (New-Object Management.Automation.PSCredential("$env:COMPUTERNAME\$($Names.Account)", $acctPw)) }
    & (Join-Path $PSScriptRoot 'install.ps1') @ip | Out-Host
    $ix = $LASTEXITCODE
    if ((Test-TrialTask $sid) -eq $true) { Complete-Entry $J $e (Join-Path $Names.InstallDir 'mmp.exe') }
    # the machine variables as they are now (names and values; no password is among them with a secrets file):
    # -Remove clears a variable only while it still has the value written here
    $ve = Start-Entry $J 'variables' 'MMP_*'
    $set = @{}; foreach ($v in $VarNames) { $val = [Environment]::GetEnvironmentVariable($v, 'Machine'); if ($val -and $v -notmatch 'PASSWORD') { $set[$v] = $val } }
    Complete-Entry $J $ve $set
    # (settings are a file inside the kit's own data folder now; it goes with that folder. An older kit's journal of
    #  machine variables is still read by -Remove.)
    if ($ix -ne 0) { Add-MmpStep $share 'task' 'fail' "exit_$ix"; return }
    Add-MmpStep $share 'task' 'ok'
    if ((Wait-MmpHealth $Port 90) -ne 200) { Add-MmpStep $share 'health' 'fail' 'ready_timeout'; return }
    Add-MmpStep $share 'health' 'ok'
    # the schema owner is not needed again: its login is switched off (and dropped by -Remove)
    [void](Invoke-Sql $sql "ALTER LOGIN [$($Names.Schema)] DISABLE")

    # 6. the synthetic site, through the configuration import (preview, then exactly that plan)
    $valuesFile = Join-Path $JournalDir 'trial.values.json'
    try {
      (@{ SQL_HOST = '127.0.0.1'; SQL_PORT = $SqlPort; HEALTH_URL = "http://127.0.0.1:$Port/api/v1/health" } | ConvertTo-Json) | Set-Content -LiteralPath $valuesFile -Encoding UTF8
      $exe = Join-Path $Names.InstallDir 'mmp.exe'; $bundle = Join-Path $Folder 'examples\trial.mmp.json'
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
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'provoke' 'fail' 'not_elevated'; return }
  $J = Read-Journal
  if (-not $J) { Write-Host 'no trial is installed here (no journal)'; Add-MmpStep $share 'provoke' 'fail' 'no_journal'; return }
  $sql = Open-Sql $J.sql_instance $Names.ProbeDb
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

# the names of the programs running as an account (by its SID)
function Get-MmpProcessesOf([string]$Sid) {
  return @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $o = $null; try { $o = (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction Stop).Sid } catch { $o = $null }; $o -eq $Sid } | ForEach-Object { $_.Name })
}
# is the scheduled task MMP the one this kit registered: it runs this installation's mmp.exe as the kit's account?
# $null: no such task
function Test-TrialTask([string]$AccountSid) {
  $t = Get-ScheduledTask -TaskName $Names.Task -ErrorAction SilentlyContinue
  if (-not $t) { return $null }
  if ($t.TaskPath -ne '\') { return $false }
  $exe = Join-Path $Names.InstallDir 'mmp.exe'
  if (-not @($t.Actions | Where-Object { "$($_.Execute)".Trim('"') -ieq $exe }).Count) { return $false }
  $psid = $null; try { $psid = (New-Object Security.Principal.NTAccount "$($t.Principal.UserId)").Translate([Security.Principal.SecurityIdentifier]).Value } catch { $psid = $null }
  return ($psid -eq $AccountSid)
}
# the running MMP of this installation: the pid of a run file whose process is mmp.exe and began when the file says
# (a pid alone can have been given to another process since)
function Get-TrialPid {
  foreach ($f in Get-ChildItem -Path $Names.RunDir -Filter 'run.*.json' -ErrorAction SilentlyContinue) {
    try { $r = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
    $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $([int]$r.pid)" -ErrorAction SilentlyContinue
    if (-not $p -or $p.Name -ine 'mmp.exe') { continue }
    if ($p.ExecutablePath -and "$($p.ExecutablePath)" -ine (Join-Path $Names.InstallDir 'mmp.exe')) { continue }
    if ([math]::Abs(($p.CreationDate.ToUniversalTime() - ([datetime]$r.started_utc).ToUniversalTime()).TotalMinutes) -le 1) { return [int]$r.pid }
  }
  return $null
}

function Invoke-Check {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'journal' 'fail' 'not_elevated'; return }
  $J = Read-Journal
  if (-not $J) { Write-Host 'no trial is installed here (no journal)'; Add-MmpStep $share 'journal' 'fail' 'no_journal'; return }
  $bad = 0
  $h = Wait-MmpHealth $J.port 20
  if ($h -eq 200) { Add-MmpStep $share 'health' 'ok' } else { Add-MmpStep $share 'health' 'fail' "http_$([int]$h)"; $bad++ }
  $acctEntry = Get-Entry $J 'account' $Names.Account
  $ours = Test-TrialTask $(if ($acctEntry) { [string]$acctEntry.id } else { '' })
  # ours, and running now (Get-MmpTaskCode says nothing for a task that ran and ended cleanly)
  $tc = if ($null -eq $ours) { 'not_installed' } elseif (-not $ours) { 'task_name_taken' } else { Get-MmpTaskCode $Names.Task }
  if (-not $tc -and (Get-ScheduledTask -TaskName $Names.Task).State -ne 'Running') { $tc = 'not_running' }
  if (-not $tc) { Add-MmpStep $share 'task' 'ok' } else { Add-MmpStep $share 'task' 'fail' $tc; $bad++ }
  # started by itself since the PC started? (whether that was before you signed in is yours to say: the checklist)
  $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
  $ready = @(Get-MmpEvents $Names.LogDir $boot | Where-Object { $_.event -eq 'ready' })
  if ($ready.Count) { Write-Host "the PC started at $($boot.ToLocalTime().ToString('HH:mm:ss')); MMP was first ready at $(([datetime]$ready[0].at).ToLocalTime().ToString('HH:mm:ss'))"; Add-MmpStep $share 'boot' 'ok' }
  else { Add-MmpStep $share 'boot' 'fail' 'no_ready_since_boot'; $bad++ }
  $sleep = Get-MmpSleepOnAc
  if ($null -eq $sleep) { Add-MmpStep $share 'sleep' 'skip' 'no_sleep_info' } elseif ($sleep -gt 0) { Add-MmpStep $share 'sleep' 'warn' 'sleep_on_ac' } else { Add-MmpStep $share 'sleep' 'ok' }
  try {
    $sql = Open-Sql $J.sql_instance $Names.Db
    try {
      # every trial signal has a GOOD sample younger than three of its source's intervals
      $late = Get-SqlScalar $sql "SELECT COUNT(*) FROM signal s JOIN target t ON t.id = s.target_id JOIN source src ON src.id = s.source_id LEFT JOIN signal_state st ON st.signal_id = s.id
        WHERE t.name = N'trial-pc' AND (st.last_ok_utc IS NULL OR st.last_ok_utc < DATEADD(second, -3 * src.interval_s - 15, SYSUTCDATETIME()))"
      $signals = Get-SqlScalar $sql "SELECT COUNT(*) FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name = N'trial-pc'"
      if ($signals -eq 4 -and $late -eq 0) { Add-MmpStep $share 'collect' 'ok' } else { Write-Host "$late of $signals trial signals have no fresh good sample"; Add-MmpStep $share 'collect' 'fail' 'not_collected'; $bad++ }
      $got = Get-SqlScalar $sql "SELECT st.last_value FROM signal s JOIN target t ON t.id = s.target_id JOIN signal_state st ON st.signal_id = s.id WHERE t.name = N'trial-pc' AND s.metric = N'line_a'"
      if ($null -ne $got -and [double]$got -eq [double]$Levels[[string]$J.probe][0]) { Add-MmpStep $share 'probe' 'ok' } else { Add-MmpStep $share 'probe' 'fail' 'probe_mismatch'; $bad++ }
      $skew = Get-SqlScalar $sql 'SELECT DATEDIFF(second, SYSUTCDATETIME(), @now)' @{ now = (Get-Date).ToUniversalTime() }
      if ([math]::Abs([int]$skew) -le 5) { Add-MmpStep $share 'clock' 'ok' } else { Add-MmpStep $share 'clock' 'warn' 'other' }
    } finally { $sql.Close() }
  } catch { Add-MmpStep $share 'collect' 'fail' 'sql_unreachable'; $bad++ }
  $dir = Split-Path $Names.Secrets -Parent
  try {
    # the folder: not inherited, and naming exactly Administrators, SYSTEM and the kit's account (which may only read);
    # the file: nothing of its own
    $acl = [IO.Directory]::GetAccessControl($dir, 'Access')
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $own = @([IO.File]::GetAccessControl($Names.Secrets, 'Access').GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))
    $asid = if ($acctEntry) { [string]$acctEntry.id } else { '' }
    $who = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    $want = @('S-1-5-18', 'S-1-5-32-544', $asid) | Sort-Object
    $writes = @($rules | Where-Object { $_.IdentityReference.Value -eq $asid -and ([int64]$_.FileSystemRights -band 0xD0156) })
    if ($acl.AreAccessRulesProtected -and -not $own.Count -and (($who -join ' ') -eq ($want -join ' ')) -and -not $writes.Count) { Add-MmpStep $share 'secrets' 'ok' } else { Add-MmpStep $share 'secrets' 'fail' 'acl_open'; $bad++ }
  } catch { Add-MmpStep $share 'secrets' 'fail' 'file_missing'; $bad++ }
  if ($Kill) {
    $procId = Get-TrialPid
    if (-not $procId) { Add-MmpStep $share 'kill' 'fail' 'not_running'; $bad++ }
    else {
      $before = @(Get-MmpEvents $Names.LogDir ([datetime]'2000-01-01') | Where-Object { $_.event -eq 'ready' })[-1].restart_count
      $since = (Get-Date).ToUniversalTime()
      [Diagnostics.Process]::EnterDebugMode()
      Stop-Process -Id $procId -Force
      Write-Host 'killed; the task brings it back within about two minutes...'
      $r = Wait-MmpReady $Names.LogDir $since 200 -UntilReady
      if ($r.ok -and [int]$r.event.restart_count -eq [int]$before + 1) { Add-MmpStep $share 'kill' 'ok' } else { Add-MmpStep $share 'kill' 'fail' $(if ($r.ok) { 'other' } else { 'ready_timeout' }); $bad++ }
    }
  }
  $script:exit = if ($bad) { 1 } else { 0 }
}

function Invoke-Remove {
  if (-not (Test-MmpElevated)) { Add-MmpStep $share 'remove' 'fail' 'not_elevated'; return }
  $J = Read-Journal
  if (-not $J) {
    if (Test-Path -LiteralPath $JournalDir) { Write-Host "$JournalDir exists but holds no journal: the kit does not know what it made here, and removes nothing"; Add-MmpStep $share 'journal' 'fail' 'no_journal'; return }
    Write-Host 'no trial of this kit is on this PC: nothing to remove'
    Add-MmpStep $share 'journal' 'skip' 'no_journal'; $script:exit = 0; return
  }
  $left = @()          # what could not be removed this time (in use, unreadable): the journal is kept, run again
  $script:foreign = $false
  $say = { param($what) Write-Host "  left alone (not the kit's, or changed since it was made): $what"; $script:foreign = $true }
  $ae = Get-Entry $J 'account' $Names.Account
  $asid = if ($ae -and $ae.state -eq 'created') { [string]$ae.id } else { $null }

  # 1. MMP: only a task this kit registered (journaled; it runs this installation as the kit's account)
  $te = Get-Entry $J 'task' $Names.Task
  if ($te) {
    $ours = if ($asid) { Test-TrialTask $asid } else { $null }
    if ($ours -eq $true) {
      $stop = Join-Path $Names.InstallDir 'ops\stop.ps1'
      if (Test-Path -LiteralPath $stop) { & $stop -TaskName $Names.Task -RunDir $Names.RunDir -Disable | Out-Host }
      Stop-ScheduledTask -TaskName $Names.Task -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $Names.Task -Confirm:$false
      for ($i = 0; $i -lt 20 -and (Get-TrialPid); $i++) { Start-Sleep -Seconds 1 }
    } elseif ($ours -eq $false -or ($null -eq $asid -and (Get-ScheduledTask -TaskName $Names.Task -ErrorAction SilentlyContinue))) { & $say "scheduled task $($Names.Task)" }
  }
  # a task of that name that was not removed may be running from these folders against these databases: while it is
  # there, nothing under it is taken away
  if (Get-ScheduledTask -TaskName $Names.Task -ErrorAction SilentlyContinue) {
    if (-not $script:foreign) { & $say "scheduled task $($Names.Task) (the kit has no record of having registered it)" }
    Write-Host "nothing else was removed. The journal is kept ($JournalDir): deal with that task, then run -Remove again."
    Add-MmpStep $share 'left' 'warn' 'left_not_ours'; Add-MmpStep $share 'remove' 'fail' 'left_not_ours'
    return
  }

  # 2. machine variables: each one only while it still has the value the installation wrote
  $ve = Get-Entry $J 'variables' 'MMP_*'
  if ($ve -and $ve.state -eq 'created' -and $ve.id) {
    foreach ($pr in $ve.id.PSObject.Properties) {
      $cur = [Environment]::GetEnvironmentVariable($pr.Name, 'Machine')
      if ($null -eq $cur) { continue }
      if ($cur -eq [string]$pr.Value) { [Environment]::SetEnvironmentVariable($pr.Name, $null, 'Machine') } else { & $say "machine variable $($pr.Name) (its value was changed)" }
    }
  } elseif ($ve -or $te) {
    # cut off while the installer was writing them: nothing says which values were the kit's
    if (@($VarNames | Where-Object { [Environment]::GetEnvironmentVariable($_, 'Machine') }).Count) { & $say 'MMP_* machine variables (the kit has no record of their values: remove them by hand if they are the trial''s)' }
  }

  # 3. SQL: a login only by the SID the kit chose for it, a database only with the kit's mark
  $sql = $null
  try { $sql = Open-Sql $J.sql_instance } catch { Write-Host "SQL Server at '$($J.sql_instance)' does not answer: its objects are left until it does"; $left += 'sql' }
  if ($sql) {
    try {
      $logins = @()
      foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'login' })) {
        $row = Invoke-Sql $sql 'SELECT CONVERT(varchar(200), sid, 1) AS sid FROM sys.server_principals WHERE name = @n' @{ n = $e.name }
        if (-not $row.Count) { continue }
        if ($e.id -and "$($row[0].sid)" -ieq [string]$e.id) { $logins += $e.name } else { & $say "SQL login $($e.name)" }
      }
      foreach ($l in $logins) {
        [void](Invoke-Sql $sql "ALTER LOGIN [$l] DISABLE")
        foreach ($s in (Invoke-Sql $sql 'SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = @n AND session_id <> @@SPID' @{ n = $l })) { try { [void](Invoke-Sql $sql "KILL $([int]$s.session_id)") } catch { } }
      }
      # (a killed session ends a moment later)
      for ($i = 0; $i -lt 10 -and $logins.Count -and (Get-SqlScalar $sql "SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE login_name IN ('$($logins -join "','")')"); $i++) { Start-Sleep -Seconds 1 }
      foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'database' })) {
        $row = Invoke-Sql $sql 'SELECT state_desc FROM sys.databases WHERE name = @n' @{ n = $e.name }
        if (-not $row.Count) { continue }
        $mark = $null
        $unread = $false
        if ($row[0].state_desc -eq 'ONLINE') { try { $mark = Get-SqlScalar $sql "SELECT CAST(value AS nvarchar(64)) FROM [$($e.name)].sys.extended_properties WHERE class = 0 AND name = N'mmp_trial_kit'" } catch { $unread = $true } } else { $unread = $true }
        if ($unread) { Write-Host "database $($e.name) could not be read (not online?): left until it can be"; $left += 'sql'; continue }
        if ($mark -ne $J.id) { & $say "database $($e.name) (it does not carry this kit's mark)"; continue }
        try { [void](Invoke-Sql $sql "ALTER DATABASE [$($e.name)] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$($e.name)]") } catch { Write-Host "database $($e.name) could not be dropped now"; $left += 'sql' }
      }
      foreach ($l in $logins) { try { [void](Invoke-Sql $sql "DROP LOGIN [$l]") } catch { Write-Host "SQL login $l could not be dropped now (a session of it is still ending?)"; $left += 'sql' } }
    } finally { $sql.Close() }
  }

  # 4. the account, by the SID recorded when it was made (cut off before that: by the description the kit gave it in
  #    the same call). Its policy entry and its profile go by SID too - also when the account itself is already gone.
  if ($ae) {
    $acct = $null; try { $acct = Get-LocalUser -Name $Names.Account -ErrorAction Stop } catch { $acct = $null }
    $sid = $asid
    if (-not $sid -and $acct -and "$($acct.Description)" -eq "MMP trial kit $($J.id)") { $sid = $acct.SID.Value }
    if ($acct -and $acct.SID.Value -ne $sid) { & $say "local account $($Names.Account)"; $acct = $null }
    if ($sid) {
      if (-not (Revoke-MmpBatchLogon $sid)) { Write-Host 'the local security policy could not be read or written: the account''s batch-logon entry is still there'; $left += 'policy' }
      # (Windows unloads the profile a little after the account's last process has ended - and only when nothing holds
      #  a handle to one of its processes any more: this PowerShell lets go of any it may have)
      [GC]::Collect(); [GC]::WaitForPendingFinalizers()
      $prof = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID = '$sid'" -ErrorAction SilentlyContinue
      for ($i = 0; $i -lt 90 -and $prof -and $prof.Loaded; $i++) { Start-Sleep -Seconds 2; $prof = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID = '$sid'" -ErrorAction SilentlyContinue }
      if ($prof -and $prof.Loaded -and -not (Get-MmpProcessesOf $sid).Count) {
        # nothing runs as the account and Windows still keeps its registry hive loaded (it can, until the next start):
        # ask for exactly that hive to be unloaded. Refused while anything really uses it.
        # (through cmd, its output thrown away there: a refusal is an answer, not an error of this script)
        foreach ($hive in "HKU\${sid}_Classes", "HKU\$sid") { & cmd.exe /c "reg.exe unload $hive >nul 2>&1" | Out-Null }
        Start-Sleep -Seconds 2
        $prof = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID = '$sid'" -ErrorAction SilentlyContinue
      }
      if ($prof) {
        $gone = $false
        try { $prof | Remove-CimInstance -ErrorAction Stop; $gone = $true } catch { $why = $_.Exception }
        if (-not $gone -and -not $prof.Loaded -and $prof.LocalPath -and ("$($prof.LocalPath)" -like (Join-Path $env:SystemDrive 'Users\*'))) {
          # not loaded, and Windows still would not delete it: what a profile is - its folder and its entry in the
          # profile list - is removed directly (the folder only inside the Users folder, the entry only for this SID)
          try {
            if (Test-Path -LiteralPath $prof.LocalPath) { & cmd.exe /c "rd /s /q `"$($prof.LocalPath)`" >nul 2>&1" | Out-Null }
            $key = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
            if (-not (Test-Path -LiteralPath $prof.LocalPath)) { if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction Stop }; $gone = $true }
          } catch { $gone = $false }
        }
        if (-not $gone) {
          # what still runs as the account (program names only), for whoever looks into it
          $procs = @(Get-MmpProcessesOf $sid)
          $code = 0; try { $code = [int]$why.HResult } catch { $code = 0 }
          Write-Host ("the account's profile could not be removed (loaded: {0}; error 0x{1:X8}; programs running as the account: {2})" -f [bool]$prof.Loaded, $code, $(if ($procs.Count) { $procs -join ', ' } else { 'none' }))
          # until then the account cannot be used for anything
          if ($acct) { try { Disable-LocalUser -SID $sid -ErrorAction Stop } catch { } }
          Write-Host 'Windows lets go of it at the next start: restart the PC, then run -Remove again (the account is switched off until then)'
          $left += 'profile'
        }
      }
      # the account goes last and only when its entry and its profile are gone (the next run still finds them by SID)
      if ($acct -and -not ($left -contains 'policy') -and -not ($left -contains 'profile')) { Remove-LocalUser -SID $sid }
    }
  }

  # 5. the folders: only one that carries the kit's marker file with this journal's id
  foreach ($e in @($J.entries | Where-Object { $_.kind -eq 'folder' })) {
    if (-not (Test-Path -LiteralPath $e.name)) { continue }
    $mk = Join-Path $e.name '.mmp-trial-kit'
    $id = $null; try { $id = (Get-Content -LiteralPath $mk -Raw -ErrorAction Stop).Trim() } catch { $id = $null }
    if ($id -ne $J.id) { & $say "folder $($e.name) (no marker of this kit in it)"; continue }
    try {
      # the marker goes last: a removal cut short by a file in use leaves a folder the next run still knows as the kit's
      foreach ($c in Get-ChildItem -LiteralPath $e.name -Force) {
        if ($c.Name -eq '.mmp-trial-kit' -or ($KeepLogs -and $c.FullName -ieq $Names.LogDir)) { continue }
        Remove-Item -LiteralPath $c.FullName -Recurse -Force -ErrorAction Stop
      }
      if (-not ($KeepLogs -and $e.name -ieq $Names.DataDir)) { Remove-Item -LiteralPath $e.name -Recurse -Force -ErrorAction Stop }
    } catch { Write-Host "could not remove all of $($e.name): a file is in use"; $left += 'folder' }
  }

  # 6. what is still there?
  $sql2 = $null; try { $sql2 = Open-Sql $J.sql_instance } catch { $sql2 = $null }
  $p = Get-Presence $sql2
  if ($sql2) { $sql2.Close() }
  $still = @($p.Keys | Where-Object { $p[$_] -and $_ -notlike "the kit's journal*" -and -not ($KeepLogs -and $_ -eq "folder $($Names.DataDir)") })
  if ($script:foreign) { Add-MmpStep $share 'left' 'warn' 'left_not_ours' }
  if ($KeepLogs) { Write-Host "kept: $($Names.LogDir)" }
  if ($left.Count -or $script:foreign) {
    if ($still.Count) { Write-Host 'still there:'; $still | ForEach-Object { Write-Host "  $_" } }
    Write-Host "the journal is kept ($JournalDir). When the cause is gone - or what was left alone has been dealt with by hand - run -Remove again."
    Add-MmpStep $share 'remove' 'fail' $(if ($script:foreign) { 'left_not_ours' } elseif ($left -contains 'profile') { 'profile_in_use' } else { 'other' })
    return
  }
  Remove-Item -LiteralPath $JournalDir -Recurse -Force
  Write-Host 'the trial is removed. What Windows and SQL Server record by themselves (event logs, backup history) stays.'
  Add-MmpStep $share 'remove' 'ok' $(if ($KeepLogs) { 'kept_logs' } else { 'nothing_left' })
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
