# B6: the share block lets only the fixed lists through (a code-shaped host or account name becomes "other")
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\ops\common.ps1')
$s = New-EmsShare 'install'
Set-EmsShareVersion $s '0.1.0+832ff2386d5d'
Add-EmsStep $s 'verify' 'ok'
Add-EmsStep $s 'task' 'fail' 'batch_logon_denied'
Add-EmsStep $s 'plantpc01' 'fail' 'plantpc01'
Add-EmsStep $s 'ready' 'fail' 'ems_svc'
Add-EmsStep $s 'migrate' 'fail' 'exit_3'
Add-EmsStep $s 'health' 'warn' 'http_503'
Add-EmsStep $s 'copy' 'maybe' 'exit_31337'
$want = @('step verify ok', 'step task fail batch_logon_denied', 'step other fail other', 'step ready fail other', 'step migrate fail exit_3', 'step health warn http_503', 'step copy other other')
if (($s.lines -join '|') -ne ($want -join '|')) { throw "share lines: $($s.lines -join ' | ')" }
$v = New-EmsShare 'x'; Set-EmsShareVersion $v 'plantpc01'; if ($v.version -ne 'other') { throw 'version filter' }
'share filter ok'
