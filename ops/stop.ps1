<#
.SYNOPSIS
  Stop MMP cleanly (S-27): ask the running process to stop through its run folder, wait until the process has exited.

.DESCRIPTION
  Stop-ScheduledTask kills the process at once (no clean shutdown). This script instead creates <RunDir>\stop.<run_id>,
  the id read from <RunDir>\run.<run_id>.json; MMP lets the collection cycle in progress finish its writes, cancels collections
  still in flight and exits with code 0, normally within a few seconds.
  -Disable first disables the task, so its one-minute watchdog trigger does not start MMP again (use it for upgrades
  and maintenance; Enable-ScheduledTask + Start-ScheduledTask afterwards). Without -Disable MMP comes back within a minute.
  If the process has not exited after -TimeoutSec, the task is stopped hard (Stop-ScheduledTask) and a warning is shown.
  Exit 0: stopped cleanly (MMP exited with 0 and recorded its stop), or it was not running. Exit 2: it had to be stopped hard
  (or exited with another code) - its stop is not recorded, so a migrate run right after it is refused until two cycles
  + 10 s have passed since its last heartbeat (upgrade.ps1 waits for that).

.EXAMPLE
  .\stop.ps1 -Disable
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'MMP',
  [string]$RunDir,   # (omitted: the installation's MMP_RUN_DIR setting, else C:\ProgramData\MMP\run)
  [string]$EnvFile,
  [int]$TimeoutSec = 60,
  [switch]$Disable
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RunDir) { $RunDir = Get-MmpSetting 'MMP_RUN_DIR' 'C:\ProgramData\MMP\run' $(if ($EnvFile) { $EnvFile } else { $script:MmpEnvFile }) }
if ($Disable) { Disable-ScheduledTask -TaskName $TaskName | Out-Null; Write-Host "task $TaskName disabled" }

# the running MMP process that wrote a run.<run_id>.json, or $null (pids are reused: same start time, give or take a minute).
# Each process writes its own file; normally there is one. If two are alive, the oldest (the one that holds the database) wins.
function Get-MmpRun {
  # the process belongs to the task's account: an administrator may not open it (no handle, no StartTime). Windows'
  # own process list (CIM) tells its creation time without opening it.
  $found = @()
  foreach ($f in Get-ChildItem -Path $RunDir -Filter 'run.*.json' -ErrorAction SilentlyContinue) {
    try { $r = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
    $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $([int]$r.pid)" -ErrorAction SilentlyContinue
    if (-not $p -or $p.Name -notmatch '^mmp') { continue }
    $t = $p.CreationDate.ToUniversalTime()
    if ([math]::Abs(($t - ([datetime]$r.started_utc).ToUniversalTime()).TotalMinutes) -le 1) { $found += @{ run = $r; pid = [int]$r.pid; at = $t } }
  }
  if (-not $found) { return $null }
  return ($found | Sort-Object { $_.at } | Select-Object -First 1)
}
# (asked of Windows' process list, not by opening the process: an open handle to a process that has ended keeps its
#  logon session - and with it the account's profile - loaded for as long as this PowerShell lives)
function Test-Alive([int]$ProcessId) { return [bool](Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue) }
# Stop-ScheduledTask returns before the process is gone (and its executable file free): wait for that
function Stop-Hard([int]$ProcessId) {
  Stop-ScheduledTask -TaskName $TaskName
  for ($i = 0; $i -lt 30 -and $ProcessId -and (Test-Alive $ProcessId); $i++) { Start-Sleep -Seconds 1 }
  for ($i = 0; $i -lt 30 -and (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running'; $i++) { Start-Sleep -Seconds 1 }
}
$found = Get-MmpRun
# the task may have just started MMP, before it wrote its run file: give it a few seconds, then stop the task hard
if (-not $found -and (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') {
  for ($i = 0; $i -lt 10 -and -not $found; $i++) { Start-Sleep -Seconds 1; $found = Get-MmpRun }
  if (-not $found) { Write-Warning "task $TaskName is running but MMP wrote no run file - stopping the task hard"; Stop-Hard 0; exit 2 }
}
if (-not $found) { Write-Host 'MMP is not running'; exit 0 }
$run = $found.run
New-Item -ItemType File -Force -Path (Join-Path $RunDir "stop.$($run.run_id)") | Out-Null
Write-Host "stop requested (run $($run.run_id), pid $($found.pid)); waiting up to $TimeoutSec s"
$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline -and (Test-Alive $found.pid)) { Start-Sleep -Milliseconds 500 }
if (-not (Test-Alive $found.pid)) {
  # a clean stop removes run.<run_id>.json (and records itself in the database); a crash or a kill leaves the file
  $clean = -not (Test-Path -LiteralPath (Join-Path $RunDir "run.$($run.run_id).json"))
  Write-Host "MMP stopped ($(if ($clean) { 'cleanly' } else { 'without a clean stop' }))"
  if ($clean) { exit 0 } else { exit 2 }
}
Write-Warning "MMP did not stop within $TimeoutSec s - stopping the task hard"
Stop-Hard $found.pid
exit 2
