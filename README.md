# MMP — MES Monitoring Platform

Agentless monitoring for the servers behind a plant's systems, built for an isolated network: **one executable**
(`mmp.exe`, the web UI inside it) and **one SQL Server database**. Nothing is installed on the monitored servers. MMP
asks them — an HTTP health URL, a read-only SQL query — every few seconds, turns the answers into
Green / Amber / Red / Gray, and shows who needs to look at what: a summary, an alert queue for the shift, charts,
maintenance windows, a monthly report on paper, and a wall screen.

> **Status: before the pilot.** Installations so far are trial installations; the schema may still change without an
> upgrade path until the pilot candidate ([CHANGELOG](CHANGELOG.md)). The UI is Korean; code, logs and documents are
> English. The repository holds synthetic data only.

## What it does

| | |
|---|---|
| **Collect** | `http_check` (status, response time, values from a JSON body) and `sql_scan` (one read-only query → numbers). Each source runs on its own interval, isolated from the others, with time, row and byte limits. HTTP collection connects only to addresses on an allow-list; SQL collection connects to the server its source names, with a read-only login. |
| **Judge** | A policy per signal: direction, Amber and Red thresholds, how many samples in a row. What MMP could not find out — no data, stale data, a failure of the collection itself — is **Gray (unknown)**, never Green and never Red; a failure the target itself reported (an HTTP 5xx, a refused connection) counts toward Amber / Red like a bad value. |
| **Alert** | Red opens an alert, and so does a signal nothing could be found out about for too long (「확인 불가」, 15 minutes unless changed); acknowledge, take, note, hand over at shift change; an acknowledgement expires. Notifications go to a rotated alert file through an outbox (at least once). |
| **Keep** | Raw samples 30 days, hourly summaries 2 years (settings), state transitions, alerts and an append-only audit log for good. Collection continues through a database outage and is written afterwards with its real times. |
| **Show** | The business services, the worst first: which one, why, since when and whom to call; from there its systems and signals. Boards by kind with a one-line verdict, signal list and detail charts (1 h – 30 d, fixed windows), alert console, maintenance (planned and quick), monthly availability report (prints on A4), wall rotation that says when it is stale. |
| **Configure** | By the admin screens, or by a *configuration bundle*: a JSON file with placeholders, prepared anywhere, plus a values file that exists only at the site; preview first, then apply exactly that plan. |
| **Operate** | Roles `admin` / `operator` / `viewer` / `wall`; HTTPS from a PFX; settings in one file (`mmp.env`), secrets in a DPAPI file — never in the database; diagnostics that can be shared without site names; install, upgrade, rollback, backup and restore-check scripts. |

Deliberately absent: agents on targets, auto-discovery, e-mail / messenger channels (the alert file is the interface),
dashboards beyond the built-in widgets, multi-site federation, any cloud dependency.

## How it fits together

```
 targets (not touched)            mmp.exe (Windows scheduled task, ordinary account)            people
 ┌──────────────┐  HTTP / SQL   ┌────────────────────────────────────────────────────┐   HTTPS  ┌──────────────┐
 │ web / WAS    │◄──────────────│ collectors ─► engine (judge, alerts, maintenance)  │◄─────────│ browser      │
 │ SQL Server   │               │      │                 │ one writer                │          │ wall screen  │
 │ app health   │               │      ▼                 ▼                           │          └──────────────┘
 └──────────────┘               │ outbox ─► alerts.log   SQL Server (storage) ◄── API + embedded React UI      │
                                └────────────────────────────────────────────────────┘
```

The model, in the order you configure it:

| Thing | Is |
|---|---|
| **target** | what is watched (a server, a system) — a name, no address |
| **service** | a business service: what stops when something fails. It runs on targets; a target can be part of several services |
| **source** | one way of asking: type, address, interval, timeout; credentials only as *names* of variables (`MMP_SRC_…`) |
| **signal** | one number from a source, for a target, in a category (`web_was`, `os`, `db`, `app`); where a query answers a row per drive or line, also which row. It counts for every service its target is part of, or for the one it names |
| **policy** | when that number is Amber or Red |
| **state / alert** | what the engine derives; never edited by hand |
| **board / wall** | which widgets a page shows; a wall account rotates its boards |
| **maintenance window** | when a signal is shown as "under maintenance" instead of alerting (collection and recording continue) |

## Try it (development, synthetic data)

Needs Node 24 (`.nvmrc`), Docker for the development SQL Server, and for the browser tests a Chromium
(`npx playwright-core install chromium`).

```sh
npm ci
export MMP_SA_PASSWORD='<a strong password of your own>'       # never stored in the repository
docker compose up -d                                           # SQL Server 2022 on 127.0.0.1:14330
npm run build                                                  # dist/server.cjs + dist/web
npm test                                                       # node --test; database tests need MMP_SA_PASSWORD
```

A running instance with a fake target (four terminals' worth; every password is one you make up):

```sh
# 1. an empty database "mmp", a schema owner and a runtime login: the two blocks of T-SQL in docs/operations.md (Install),
#    run as sa against 127.0.0.1,14330
export MMP_DB_SERVER=127.0.0.1 MMP_DB_PORT=14330 MMP_DB_NAME=mmp MMP_DB_TRUST_CERT=1
# 2. schema, grants and the first administrator (then block 2: the runtime user into mmp_runtime)
MMP_MIGRATE_USER=mmp_schema MMP_MIGRATE_PASSWORD=… MMP_ADMIN_PASSWORD='<12+ characters>' node dist/server.cjs --migrate-only
# 3. the platform, with the collectors' reader credentials by name
MMP_DB_USER=mmp_app MMP_DB_PASSWORD=… MMP_SRC_READER_USER=<a read-only login> MMP_SRC_READER_PASSWORD=… node dist/server.cjs
# 4. a fake target, and six synthetic signals (one deliberately without a source) from the example bundle
node tools/fake-target.js 18080
MMP_ADMIN_PASSWORD='<the same>' node dist/server.cjs --config-preview examples/demo.mmp.json --values examples/demo.values.json
MMP_ADMIN_PASSWORD='<the same>' node dist/server.cjs --config-apply examples/demo.mmp.json --values examples/demo.values.json --plan <the fingerprint the preview printed>
```
Open `http://127.0.0.1:8480/` and sign in as `admin`.

Single executable and release folder: `npm run sea:win` (or `sea:mac`) and `npm run release:win` →
`dist/release/` with `mmp.exe`, the `ops\` scripts, `SHA256SUMS`, an SBOM and the documents.

## Install at a site

Tested by CI on Windows Server 2025 with SQL Server 2022 Express (install, kill and restart, backup, upgrade,
rollback); Windows 10/11 and older server versions are expected to work and are not tested here. Express was
measured at 500 signals × 30 s (a development measurement, not a production acceptance); about 1 000 signals at
30 s is a projection from that
([docs/storage-gate.md](docs/storage-gate.md)). From the extracted release folder, in an elevated Windows PowerShell:

```powershell
.\ops\verify-release.ps1                    # every file against SHA256SUMS
.\ops\install.ps1 -PrintSql                 # the two blocks of T-SQL the DBA runs
.\ops\install.ps1 -DbServer <host> -RunAs <account> -PfxPath <file> -SecretsFile C:\ProgramData\MMP\secrets\secrets.bin
```

Step by step, with what each step prints and what a failure code means: **[docs/site-guide.md](docs/site-guide.md)**.
The install, upgrade, rollback, backup and verify scripts end with a *share block* — codes only, the one output meant
to leave the site.

## Security posture, in short

- Three database logins: a schema owner used only to migrate, a runtime login that is a member of one role and is
  **refused if it has more**, read-only logins for collectors. History tables cannot be updated or deleted by the runtime.
- SQL collectors run one `SELECT` with a read-only login; HTTP collectors send `GET` or `HEAD` and nothing else, and
  connect only where the allow-list permits; no collector can name the platform's own secrets.
- HTTPS inside the executable; plain HTTP only on loopback or for one named reverse proxy.
- Sessions in the database, login throttling, same-origin checks on every change, every admin change audited.
- The build fails on a dependency outside MIT / Apache-2.0 / BSD / ISC; the release carries an SBOM and checksums.
  The executable is not code-signed.

## Documents

| | |
|---|---|
| [docs/site-guide.md](docs/site-guide.md) | bring a release into a site, install, first configuration — for a person or an agent, step by step |
| [docs/trial-checklist.md](docs/trial-checklist.md) | a first look on one PC with synthetic data only: `ops\trial.ps1` installs, makes an alert on purpose, checks, and removes everything again |
| [docs/operations.md](docs/operations.md) | the reference: every setting, exit code, script and procedure |
| [AGENTS.md](AGENTS.md) | for coding agents and contributors: map of the code, commands, rules, recipes |
| [docs/adr/](docs/adr/) | why it is built this way (single executable, Task Scheduler, pure-JS driver, Gray, retention, …) |
| [docs/storage-gate.md](docs/storage-gate.md) | the measurement that sized the storage design, and the lock rules it left |
| [docs/checklist.md](docs/checklist.md) | the self-review list: kinds of defect reviews have found before |
| [CHANGELOG.md](CHANGELOG.md) | what changed, bundle by bundle |

## License

[MIT](LICENSE). Bundled third-party packages keep their own licenses (`THIRD_PARTY_LICENSES` in every build).
