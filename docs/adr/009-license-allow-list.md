# 009 License allow-list, dependency upkeep and the Node 24 pin

- Status: accepted · 2026-12-04 (T0 build gate, B1 CI)

## Context
The repository is public and the executable is copied into a company network. Bundled code must carry licenses that allow that, and one person has to keep dependencies current.

## Decision
- Allowed licenses for bundled packages: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC. Everything else — GPL, AGPL, LGPL, 0BSD, no license, `WITH` exceptions — fails the build. The gate reads what esbuild actually bundled (both metafiles required) and writes `THIRD_PARTY_LICENSES`; every build path (bundle, SEA) calls it, and CI runs it on every push and PR.
- Runtime dependencies are not added without an ADR (what, why not write it, license, maintenance activity). Bundled package count baseline 69; CI warns above 79.
- Node is pinned to one 24.x release in `.nvmrc`; CI uses it and the SEA build injects that same runtime. `npm test` stops on another major.
- Upkeep: security updates as they come (Dependabot security PRs). Routine bumps once a month in one go: dependencies, Node 24 patch release, full tests, rebuilt exe hash.

## Alternatives
- A deny-list (GPL only): unknown or missing licenses would pass.
- Checking `package-lock.json` instead of the bundle: counts dev tools and misses what really ships.

## Consequences
- `@azure/identity` is stubbed (003). A package under 0BSD in the lockfile is fine as long as it is not bundled.
- The project's own license is still to be chosen; `package.json` says `UNLICENSED` until then.

## Revisit when
- A needed package has another permissive license (decide case by case, update this ADR).
- The next Node LTS (separate batch).
