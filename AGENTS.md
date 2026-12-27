# AGENTS.md — working on MMP

For coding agents and human contributors alike. Read this before changing anything. What the product is: [README.md](README.md).
How a site runs it: [docs/operations.md](docs/operations.md), [docs/site-guide.md](docs/site-guide.md).

## Rules that are not negotiable

1. **The repository is public; sites are private.** Never put a real host name, address, account, database name,
   company or person's name, screenshot or secret into a file, a test, a commit message or an example. Examples use
   `*.example`, `plant.example`, `db1`, `SVR\mmp-svc`. Data in tests and fixtures is synthetic.
2. **No secrets anywhere.** Not in code, fixtures, logs, error messages, the database or the audit log. Configuration
   refers to secrets by the *name* of a variable (`*_env`, prefix `MMP_SRC_` for collectors). Do not read, print or
   copy a developer's local secrets file; tests get `MMP_SA_PASSWORD` from the environment.
3. **Logs and share texts carry codes, not messages.** `log({ event, code, … })` with our own event names and reason
   codes; never `e.message`, a path, a URL or a name. Anything that can leave a site (diagnostics share text, the
   scripts' share block) is built from allow-lists — add to the list, do not loosen the filter.
4. **Unknown is Gray.** What MMP could not find out — no data, stale data, a failure of the collection itself
   (`collector_fail`) — never becomes Green or Red. A failure the *target* reported (`target_fail`: an HTTP 5xx, a refused
   connection; `failure_class_map` decides which is which) counts toward Amber / Red like a bad value. A change that
   moves a reason from one class to the other, or turns a failure into a number, needs a reason and a test.
5. **History is append-only.** `state_transition` and `audit_log` cannot be updated or deleted by the runtime login
   (`db/grants.sql` denies it). Admin changes disable, they do not delete, and each one writes an audit row in the same
   transaction.
6. **Dependencies**: only MIT, Apache-2.0, BSD-2/3-Clause, ISC — the build fails otherwise. Do not add one without need;
   never one with a native module (it must run inside a single executable).
7. **Ask the owner first**: tags, releases, force pushes, history rewrites, repository settings, publishing a binary,
   anything that sends site data anywhere.

## Map

```
src/server/
  main.js            entry; CLI modes (--migrate-only, --diagnose[--out], --backup, --restore-check, --schema-status, --version, --check-settings, --check-directory,
                     --config-preview / --config-apply / --config-export);
                     start refusals and exit codes; shutdown
  db.js              connection, migrations runner, schema check, app locks, runtime privilege checks
  engine.js          the collection cycle: load config, run due sources, judge, write (one transaction per signal),
                     outage buffer, heartbeat, platform's own signals
  rag.js             pure: sample + policy + previous state -> next state
  alerts.js outbox.js alertlog.js    alert life cycle, notification queue, the rotated alert file
  maintenance.js maint-view.js       maintenance windows: evaluation (pure) and the read model
  services.js        pure: which business services a signal counts for, which sample of a collection is a signal's, what a service is
                     judged to be from its signals (docs/adr/011)
                     (services.js, maintenance.js and rag.js are bundled into the web too: no `require` of anything in them)
  retention.js       hourly rollup, finalize, purge (the other storage writer)
  api.js             Fastify routes: sessions, summary, services, systems, boards, signals, alerts, admin CRUD (ENTITIES), audit
  summary.js         the present: one reading of every signal, and the overview, a service, a system and the wall's summary made from it (GET /signals makes its own)
  reads.js           read contract: series, states, alert lists, monthly report
  collectors/        index.js (registry), http.js, sql.js, dest.js (where HTTP may go), creds.js (MMP_SRC_ only)
  classify.js reasons.js             failure classes; the list of reason codes that may be repeated outward
  diagnostics.js diag-rules.js hostcheck.js perf.js    remote-support diagnostics and the site check
  envfile.js         the installation's settings file (mmp.env): parser, where it is found, precedence
  settingscheck.js   a prepared settings file: is it one an installation can be made from (pure; --check-settings, install.ps1 -Settings)
  ldap.js            sign-in with the directory's password: one verified bind, sent at most once (docs/adr/010)
  secrets.js tlsconf.js auth.js loginlimit.js redact.js    DPAPI secrets file, PFX, scrypt, throttling, masking
  bundle.js configcli.js    configuration bundles: shape, placeholders, the import through the forms' row write; its CLI client
  backup.js          copy-only backup, restore check into a throwaway copy
  settings.js        the settings' limits, defaults and rules (pure): what may be saved, how a stored value is read
  presets.js         boards and SQL presets created on first start
  control.js logger.js gate.js assets.js build-info.js
src/web/             React (esbuild, hash router). strings.js = every Korean text. *.mjs = pure logic with node tests;
                     what the server decides as well is imported from the server's pure module, never written twice.
                     services.jsx = overview, service, system; evidence.mjs = the sentences on them (why, since when, whom to tell);
                     stale.mjs = whether what is on the screen is still the present
db/migrations/       NNN_name.sql, applied in order inside one transaction; db/grants.sql re-applied on every migrate
ops/                 Windows PowerShell 5.1 scripts (install, upgrade, rollback, backup, stop, secrets, trial kit); common.ps1
build/               build.mjs (bundle), sea.mjs (single executable), release.mjs (release folder), licenses.mjs (gate)
test/                node --test; helpers.js (fresh database per file), browser.js (Playwright Chromium), plant.js (a synthetic plant for the overview's tests)
.github/             workflows/ci.yml: tests, license gate, migration paths, Windows executable, Windows install/upgrade end to end
tools/               fake-target.js, demo-setup.js (synthetic demo)
examples/            demo.mmp.json + demo.values.json: a synthetic configuration bundle (the only values file that may be tracked);
                     trial.mmp.json: what the trial kit imports; mmp.env.example: the settings file to fill in (explains every setting)
docs/                operations.md (reference), site-guide.md, adr/, storage-gate.md, checklist.md
```

## Commands

```sh
npm ci
npm run build                               # dist/server.cjs, dist/web, license gate
export MMP_SA_PASSWORD=…; docker compose up -d   # development SQL Server on 127.0.0.1:14330 (MMP_TEST_DB_HOST/_PORT override)
node --test test/t-chart.test.js            # one file (any test/*.test.js)
npm test                                    # everything; must end with fail 0 AND skipped 0
npm run sea:win && npm run release:win      # mmp.exe and dist/release/ (sea:mac / release:mac on macOS)
```

- Node 24 only (`.nvmrc`). Each database test file creates and migrates its own database `mmp_t_<name>`.
- Tests that start the real server use `dist/server.cjs`: they rebuild it when `src/` is newer (`ensureBuilt()`).
- Without `MMP_SA_PASSWORD` the database tests **skip** — that is a failed run, not a pass. CI refuses skips.
- Running the whole suite many times in a row can exhaust the development container's memory; restart it.
- No `--test-force-exit`: a leaked timer, socket or pool must hang the run and be fixed.

## How things must be done

**Writes and locks.** Application locks order the writing:
- `mmp_storage_writer` — taken first by every writer of *storage* rows (samples, buckets, states, transitions, and the
  alerts the engine opens and closes): the engine's per-signal transaction (`inTx` in `engine.js`) and the retention
  jobs. Inside it, the lock rules of [docs/storage-gate.md](docs/storage-gate.md) apply (bucket row before samples,
  seek-only joins, no `HOLDLOCK`).
- `mmp_admin_save` — taken by admin saves (`notMyTurn` in `api.js`: the lock, and the database still ours under it) and
  by the start, which puts the platform's own rows right. A save that changes a source, a signal, a service's link to a system or a maintenance window takes the storage-writer lock *after* it — never the other way round (the engine asks again under that lock whether a signal is held: `holdNow` in `engine.js`) — and, when the change alters what the numbers mean
  (source type or configuration, a signal's target, metric or source), bumps `config_version` so results of the old
  meaning are not stored under the new one.
- What people do to an alert (acknowledge, take, note — `alerts.js`, called from `api.js`) is its own short transaction
  on the alert's row with its audit row, without the storage-writer lock; the engine's transaction re-reads the row.
- `mmp_migrate` (shared by a running platform, exclusive for a migration) and `mmp_instance` (one platform per
  database) are held for the process's life; see `db.js`.
Do not add a new kind of storage write to the API; if you must touch these paths, read `engine.js`'s `inTx` and the
save loop in `api.js` first and keep the order admin → storage.

**Schema changes.** A change is a new file `db/migrations/NNN_what.sql` (batches split on `GO`), plus the grants for
any new table in `db/grants.sql` (the runtime starts only with exactly the grants it needs — `runtimeObjectAccess` in
`db.js` compares what the login has with what `grants.sql` says, table by table), plus the migration-path CI. Files listed in `db/migrations/FROZEN.json` can never change again;
**until the pilot candidate the list is empty and `001_init.sql` may still be edited** — when you do, say in the
CHANGELOG that trial databases must be recreated. The site never edits the schema by hand and adds no tables or
triggers of its own to the MMP database.

**Recipes** (each lists everything that has to move together):
- *A collector type*: `src/server/collectors/<type>.js` (validate, `readOnly`, collect) → register in `index.js` →
  failure reasons in `failure_class_map` (migration) and `reasons.js` → form fields in `src/web/forms.js` +
  `strings.js` → contract test (`t-contract`, `t-adapter`) → operations.md.
- *An admin entity or field*: `ENTITIES` in `api.js` (cols, check) → migration + `grants.sql` → the route in
  `test/t-role.test.js`'s table (every route is listed with who may call it) → a new tab also in `ADMIN_TABS`
  (`src/web/pages.jsx`) and `TABS` (`src/web/changes.mjs`, the change history's links) → form + strings.
- *A reason why a service is not Green*: `REASONS` and `judge` in `services.js` → its sentence (`ev.v.`, `ev.do.` in `strings.js`, `evidence.mjs`) →
  the table in docs/adr/011 and operations.md ("Overview, service and system pages") → `t-judge`, `t-evidence`.
- *An API route*: add it to `t-role`'s table; a `GET` changes no application data and writes no audit row (session
  bookkeeping — renewal, expiry — is the one exception);
  every change request is JSON + same-origin; wall accounts get only what their boards show (`forWall`).
- *An admin entity that should travel in a configuration bundle*: its fields and natural key in `bundle.js` (`FIELDS`,
  `PLACE`, `run`, `exportAll`) — the import calls the entity's own `writeRow`, so the checks stay in one place.
- *A board widget*: `WIDGETS` and the board check in `api.js` → wall projection → `src/web/board.jsx` → strings.
- *A log event or reason code*: our own snake_case word; if it must appear in diagnostics or a share block, add it to
  `reasons.js` (`REASONS` / `EVENT_WORDS`) or `ops/common.ps1` (`$script:MmpCodes`); a new *start refusal* also to
  `$script:MmpRefusals` there (or the scripts wait for a `ready` that never comes) and to operations.md's table; a new
  field of an event that may be shared to `SAFE_EVENT_KEYS` in `diagnostics.js`.
- *A setting*: `LIMITS` and `FALLBACK` in `settings.js` (and `CONFIRM_DECREASE` when lowering it takes something away: then also
  `lowering` in `retention.js`), seed in the migration, `SAFE_SETTINGS` if it may be shared, its words in `strings.js`
  (`set.<key>`, `set.h.`, `set.w.`, `set.u.`) and its place in `src/web/settings.jsx`, operations.md.
- *An environment variable*: take it from the `env` object the caller passes (`process.env` only as a parameter's
  default) — `main.js` passes the environment with the secrets file laid over it, and a direct `process.env` read
  would miss that. Name it `MMP_…`, document it in operations.md ("Settings and secrets"), add a *setting* to `SETTINGS` in `envfile.js` (the names the
  settings file takes — never a secret), a line in `examples/mmp.env.example` and its rule in `settingscheck.js`, list it in `ENV_NAMES` (`diagnostics.js`); if
  its value names the site (a host, an account, a path) add it to `siteValues` in `main.js` so a diagnostics file masks
  it; if it is a secret that may live in the secrets file, to `ALLOWED` in `secrets.js` and `ops/set-secret.ps1`.

**Web.** Every user-visible text lives in `src/web/strings.js` (Korean); components take `t('key')`. State is in the
URL hash where a reload should keep it. Color is never the only signal (text + pattern). Timers and fetches are
released on unmount — `t-timer` counts them.

**Ops scripts.** Windows PowerShell 5.1, **ASCII only** (a test enforces it: a non-ASCII character can break parsing
on a machine with another code page). No modules beyond what ships with Windows. Passwords are typed or passed as
`SecureString` / `PSCredential`, never on a command line. A script changes nothing it does not say; every step checks
before it acts so a re-run is safe. The scripts an operator reports from (`verify-release`, `install`, `upgrade`,
`rollback`, `backup`, `restore-check`) end with a share block built from the fixed lists in `common.ps1`.

**The earlier name.** The product was renamed; `test/t-name.test.js` fails on its old three-letter name anywhere in a
tracked path or text — also inside a new identifier that merely contains those letters in a row (the test names the
few ordinary words and camelCase joins it lets through; add yours there only if it is truly unrelated).

**Tests.** A fix comes with a test that fails without it — revert the fix once and watch it fail. Prefer the real
database and the real server process over mocks. Go through [docs/checklist.md](docs/checklist.md) before asking for
review: each row is a kind of defect that review has already found here.

**Style.** Comments say *why* (the constraint, the incident), not what the line does. English in code, comments, logs,
documents; Korean only in `strings.js`. One line in `CHANGELOG.md` per bundle, including what an installed site must
do differently. Commit subject: `<bundle>: <what changed>`.

## What "done" means here

`npm run build` and `npm test` green with 0 skipped; the docs say what the code does (operations.md is the
reference — a new flag, variable, exit code or script is documented there); CHANGELOG updated; nothing private added.
The Windows end-to-end job runs only on `main`; a change to `ops/` or `main.js`'s CLI is not proven until it is green.
