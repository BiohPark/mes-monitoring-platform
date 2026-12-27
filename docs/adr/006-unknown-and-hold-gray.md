# 006 Gray has two kinds (unknown, hold); roll-up order Red > unknown Gray > Amber > Green

- Status: accepted · 2026-12-04 (decided in 1a, recorded afterwards)

## Context
A signal can be Gray because we cannot see it (stale, collector failure, not collectable, key changed) or because someone put it on hold on purpose. Boards need one state per group.

## Decision
- `gray_kind` is `unknown` or `hold`.
- Roll-up: Red > unknown Gray > Amber > Green. Hold Gray is left out; a group of only held signals is hold Gray. Unknown Gray ranks above Amber: not seeing is worse than a warning.
- Unknown Gray older than the policy's `gray_escalate_s` opens an alert of its own kind (`unknown`) for that signal (2026-12-27; until then it turned the platform's own signal Red — which said that something could not be seen, not what, had one alert for any number of signals, and called the platform broken when a password had expired). It ends when the signal can be seen again; turned Red, it is followed by a Red alert, because that is another matter for perhaps another person. A Red alert is not ended by unknown, and while it is open no unknown alert opens beside it: one signal, one matter, and it has been told. A signal that has no source is left out of this: it is unknown because nothing was set to measure it, not because the measuring failed. It stays unknown Gray (`not_collectable`), in the unknown list and in the roll-up; a source attached later starts its clock anew.
- Both clocks run on the source's rhythm (2026-12-23). *Stale* is a sample older than `interval_s + stale_after_s`, live, in the replay after an outage, on the chart and in the hourly seconds alike (the hourly chart knows only which hours are empty, so it shows a silence once whole empty hours add up to that). A failed collection is no look at the target, so a Green or Red it leaves standing is stale `stale_after_s` after it, without another interval. *Unknown for too long* counts from the beginning of the Gray; while samples are arriving (not failed collections; the newest may be from before a maintenance that just ended) from when the next one is due, as long as that is within `interval_s × max(enter_n, exit_n)` of the beginning; after that from the beginning again, so that a long blindness counts as one until it is over. Before, both ignored the interval: a healthy hourly source with the default 300 s was stale 55 minutes of every hour, never reached `exit_n`, and held the platform's signal Red.
- Not being there is not seeing (2026-12-23). When MMP was off or its machine asleep, the first cycle back writes the unknown into the history, dated when the last sample ran out (or when MMP left, if that was later), instead of letting the old state span the absence; every report, band and hourly sum reads that one history. The evidence is the gap in the heartbeats, which survives a restart; without a heartbeat from before the gap nothing is claimed. Correcting each report from the heartbeats was rejected: four places to correct, and heartbeats are kept for days, reports for years.
- Leaving Gray to Green needs `exit_n` good samples; Gray to Amber or Red needs `enter_n`.

## Alternatives
- One Gray: planned holds would hide or inflate real blind spots.
- Gray below Amber: a dead collector would look healthier than a warning.

## Consequences
- The summary API reports `unknown_gray` signals with their reason and `hold_gray_count` separately.

## Revisit when
- Operators ask for maintenance windows (1b) — they become a scheduled form of hold.
