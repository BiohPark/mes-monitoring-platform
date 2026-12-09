<#
.SYNOPSIS
  Stop EMS cleanly (S-27): ask the running process to stop through its run folder, wait until the process has exited.

.DESCRIPTION
  Stop-ScheduledTask kills the process at once (no clean shutdown). This script instead creates <RunDir>\stop.<run_id>,
  the id read from <RunDir>\run.json; EMS lets the collection cycle in progress finish its writes, cancels collections
  still in flight and exits with code 0, normally within a few seconds.
  -Disable first disables the task, so its one-minute watchdog trigger does not start EMS again (use it for upgrades
  and maintenance; Enable-ScheduledTask + Start-ScheduledTask afterwards). Without -Disable EMS comes back within a minute.
  If the process has not exited after -TimeoutSec, the task is stopped hard (Stop-ScheduledTask) and a warning is shown.

.EXAMPLE
  .\stop.ps1 -Disable
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'EMS',
  [string]$RunDir = $(if ($d = [Environment]::GetEnvironmentVariable('EMS_RUN_DIR', 'Machine')) { $d } else { 'C:\ProgramData\EMS\run' }),
  [int]$TimeoutSec = 60,
  [switch]$Disable
)
$ErrorActionPreference = 'Stop'
if ($Disable) { Disable-ScheduledTask -TaskName $TaskName | Out-Null; Write-Host "task $TaskName disabled" }

$runFile = Join-Path $RunDir 'run.json'
if (-not (Test-Path $runFile)) { Write-Host 'EMS is not running (no run.json)'; return }
$run = Get-Content $runFile -Raw | ConvertFrom-Json
$proc = Get-Process -Id $run.pid -ErrorAction SilentlyContinue
$started = $null; try { if ($proc) { $started = $proc.StartTime.ToUniversalTime() } } catch { $started = $null }
# the pid must still be the EMS process that wrote run.json (pids are reused): same start time, give or take a minute
if (-not $started -or [math]::Abs(($started - ([datetime]$run.started_utc).ToUniversalTime()).TotalMinutes) -gt 1) {
  Write-Host 'EMS is not running (run.json is from an earlier process)'; return
}
New-Item -ItemType File -Force -Path (Join-Path $RunDir "stop.$($run.run_id)") | Out-Null
Write-Host "stop requested (run $($run.run_id), pid $($run.pid)); waiting up to $TimeoutSec s"
if ($proc.WaitForExit($TimeoutSec * 1000)) { Write-Host "EMS stopped (exit code $($proc.ExitCode))"; return }
Write-Warning "EMS did not stop within $TimeoutSec s — stopping the task hard"
Stop-ScheduledTask -TaskName $TaskName
