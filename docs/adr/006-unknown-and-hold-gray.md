# 006 Gray has two kinds (unknown, hold); roll-up order Red > unknown Gray > Amber > Green

- Status: accepted · 2026-12-04 (decided in 1a, recorded afterwards)

## Context
A signal can be Gray because we cannot see it (stale, collector failure, not collectable, key changed) or because someone put it on hold on purpose. Boards need one state per group.

## Decision
- `gray_kind` is `unknown` or `hold`.
- Roll-up: Red > unknown Gray > Amber > Green. Hold Gray is left out; a group of only held signals is hold Gray. Unknown Gray ranks above Amber: not seeing is worse than a warning.
- Unknown Gray older than the policy's `gray_escalate_s` escalates to Red for the platform's own signal (a monitor that cannot see is a failure). A signal that has no source is left out of this: it is unknown because nothing was set to measure it, not because the measuring failed. It stays unknown Gray (`not_collectable`), in the unknown list and in the roll-up; a source attached later starts its clock anew.
- Leaving Gray to Green needs `exit_n` good samples; Gray to Amber or Red needs `enter_n`.

## Alternatives
- One Gray: planned holds would hide or inflate real blind spots.
- Gray below Amber: a dead collector would look healthier than a warning.

## Consequences
- The summary API reports `unknown_gray` signals with their reason and `hold_gray_count` separately.

## Revisit when
- Operators ask for maintenance windows (1b) — they become a scheduled form of hold.
