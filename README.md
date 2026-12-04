# EMS v2

Agentless monitoring platform: HTTP and SQL collectors → Green/Amber/Red/Gray evaluation → boards, wall display, log-channel alerts.
Ships as **one executable** (Node.js single executable application with the web UI embedded) plus SQL migration scripts, backed by Microsoft SQL Server.

- Build: `npm ci && npm run build && npm run sea:win` → `dist/ems.exe`, `dist/THIRD_PARTY_LICENSES`
- Dev database (synthetic data only): `EMS_SA_PASSWORD=… docker compose up -d`
- Windows Server service: `ops/install-task.ps1` (Task Scheduler — start at boot, restart if the process dies)
- Credentials are environment variables only. Nothing secret is stored in this repository or in the database.
- Dependencies: MIT, Apache-2.0, BSD-2/3-Clause, ISC only — the build fails otherwise.
