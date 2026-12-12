# EMS v2

Agentless monitoring platform: HTTP and SQL collectors → Green/Amber/Red/Gray evaluation → boards, wall display, log-channel alerts.
Ships as **one executable** (Node.js single executable application with the web UI embedded) plus SQL migration scripts, backed by Microsoft SQL Server.

- Build: `npm ci && npm run build && npm run sea:win` → `dist/ems.exe`, `dist/THIRD_PARTY_LICENSES`
- Dev database (synthetic data only): `EMS_SA_PASSWORD=… docker compose up -d`
- Tests (1a: T-OPEN, T-BOUND, T-FAIL-T, T-FAIL-C, T-ISO, T-TIMER, T-DEDUP, T-SELF, T-RET, T-LIC, T-BUF, T-ADAPTER, plus the review reproduction tests): `EMS_SA_PASSWORD=… caffeinate -i npm test` (Node 24; `caffeinate -i` keeps a Mac awake) — DB tests skip without `EMS_SA_PASSWORD` and create their own databases (`ems_t_*`) and read-only logins (`ems_t_rd_<file>`, random password each run); T-SELF/T-TIMER use the `playwright-core` dev dependency and the Chromium it installs (`npx playwright-core install chromium`; `EMS_PLAYWRIGHT_CORE` / `EMS_CHROMIUM` override)
- Synthetic demo: `node tools/fake-target.js 18080` + `node tools/demo-setup.js`
- Operations (install, upgrade, rollback, credentials): [docs/operations.md](docs/operations.md)
- Windows Server service: `ops/install-task.ps1` (Task Scheduler — start at boot, restart if the process dies)
- Credentials are environment variables only. Nothing secret is stored in this repository or in the database.
- Dependencies: MIT, Apache-2.0, BSD-2/3-Clause, ISC only — the build fails otherwise.
- Node: 24, pinned in `.nvmrc` (CI and the executable use the same release; `npm test` stops on another major).
- CI (`.github/workflows/ci.yml`): tests on SQL Server with headless Chromium, license gate, migrations on a new install and on every earlier release point, Windows executable build and start check.
- Design decisions: [docs/adr/](docs/adr/) · before review: [docs/checklist.md](docs/checklist.md) · changes: [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE). Bundled third-party packages keep their own licenses (`dist/THIRD_PARTY_LICENSES`).
