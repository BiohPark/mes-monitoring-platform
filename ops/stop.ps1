<#
.SYNOPSIS
  Stop EMS cleanly (S-27): ask the running process to stop through its run folder, wait until the process has exited.

.DESCRIPTION
  Stop-ScheduledTask kills the process at once (no clean shutdown). This script instead creates <RunDir>\stop.<run_id>,
  the id read from <RunDir>\run.<run_id>.json; EMS lets the collection cycle in progress finish its writes, cancels collections
  still in flight and exits with code 0, normally within a few seconds.
  -Disable first disables the task, so its one-minute watchdog trigger does not start EMS again (use it for upgrades
  and maintenance; Enable-ScheduledTask + Start-ScheduledTask afterwards). Without -Disable EMS comes back within a minute.
  If the process has not exited after -TimeoutSec, the task is stopped hard (Stop-ScheduledTask) and a warning is shown.
  Exit 0: stopped cleanly (EMS exited with 0 and recorded its stop), or it was not running. Exit 2: it had to be stopped hard
  (or exited with another code) — its stop is not recorded, so a migrate run right after it is refused until two cycles
  + 10 s have passed since its last heartbeat (upgrade.ps1 waits for that).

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

# the running EMS process that wrote a run.<run_id>.json, or $null (pids are reused: same start time, give or take a minute).
# Each process writes its own file; normally there is one. If two are alive, the oldest (the one that holds the database) wins.
function Get-EmsRun {
  $found = @()
  foreach ($f in Get-ChildItem -Path $RunDir -Filter 'run.*.json' -ErrorAction SilentlyContinue) {
    try { $r = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
    $p = Get-Process -Id $r.pid -ErrorAction SilentlyContinue
    $t = $null; try { if ($p) { $t = $p.StartTime.ToUniversalTime() } } catch { $t = $null }
    if ($t -and [math]::Abs(($t - ([datetime]$r.started_utc).ToUniversalTime()).TotalMinutes) -le 1) { $found += @{ run = $r; proc = $p; at = $t } }
  }
  if (-not $found) { return $null }
  return ($found | Sort-Object { $_.at } | Select-Object -First 1)
}
$found = Get-EmsRun
# the task may have just started EMS, before it wrote its run file: give it a few seconds, then stop the task hard
if (-not $found -and (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') {
  for ($i = 0; $i -lt 10 -and -not $found; $i++) { Start-Sleep -Seconds 1; $found = Get-EmsRun }
  if (-not $found) { Write-Warning "task $TaskName is running but EMS wrote no run file — stopping the task hard"; Stop-ScheduledTask -TaskName $TaskName; exit 2 }
}
if (-not $found) { Write-Host 'EMS is not running'; exit 0 }
$run = $found.run; $proc = $found.proc
New-Item -ItemType File -Force -Path (Join-Path $RunDir "stop.$($run.run_id)") | Out-Null
Write-Host "stop requested (run $($run.run_id), pid $($run.pid)); waiting up to $TimeoutSec s"
if ($proc.WaitForExit($TimeoutSec * 1000)) {
  # (the exit code is readable because the handle was opened while the process ran; unknown counts as not clean)
  # when it cannot be read, the run file says it: a clean stop removes run.<run_id>.json, a crash or a kill leaves it
  $code = $null; try { $code = $proc.ExitCode } catch { $code = $null }
  $clean = if ($null -ne $code) { $code -eq 0 } else { -not (Test-Path -LiteralPath (Join-Path $RunDir "run.$($run.run_id).json")) }
  Write-Host "EMS stopped (exit code $(if ($null -ne $code) { $code } else { 'unknown' }))"
  if ($clean) { exit 0 } else { exit 2 }
}
Write-Warning "EMS did not stop within $TimeoutSec s — stopping the task hard"
Stop-ScheduledTask -TaskName $TaskName
exit 2
