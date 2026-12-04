# 002 Started by Windows Task Scheduler, not a Windows service

- Status: accepted · 2026-12-04 (decided in T0, recorded afterwards)

## Context
The platform must start at boot and come back if the process dies, on a server where installing extra tools needs approval.

## Decision
`ops/install-task.ps1` registers a scheduled task that runs `ems.exe` at boot under a service account and re-checks every minute, so a killed process is back within about a minute. Credentials are machine environment variables, typed in, never written into the task definition.

## Alternatives
- A Windows service: needs a service wrapper (third-party binary such as a service manager) or native service code inside the exe.
- A manually started console: does not survive reboots.

## Consequences
- Up to about one minute of downtime after a crash; the heartbeat gap and `restart_count` make it visible (T-SELF).
- `-DryRun` prints the task XML so the change can be reviewed before it is made.

## Revisit when
- Real-server tests (Track B) show the task does not restart reliably, or the operator needs service-style recovery options.
