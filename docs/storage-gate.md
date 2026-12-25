# Storage admission gate (P-1) — result

**Question.** Can the rollup-v2 storage tables (then `db/next/001_init.sql`, now part of `db/migrations/001_init.sql`) live in SQL Server **Express** (10 GB data limit, 1 socket / 4 cores, ~1.4 GB buffer pool) at the planned size, while ingest, boards, rollup and purge run at the same time?

**Answer (2026-12-06).** Yes, enough to **keep building on Express**: at plan size the data file is 3.0 GB of an 8 GB line, with no late ingest, timeout or deadlock (19 of 19 checks). It is **not yet a production acceptance**: the gate exercised its own write path, not the product's, on a Mac. Before the first release the measurement is repeated on the target Windows Server with the product write path after P-3 (see "Limits" and "Before release").

## Setup
- SQL Server 2022 **Express** 16.0.4325.4 in a container (2 048 MB memory limit, x86-64 image under emulation on an Apple-silicon Mac), on its own new instance and empty volume, TLS verified, synthetic data only.
- Plan size: 500 signals × 30 s, raw kept 30 days, hourly summaries 2 years, 30 000 late samples, acceptance window 24 h, 4 board clients, concurrent phase 15 minutes.

### What is loaded
- `sample_raw`: one row per signal per 30 s, loaded day by day in arrival order, recovery model `SIMPLE`.
- `sample_hourly`: 730 days up to `hour(T) − 24 h`.
- `bucket_state`: built from raw; hours before `hour(T) − 24 h` are final, later hours open and dirty.
- `late_samples`: 30 000 rows spread over 30 days.

### What runs concurrently
- **Ingest** every 30 s: 500 current samples + 5 back-fills inside the window + 5 outside (→ `late_samples`), as **one `OPENJSON` batch in one transaction**.
- **Boards** ×4 every 5 s: latest value of 60 signals, 24 h trend (hourly + last 2 h raw) of 6 signals, 30-day trend of 1 signal.
- **Rollup** 100 dirty buckets per transaction (recompute count/sum/min/max from raw, idempotent), then **finalize** buckets whose window closed.
- **Purge** one day of raw in 40-bucket transactions (under the 5 000-lock escalation threshold), then expired `late_samples`, then hourly rows older than 2 years per 50 signals.

**Start time.** The simulated clock starts at T = an interval boundary 5 minutes before a full hour. The first open bucket (`hour(T) − 24 h`) closes during the phase, so finalize has real work, and the cut (T − 30 days) falls mid-hour, so the straddling-hour case is exercised.

## Pass line
Every check must pass. Nothing that was not measured counts as 0: a missing measurement fails its check. A run under plan size cannot be a decision.

| Check | Pass |
|---|---|
| `load_complete` | `sample_raw` and `sample_hourly` hold exactly the planned row counts after load |
| `phase_length` | the concurrent phase ran at least 15 minutes |
| `size_measured` | the size sampler had no errors and took at least one sample per 20 s of phase |
| `data_file_under_8gib` | peak data allocation (sampled every 15 s and after load/phase) < 8 192 MB (80 % of the 10 GB limit) |
| `ingest_ran` | ingest cycles and successful ingest writes ≥ ⌊phase seconds / interval⌋ |
| `ingest_delay_zero` | no cycle is late (delay rule below) |
| `boards_ran` | latest, 24 h and 30 d board queries each succeeded at least once |
| `board_24h_range` | the 24 h board read hourly rows and the last 2 h of raw rows by one clock, the simulated now: its smallest raw row count ≥ 6 × (7200 / interval − 2) |
| `rollup_ran` / `finalize_ran` | rollup rolled > 0 buckets; finalize turned > 0 buckets final |
| `purge_finished_in_time` | the purge's last request completed within 60 minutes of the phase start; each request gets only the time left and is cancelled when it runs out |
| `one_day_purged` | purged raw rows = signals × 24 × 3600 / interval = the count older than `hour(cut)` measured before the phase, and none is left |
| `raw_in_retention_kept` | raw rows in [`hour(cut)`, T − 3 h) and in the hour that straddles the cut are the same before and after, and the cut is mid-hour |
| `workloads_concurrent` | every 30 s slot of the phase holds completed ingest, board and rollup requests, and at some moment a purge, an ingest, a board and a rollup request were all in flight at once (concurrency rule below) |
| `lock_counters_measured` | the three lock counters exist before and after and did not go back |
| `timeouts_zero` | client `ETIMEOUT` (30 s, same as the app) + client 1222 + `Lock Timeouts (timeout > 0)/sec` delta = 0 |
| `deadlocks_zero` | max(client 1205 errors, `Number of Deadlocks/sec` delta) = 0 |
| `no_other_errors` | any other client error = 0 and connection-pool `error` events = 0 |
| `restore_ok` | `BACKUP … WITH CHECKSUM` → `RESTORE … WITH MOVE` to a copy → `DBCC CHECKDB` clean, row counts equal |

The plain `Lock Timeouts/sec` counter is not used: `READPAST` probes (rollup/purge skip locked rows) count there without waiting.

- **Delay rule.** A cycle is due every interval from the start of the phase. It is late when its write failed, when it started more than 1 000 ms after its due time, or when it committed after the next cycle was due.
- **Concurrency rule.** Each successful request records its start and end. The purge requests are merged into busy spans; the decision is the common intersection of all four workloads (purge, ingest, boards, rollup/finalize) inside them, which must be > 0 ms. Pairwise overlap is not enough (three loads taking turns beside different purge requests fail), and spans that only touch end to end do not count.
- **24 h board rule.** The 24 h trend query takes the simulated now for both ranges (`@from = now − 24 h` on `sample_hourly`, `@rawFrom = now − 2 h` on `sample_raw`) — never the server clock.
- **Retention rule.** The cut is `T − raw_days` with T, the start of the phase, fixed for all of it (30 days here); `raw_days` is read again under the lock of every deleting transaction, so raising it holds at once. A bucket's raw rows are purged only when the whole bucket is past retention (`hour_utc + 1 h ≤ cut`), so no raw row younger than that is ever deleted.

## Result — decision run, 2026-12-06 01:23:53–01:45:23 KST
**19 of 19 checks passed.** Load 341 s, concurrent phase 901 s. The Mac stayed awake for the whole window (no Sleep/DarkWake in `pmset -g log`).

| Item | Value |
|---|---|
| Load | raw 44 695 000 / hourly 8 760 000 rows — equal to plan |
| Data file, after load / peak / after phase | 3 016 MB allocated (3 005 used) / 3 016 / 3 016 (2 937 used) — line 8 192 |
| Log | 1 032 MB allocated, ≤ 44 MB used |
| `sample_raw` | 44 695 000 → 43 270 150 rows, 2 321 → 2 252 MB, pages 99.6 % full |
| `sample_hourly` / `bucket_state` / `late_samples` | 8 760 000 → 8 760 500 rows, 653 MB / 372 500 → 361 000 rows, 25 MB / 30 000 → 30 150 rows, 3 MB |
| Retention | cut 15:55 UTC (mid-hour); purged 1 440 000 = 500 × 24 × 120; kept inside retention 43 075 000 before and after; straddling hour 60 000 before and after; older than floor after purge 0 |
| Ingest (30 cycles) | delayed 0, start lag ≤ 3 ms, write p50 79 / p95 118 / max 151 ms |
| Boards latest / 24 h / 30 d (720 each) | p95 16 / 16 / 13 ms, max 42 / 273 / 26 ms; 24 h raw rows ≥ 1 434 per query (floor 1 428) |
| Rollup / finalize (1 149 tx each) | 27 145 buckets rolled, 500 finalized; rollup p95 29 / max 970 ms, finalize p95 25 / max 413 ms |
| Purge (312 tx) | last request completed at 7 997 ms of a 3 600 000 ms limit; p95 56 / max 315 ms; 0 cancelled |
| Concurrency | 30 slots, 0 empty for ingest, boards and rollup; purge busy 7 991 ms; in flight during it: ingest 118 / boards 366 / rollup 6 887 ms; **all four at once 117 ms, in 1 span** |
| Lock waits | `LCK_M_S` 4 (48 ms), `LCK_M_SCH_S` 1 (1 ms); deadlocks 0, lock timeouts 0; `WRITELOG` 4 748 waits / 984 ms |
| Backup / restore / CHECKDB | 2 937 MB in 2 s / 3 s / 19 s, 0 messages, row counts equal, backup file removed |

Earlier full-size runs (2026-12-04 and 2026-12-05, twice) also passed, with data files of 3 016–3 080 MB, but were judged by earlier, weaker rules (no work required, pairwise overlap, server clock on the 24 h board, no start-delay limit) and are superseded by this run.

## Limits of this evidence
- **Little real contention.** One day's purge took 8 s of the 901 s phase; ingest (one batch every 30 s) overlapped it for 118 ms and all four workloads for one 117 ms span. The run shows the workloads can proceed together; it does not show behaviour under sustained contention.
- **Not the product's write path.** The gate writes 500 signals as one batch per transaction; the current engine writes one transaction per signal (sample, state, transitions, alerts). The product path is only measured after P-3.
- **Not the target host.** Disk, memory and CPU are a Mac running an emulated x86-64 container; backup and restore times (2–3 s for 3 GB) say little about a Windows Server disk. Backup ran after the load, not during it.
- **Not all tables.** Size covers the storage tables only. State transitions, alerts and the audit log (kept without limit today) are not included.
- **New-key race not tested.** Two connections inserting the same new bucket key at once (lock rule 5) is a P-3 test.

## Before release
Repeat on the target Windows Server with the P-3 engine, and agree response and recovery criteria with the DBA first:
1. Product write path (per-signal or batched, whichever P-3 ships) at plan size, with the API boards.
2. Contention that actually overlaps: purge spread across the phase (or several days purged) and shorter ingest cycles, so purge and ingest overlap many times.
3. Backup while the load runs; restore on the target disk.
4. Size including transitions, alerts and audit log at their planned retention.
5. The new-key race with two real connections (lock rule 5).

If Express fails any of these, the fallback is a Standard-class database, then shorter retention; running two database engines is not an option.

## Lock rules (found while building the gate — P-3 must keep them)
Smoke runs before the full gate deadlocked (rollup ↔ purge, ingest ↔ rollup). The rules that removed them:
1. **Lock order: `bucket_state` before `sample_raw`.** Every writer takes the bucket row first (ingest `MERGE … WITH (UPDLOCK, ROWLOCK)`, rollup/purge `SELECT … WITH (UPDLOCK, ROWLOCK, READPAST)`), so one bucket's ingest/rollup/finalize/purge are serialized by that row.
2. **Seek only.** Every keyed join to `bucket_state` or `sample_raw` uses `FORCESEEK` (+ `ROWLOCK` for writes) and `OPTION (LOOP JOIN)`. Scans or hash joins took U/X locks on rows the other writer held.
3. **Work index does not move.** `ix_bucket_state_work (is_final, hour_utc) INCLUDE (dirty)` — `dirty` flips on every ingest and rollup; as a key column it moved index rows and deadlocked.
4. **No `HOLDLOCK` on the ingest `MERGE`.** Key-range locks only added conflicts.
5. **New bucket keys: one global ingest writer.** Without `HOLDLOCK`, two sessions running the `MERGE` for the same new `(signal, hour)` can both miss the row and both insert, and the second fails on the primary key. Every ingest transaction first takes `sp_getapplock 'ems_ingest_writer'` (Exclusive, owner Transaction, 30 s), so new keys are created by one writer at a time. Rollup, finalize and purge never insert `bucket_state` keys, so they do not take this lock.

## Growth (projection, linear in rows — not measured)
Per signal at 30 s: raw 30 days ≈ 4.5 MB + hourly 2 years ≈ 1.3 MB + state ≈ 0.05 MB ≈ 5.9 MB (storage tables only).

| Case | Projected data | vs 8 192 MB |
|---|---|---|
| 1 000 signals × 30 s | ≈ 5.9 GB | under |
| 500 signals × 15 s | ≈ 5.2 GB | under |
| 1 000 signals × 15 s | ≈ 10.3 GB | **over** |
| Break-even at 30 s, 30 d raw | ≈ 1 400 signals | — |

## The harness
The gate ran from a one-off harness (a disposable Express instance per run with a one-time password and its own TLS certificate, the loader and the four workloads, the judge, and cleanup that drops only databases it can prove it created). It is not part of this repository: it was built for this one decision, and the release re-measurement above will run against the product itself.
