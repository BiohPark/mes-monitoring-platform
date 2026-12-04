# EMS v2

Agentless monitoring platform: HTTP and SQL collectors → Green/Amber/Red/Gray evaluation → boards, wall display, log-channel alerts.
Ships as **one executable** (Node.js single executable application with the web UI embedded) plus SQL migration scripts, backed by Microsoft SQL Server.

- Build: `npm ci && npm run build && npm run sea:win` → `dist/ems.exe`, `dist/THIRD_PARTY_LICENSES`
- Dev database (synthetic data only): `EMS_SA_PASSWORD=… docker compose up -d`
- Tests (1a: T-OPEN, T-BOUND, T-FAIL-T, T-FAIL-C, T-ISO, T-TIMER, T-DEDUP, T-SELF, T-RET, T-LIC, plus the review reproduction tests): `EMS_SA_PASSWORD=… npm test` (Node 24) — DB tests skip without `EMS_SA_PASSWORD` and create their own databases (`ems_t_*`) and read-only logins (`ems_t_rd_<file>`, random password each run); T-SELF/T-TIMER need playwright-core and Chromium (`EMS_PLAYWRIGHT_CORE`, `EMS_CHROMIUM`)
- Synthetic demo: `node tools/fake-target.js 18080` + `node tools/demo-setup.js`
- Operations (install, upgrade, rollback, credentials): [docs/operations.md](docs/operations.md)
- Windows Server service: `ops/install-task.ps1` (Task Scheduler — start at boot, restart if the process dies)
- Credentials are environment variables only. Nothing secret is stored in this repository or in the database.
- Dependencies: MIT, Apache-2.0, BSD-2/3-Clause, ISC only — the build fails otherwise.
