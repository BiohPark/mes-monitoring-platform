# 005 Two failure classes (target / collector), mapped by data

- Status: accepted · 2026-12-04 (decided in 1a, recorded afterwards)

## Context
"The target is broken" and "we could not look" need different answers: the first is an alarm, the second must not page anyone as if the target were down.

## Decision
- Every collector result is `ok`, `target_fail` or `collector_fail`, decided by a reason code.
- The code → class mapping is data: table `failure_class_map`, overridable per source with `failure_overrides`. A new reason is a new row, not engine code.
- `target_fail` counts as Red (or Amber, per policy `target_fail_state`). `collector_fail` gives unknown Gray.
- Status codes decide before body checks; null, missing, non-numeric, non-finite and cut values are parse failures (collector) — checklist C4.

## Alternatives
- One failure state: every network glitch on the monitor's side would look like an outage.
- Mapping in code: each new collector would need an engine change.

## Consequences
- New collectors add an adapter and rows in `failure_class_map` (migration).
- Wrong mappings are fixed by data, without a release.

## Revisit when
- A reason cannot be classified without context (then the adapter must split it into two codes).
