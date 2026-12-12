# Self-review checklist

Go through this before asking for review. Each row is a kind of defect that review has already found once (1a review: 9 findings, re-reviews: 6 more).
For every row that applies to the change, add or point to a test that fails on the previous commit.

| # | Kind | Ask | Found in |
|---|---|---|---|
| C1 | **Safe to stop and re-run** | If a job stops halfway and runs again, is anything skipped or counted twice? Does the progress mark move in the same transaction as the data? | Roll-up stopped halfway, late raw samples |
| C2 | **Late results** | Are async results that arrive late or out of order each evaluated once, at their own time? Nothing overwrites a single slot? | Late collector result overwritten |
| C3 | **Permissions as they are now** | Do role, disable and password changes reach existing sessions at once? Nothing frozen into the session? | Demoted admin kept admin rights |
| C4 | **Failure order and value checks** | When a status code decides failure, is it used first? Are null, missing, non-numeric, infinite and cut values parse failures, not values? | HTTP classes; SQL value cut then stored; HTTP finiteness |
| C5 | **Secret scope** | Is every environment variable a setting points at inside the allowed prefix (`EMS_SRC_`)? Is there no way to reach the platform's own secrets? Are credentials taken only as references? | Collector credential scope |
| C6 | **Off means stopped** | Are targets and signals switched off in the UI also out of collection, evaluation and alerts? Are their open alerts closed? | Disabled targets kept collecting |
| C7 | **Write together** | Are rows that must agree (state, transition, alert, audit) written in one transaction? Is anything sent outside (log channel) only after commit — as a queue row written in that same transaction, so a crash in between loses nothing? | Separate writes; admin change vs audit |
| C8 | **Limits in real units, cancel for real** | Are size limits in bytes? Is running work actually cancelled at the deadline? | SQL size limit and cancel |
| C9 | **New key, new state** | When a signal's identity (target, metric) changes, are old state and consecutive counts dropped? | Target swap kept the count |
| C10 | **Settings that depend on each other** | Besides each value, are combinations that break together handled (e.g. raw retention > summary retention)? Are bounds (0, min, max) tested? | Zero settings; retention combination |
| C11 | **DB comparison = code comparison** | Do case and collation rules match between DB and code? Are validation and audit done with the key the DB returned? | Setting key case |
| C12 | **Overlapping timer jobs** | Does a timer job wait for its previous run (no overlap)? If one would overlap, is it skipped and recorded? | Maintenance overlap |
| C13 | **A hold stops what is shown, nothing else** | Under a hold or a maintenance window, are samples still collected and recorded and the raw state still followed? Is only the shown state, and the notification, held back? | Hold stopped collection (S-30) |
| C14 | **An outage is not a loss** | Is everything that can fail read before a result leaves its queue? Is what could not be written kept (bounded, oldest dropped and counted), applied later in order, once, at its own time? Is a retried write safe when the first one did commit? Is "still catching up" kept apart from "saved"? | Results lost with a failed transaction or a failed read (S-02) |
| C15 | **Requests that leave the platform** | Can a request made on a user's word (a test collection) change anything on the target? Is that refused before anything is sent, and is the run audited without copying its configuration? Does every reason an adapter can report exist in the failure map? Is a destination judged on the address that will be connected to, and is that very address the one dialled (no second lookup, no proxy, no redirect)? | Draft test collection; `secret_env_*` reasons masked as `?` in the diagnostics share text (T-ADAPTER) |

## Tests

| # | Ask |
|---|---|
| T1 | Does the new test fail on the previous commit? (Run it there and say so in the report.) |
| T2 | No shared logins, fixed clocks or other tests' data? (Each file makes its own database and logins.) |
| T3 | Waiting done with a fake clock where possible, real `sleep` kept to a minimum? |
| T4 | If the browser or the DB cannot start, does the test stop with an environment error instead of a failed assertion — and in CI, does a skip fail the run? |

## Before a long local run
Keep the machine awake for the whole run (`caffeinate -i npm test` on macOS) — idle sleep stalls timers and looks like a flaky test.
No test runs with `--test-force-exit`: a pool, server, browser or timer left open hangs the run (and fails CI) instead of being hidden — close what the test opened.
