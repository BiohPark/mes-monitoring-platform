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
