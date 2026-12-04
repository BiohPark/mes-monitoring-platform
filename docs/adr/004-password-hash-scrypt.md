# 004 Passwords hashed with the runtime's built-in scrypt

- Status: accepted · 2026-12-04 (decided in 1a, recorded afterwards)

## Context
Local accounts need password hashing without native modules (they cannot be loaded inside the SEA) and without new dependencies.

## Decision
`node:crypto` scrypt. Stored form `scrypt$N$r$p$salt$hash`, so the cost parameters travel with each hash and can be raised later; comparison is constant-time.

## Alternatives
- bcrypt or argon2 packages: native code or extra dependencies.
- PBKDF2: also built in, but weaker per unit of cost against GPU attacks.

## Consequences
- No dependency to update. Raising the cost later re-hashes on the next successful login (to be added when the parameters change).

## Revisit when
- A security review asks for another algorithm or the cost no longer fits the login time budget.
