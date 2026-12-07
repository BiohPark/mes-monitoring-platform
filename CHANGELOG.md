# Changelog

One line per batch: what changed · migrations · API.

## Known issues (1a, being fixed)
- An upgrade to migration 002 on a database where raw samples were already partly deleted can overwrite a correct hourly summary with one computed from the remaining raw rows only.
- Raw deletion trusts the roll-up time marks; a sample that becomes visible late with an earlier write time can be deleted before it is in any hourly summary.
- A collection started before a signal's target or metric changed can still count toward the new target's consecutive count (false Red possible).

## Unreleased
- **P-1 storage admission gate** — rollup-v2 storage tables at plan size fit SQL Server Express (3.0 of 8 GB, no late ingest, timeout or deadlock, 19 of 19 checks); enough to keep building on Express, re-measured on the target server with the product write path before release (`docs/storage-gate.md`, with the lock rules P-3 must keep) · migrations: none (candidate `db/next/001_init.sql`, not loaded yet) · API: no change
- **P-6 SQL value size** — a `varchar(max)`/`text` value is measured in the bytes the server keeps: ASCII 1 byte a character, other text re-encoded in the column's code page (asked from the server); `varchar(n)` is never treated as cut; `iconv-lite` 0.7.3 (MIT, already bundled through `mssql`) is a direct dependency · migrations: none · API: no change
- **Browser tests** — `playwright-core` 1.63.0 is a dev dependency (Apache-2.0, not bundled); Chromium comes from `npx playwright-core install chromium` · migrations: none · API: no change
- **License** — MIT (`LICENSE`, `package.json`) · migrations: none · API: no change
- **B1 repository setup** — CI (tests on SQL Server, license gate, migration paths, Windows executable), Dependabot, Node 24 pin, ADRs 001–009, self-review checklist · migrations: none · API: no change
- **1a re-review fixes** — cut SQL values become 모름 (`sql_value_truncated`), raw deletion follows the roll-up marks, settings checked with the stored key, signal key change restarts the state, non-finite HTTP numbers are parse failures, maintenance never overlaps · migrations: 001 restored to its released text, **002** added (`ingested_utc`, `resolved_reason`, `eval_key`, progress settings, three reason codes) · API: settings responses use the stored key
- **1a review fixes** — roll-up progress and late samples, each collector result evaluated once, roles read on every request, HTTP failure classes, `EMS_SRC_` credential scope, disabled targets stop, one transaction per signal and per admin change · migrations: 001 (before release) · API: limits on retention settings, `auth` references for HTTP sources
- **1a** — HTTP and SQL collectors, RAG engine, alerts, retention, API, boards and wall display, the ten acceptance tests · migrations: **001** · API: `/api/v1` first version
- **T0** — single-executable feasibility: Fastify + mssql + embedded web assets + scrypt, SEA build, license gate on every build path, Task Scheduler script · migrations: none · API: none
