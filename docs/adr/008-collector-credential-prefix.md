# 008 Collector credentials only from EMS_SRC_* environment variables

- Status: accepted · 2026-12-04 (1a review fixes)

## Context
Sources name the environment variables that hold their credentials. Without a limit, an admin (or an attacker with an admin session) could point a source at `EMS_DB_PASSWORD` and send the platform's own secret to any host.

## Decision
- Every `*_env` name in a source must match `^EMS_SRC_[A-Z0-9_]{1,64}$`, checked by the admin API and again at run time. Otherwise the signal goes unknown Gray with `secret_env_forbidden` and the target is not called.
- HTTP credentials come only through `auth` references (bearer `token_env`, basic `user_env` + `password_env`). Other headers: five allowed names, 200 characters, no line breaks.
- Secrets are environment variables only — never in the repository, database, logs, audit or API responses.

## Alternatives
- An encrypted secret table in the database: key management becomes the new problem.
- A deny-list of platform names: new platform variables would be exposed by default.

## Consequences
- Operators must name collector variables with the prefix (documented in `docs/operations.md`).

## Revisit when
- A real secret store is available on the server.
