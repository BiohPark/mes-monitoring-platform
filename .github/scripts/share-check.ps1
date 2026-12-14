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
Remove-Item -LiteralPath $f
'settings reader ok'
