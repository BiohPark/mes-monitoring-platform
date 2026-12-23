# B6: the share block lets only the fixed lists through (a code-shaped host or account name becomes "other")
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\ops\common.ps1')
$s = New-MmpShare 'install'
Set-MmpShareVersion $s '0.1.0+832ff2386d5d'
Add-MmpStep $s 'verify' 'ok'
Add-MmpStep $s 'task' 'fail' 'batch_logon_denied'
Add-MmpStep $s 'plantpc01' 'fail' 'plantpc01'
Add-MmpStep $s 'ready' 'fail' 'mmp_svc'
Add-MmpStep $s 'migrate' 'fail' 'exit_3'
Add-MmpStep $s 'health' 'warn' 'http_503'
Add-MmpStep $s 'copy' 'maybe' 'exit_31337'
$want = @('step verify ok', 'step task fail batch_logon_denied', 'step other fail other', 'step ready fail other', 'step migrate fail exit_3', 'step health warn http_503', 'step copy other other')
if (($s.lines -join '|') -ne ($want -join '|')) { throw "share lines: $($s.lines -join ' | ')" }
$v = New-MmpShare 'x'; Set-MmpShareVersion $v 'plantpc01'; if ($v.version -ne 'other') { throw 'version filter' }
'share filter ok'
# a holder of a user right is the same holder whether the policy file writes its SID or its name
if ((ConvertTo-MmpHolderSid '*S-1-5-32-544') -ne 'S-1-5-32-544') { throw 'holder SID' }
if ($null -ne (ConvertTo-MmpHolderSid 'no-such-account-xyz')) { throw 'an unknown name resolved' }
'holder ok'
# C1: the scripts' reader of the settings file follows the executable's rules (comments, blanks, the first "=", trimming,
# an empty value is "not set"); with a file, a name it does not have is not set at all
$f = Join-Path ([IO.Path]::GetTempPath()) ("mmp-env-" + [Guid]::NewGuid().ToString('N') + '.env')
[IO.File]::WriteAllText($f, [string][char]0xFEFF + "# c`r`n`r`nMMP_DB_SERVER = sql.plant.example `r`nMMP_DB_CA_FILE=C:\certs\a=b #1.pem`r`n  # x`r`nMMP_TLS_PFX=`r`n", (New-Object Text.UTF8Encoding($false)))
$h = Read-MmpEnvFile $f
if ($h.Count -ne 2 -or $h.MMP_DB_SERVER -ne 'sql.plant.example' -or $h.MMP_DB_CA_FILE -ne 'C:\certs\a=b #1.pem') { throw "Read-MmpEnvFile: $($h.Keys -join ',')" }
if ((Get-MmpSetting 'MMP_DB_SERVER' 'd' $f) -ne 'sql.plant.example' -or (Get-MmpSetting 'MMP_PORT' '8480' $f) -ne '8480') { throw 'Get-MmpSetting' }
if ($null -ne (Read-MmpEnvFile (Join-Path ([IO.Path]::GetTempPath()) 'no-such-mmp.env'))) { throw 'a missing file is no file' }
foreach ($badText in "MMP_DB_NAME=a`r`nMMP_DB_NAME=b`r`n", "MMP_DB_NAME=a`r`nnot a setting`r`n") {
  [IO.File]::WriteAllText($f, $badText, (New-Object Text.UTF8Encoding($false)))
  $threw = $false; try { [void](Read-MmpEnvFile $f) } catch { $threw = $true; if ("$_" -match 'MMP_DB_NAME|not a setting') { throw 'the refusal repeats the file' } }
  if (-not $threw) { throw 'a file the executable refuses was read' }
}
$threw = $false; try { Test-MmpEnvValues @{ MMP_DB_SERVER = "a`nb" } } catch { $threw = $true }; if (-not $threw) { throw 'a line break in a value' }
$threw = $false; try { Test-MmpEnvValues @{ MMP_DB_NAME = '"mmp"' } } catch { $threw = $true }; if (-not $threw) { throw 'a quoted value' }
Test-MmpEnvValues @{ MMP_DB_SERVER = 'sql.example'; MMP_PORT = '8480' }
# the replace step of the settings writer, as it is called there: over a file that exists already
[IO.File]::WriteAllText($f, "MMP_PORT=1`r`n"); [IO.File]::WriteAllText("$f.tmp", "MMP_PORT=2`r`n")
[IO.File]::Replace("$f.tmp", $f, [NullString]::Value)
if ((Read-MmpEnvFile $f).MMP_PORT -ne '2' -or (Test-Path "$f.tmp")) { throw 'replace' }
if (-not (Select-String -LiteralPath (Join-Path $PSScriptRoot '..\..\ops\common.ps1') -SimpleMatch '[IO.File]::Replace($tmp, $Path, [NullString]::Value)' -Quiet)) { throw 'the writer replaces with a null that is not a null' }
# an installed file with a setting twice: the scripts refuse it, a run that replaces it still finds the line it needs
$keepFile = $script:MmpEnvFile; $script:MmpEnvFile = $f
[IO.File]::WriteAllText($f, "MMP_PORT=1`r`nMMP_PORT=2`r`n MMP_SECRETS_FILE = C:\x\s.bin `r`n")
if ((Get-MmpInstalledSetting 'MMP_SECRETS_FILE') -ne 'C:\x\s.bin' -or (Get-MmpInstalledSetting 'MMP_RUN_DIR' 'd') -ne 'd') { throw 'Get-MmpInstalledSetting' }
$script:MmpEnvFile = $keepFile
# C2: a prepared settings file. The checked bytes are the installation: nothing of an earlier file or of the machine is mixed in
$text = "# c`r`nMMP_DB_SERVER=db1.plant.example`r`nMMP_HOST=192.0.2.20`r`nMMP_DB_CA_FILE=C:\certs\ca.pem`r`nMMP_MIGRATE_LOCK_MS=20000`r`n"
$bytes = [Text.Encoding]::UTF8.GetBytes($text)
$m = ConvertFrom-MmpSettingsBytes $bytes
if ($m['MMP_DB_PORT'] -ne '1433' -or $m['MMP_LOG_DIR'] -ne 'C:\ProgramData\MMP\logs' -or $m['MMP_HOST'] -ne '192.0.2.20' -or $m.Contains('MMP_TLS_PFX') -or $m.Contains('MMP_DB_TRUST_CERT')) { throw 'settings map' }
if ((@($m.Keys)[0..3] -join ' ') -ne 'MMP_DB_SERVER MMP_HOST MMP_DB_CA_FILE MMP_MIGRATE_LOCK_MS') { throw 'the order of the file' }
# an installation that trusted any certificate, whose new settings name a CA (or nothing)
$script:MmpEnvFile = $f
[IO.File]::WriteAllText($f, "MMP_DB_SERVER=old.example`r`nMMP_DB_TRUST_CERT=1`r`nMMP_MIGRATE_LOCK_MS=1`r`n")
$e = Get-MmpDbEnv -SettingsMap $m
if ($e.MMP_DB_SERVER -ne 'db1.plant.example' -or $e.MMP_DB_TRUST_CERT -or $e.MMP_DB_CA_FILE -ne 'C:\certs\ca.pem' -or $e.MMP_MIGRATE_LOCK_MS -ne '20000' -or -not $e.ContainsKey('MMP_DB_TRUST_CERT')) { throw 'Get-MmpDbEnv from a settings map' }
$e = Get-MmpDbEnv 'new.example' 0 '' -DbCaFile 'C:\certs\ca.pem'
if ($e.MMP_DB_TRUST_CERT -or $e.MMP_DB_CA_FILE -ne 'C:\certs\ca.pem') { throw '-DbCaFile against an earlier trust setting' }
$e = Get-MmpDbEnv 'new.example' 0 ''
if ($e.MMP_DB_TRUST_CERT -ne '1') { throw 'without a choice the installation''s own setting holds' }
$threw = $false; try { [void](Get-MmpDbEnv 'new.example' 0 '' -TrustServerCert -DbCaFile 'x') } catch { $threw = $true }; if (-not $threw) { throw 'trust and a CA together' }
# which parameters may not stand beside the file
if ((Get-MmpSettingConflicts @{ Settings = 'x'; RunAs = 'a'; DbName = 'b'; Loopback = $true; GrantBatchLogon = $true }) -join ' ' -ne 'DbName Loopback') { throw 'conflicts' }
foreach ($p in $script:MmpSettingParams) { if (-not (Get-Command (Join-Path $PSScriptRoot '..\..\ops\install.ps1')).Parameters.ContainsKey($p)) { throw "install.ps1 has no -$p" } }
# a relative path is the one this PowerShell means, not .NET's current folder
$tmpDir = Split-Path $f -Parent
Push-Location $tmpDir
try { [Environment]::CurrentDirectory = $PSScriptRoot; if ((Get-MmpFullPath (Split-Path $f -Leaf)) -ne (Join-Path (Get-Location).ProviderPath (Split-Path $f -Leaf))) { throw 'relative path' } } finally { Pop-Location }
if (-not (Test-MmpInside (Join-Path $tmpDir 'A/b.env') (Join-Path $tmpDir 'a')) -or (Test-MmpInside (Join-Path $tmpDir 'ab.env') (Join-Path $tmpDir 'a'))) { throw 'Test-MmpInside' }
# where the health answers
foreach ($c in @(@{}, '127.0.0.1'), @(@{ MMP_HOST = '0.0.0.0' }, '127.0.0.1'), @(@{ MMP_HOST = '::' }, '127.0.0.1'), @(@{ MMP_HOST = 'localhost' }, '127.0.0.1'), @(@{ MMP_HOST = '::1' }, '[::1]'), @(@{ MMP_HOST = '192.0.2.20' }, '192.0.2.20'),
    @(@{ MMP_HOST = '192.0.2.20'; MMP_PLAIN_HTTP = '1'; MMP_PROXY = '192.0.2.10' }, $null), @(@{ MMP_HOST = '0.0.0.0'; MMP_PLAIN_HTTP = '1'; MMP_PROXY = '192.0.2.10' }, '127.0.0.1'), @(@{ MMP_TLS_PFX = 'C:\x.pfx' }, $null), @(@{ MMP_HOST = 'web.plant.example' }, $null)) {
  if ((Get-MmpHealthAddress $c[0]) -ne $c[1]) { throw "health address: $($c[0].Values -join ' ') -> $(Get-MmpHealthAddress $c[0])" }
}
# what the executable answered (played here: its output is what is read)
function Invoke-MmpExe([string]$ExePath, [string[]]$Arguments, [hashtable]$Env, [switch]$Capture) { return $script:answer }
$sha = Get-MmpSha256 $bytes
$script:answer = @{ exit = 0; out = @('settings: ok', "sha256: $sha") }
if (-not (Test-MmpSettingsFile 'x' 'y' $bytes).ok) { throw 'a file that was found right' }
$script:answer = @{ exit = 0; out = @('settings: ok', ('sha256: ' + ('0' * 64))) }
$r = Test-MmpSettingsFile 'x' 'y' $bytes; if ($r.ok -or ($r.codes -join ' ') -ne 'settings_changed') { throw 'other bytes than the ones checked' }
$script:answer = @{ exit = 5; out = @('settings: refused', "sha256: $sha", 'code: settings_invalid', 'problem: port_invalid MMP_PORT line 2', 'problem: port_invalid MMP_DB_PORT line 3', 'problem: path_not_full MMP_LOG_DIR line 4') }
$r = Test-MmpSettingsFile 'x' 'y' $bytes; if ($r.ok -or ($r.codes -join ' ') -ne 'port_invalid path_not_full') { throw "problems: $($r.codes -join ' ')" }
$script:answer = @{ exit = 5; out = @('settings: refused', "sha256: $sha", 'code: env_file_secret', 'problem: secret_name line 2') }
$r = Test-MmpSettingsFile 'x' 'y' $bytes; if ($r.ok -or ($r.codes -join ' ') -ne 'env_file_secret') { throw 'a secret in the file' }
$script:answer = @{ exit = 1; out = @('This program is blocked') }
$r = Test-MmpSettingsFile 'x' 'y' $bytes; if ($r.ok -or ($r.codes -join ' ') -ne 'settings_check_failed') { throw 'no answer is not a yes' }
$script:answer = @{ exit = 5; out = @('settings: refused', 'code: settings_invalid') }
$r = Test-MmpSettingsFile 'x' 'y' $bytes; if ($r.ok -or ($r.codes -join ' ') -ne 'settings_check_failed') { throw 'a refusal without a reason still has a code' }
# the SQL to hand to a DBA names what the file names; a file PowerShell's > wrote (UTF-16) is refused, not read as empty
$install = Join-Path $PSScriptRoot '..\..\ops\install.ps1'
[IO.File]::WriteAllText($f, "MMP_DB_SERVER=a`r`nMMP_DB_NAME=mmp_two`r`nMMP_DB_USER=two_app`r`n")
$sql = (& $install -PrintSql -Settings $f -InstallDir $tmpDir *>&1 | ForEach-Object { "$_" }) -join "`n"
if ($sql -notmatch 'CREATE DATABASE \[mmp_two\]' -or $sql -notmatch 'ADD MEMBER \[two_app\]') { throw "-PrintSql -Settings: $sql" }
[IO.File]::WriteAllText($f, 'MMP_DB_NAME=mmp_two', [Text.Encoding]::Unicode)
$threw = $false; try { & $install -PrintSql -Settings $f -InstallDir $tmpDir *>&1 | Out-Null } catch { $threw = $true }; if (-not $threw) { throw 'UTF-16 settings were read' }
Remove-Item -LiteralPath $f
'settings reader ok'
