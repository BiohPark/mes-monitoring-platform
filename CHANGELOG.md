# Changelog

One line per batch: what changed · migrations · API.

## Unreleased
- **B1 repository setup** — CI (tests on SQL Server, license gate, migration paths, Windows executable), Dependabot, Node 24 pin, ADRs 001–009, self-review checklist · migrations: none · API: no change
- **1a re-review fixes** — cut SQL values become 모름 (`sql_value_truncated`), raw deletion follows the roll-up marks, settings checked with the stored key, signal key change restarts the state, non-finite HTTP numbers are parse failures, maintenance never overlaps · migrations: 001 restored to its released text, **002** added (`ingested_utc`, `resolved_reason`, `eval_key`, progress settings, three reason codes) · API: settings responses use the stored key
- **1a review fixes** — roll-up progress and late samples, each collector result evaluated once, roles read on every request, HTTP failure classes, `EMS_SRC_` credential scope, disabled targets stop, one transaction per signal and per admin change · migrations: 001 (before release) · API: limits on retention settings, `auth` references for HTTP sources
- **1a** — HTTP and SQL collectors, RAG engine, alerts, retention, API, boards and wall display, the ten acceptance tests · migrations: **001** · API: `/api/v1` first version
- **T0** — single-executable feasibility: Fastify + mssql + embedded web assets + scrypt, SEA build, license gate on every build path, Task Scheduler script · migrations: none · API: none
