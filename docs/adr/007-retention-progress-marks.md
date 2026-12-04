# 007 Retention and roll-up driven by progress marks

- Status: accepted · 2026-12-04 (1a review fixes)

## Context
Raw samples are rolled up hourly and deleted after `raw_days`. Reviews found three ways to lose or double-count data: a roll-up stopped halfway, samples arriving late for an already rolled hour, and summary retention shorter than raw retention.

## Decision
- `sample_raw.ingested_utc` records arrival. Settings `rollup_hour_utc` and `rollup_mark_utc` record how far roll-up has gone; `raw_purged_before_utc` how far raw deletion has gone. They are system-managed (the API refuses edits).
- Each hour is rolled up in its own transaction, and the marks move in the same transaction.
- Late samples: recomputed if the raw hour still exists, merged into the hourly row if it was already deleted.
- Raw rows are deleted only when older than `raw_days` and at or before the roll-up mark — independent of whether the hourly row is still kept, so `hourly_days` may be shorter than `raw_days`.
- Maintenance runs one at a time: the next run is scheduled after the previous one finishes; an overlapping call returns `busy`.

## Alternatives
- Delete raw only when an hourly row exists: raw is never deleted if hourly retention is shorter (re-review finding).
- Force `hourly_days ≥ raw_days`: a configuration constraint the operator has to know about.

## Consequences
- Retention settings have limits (days ≥ 1, batch 100..100000); manual zero values are raised to the minimum.

## Revisit when
- Sample volume needs partitioning instead of batched deletes.
