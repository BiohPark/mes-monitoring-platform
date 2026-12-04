# 001 One executable (Node.js SEA), with a plain node.exe fallback

- Status: accepted · 2026-12-04 (decided in T0, recorded afterwards)

## Context
The platform runs on one Windows Server that one person maintains. Installing a runtime, package manager and `node_modules` on that server is extra work and an extra thing to break.

## Decision
- Ship `ems.exe`: the official Node.js 24 binary with the bundled server, the web UI and the migration scripts injected as a single executable application (SEA).
- The blob is made without a startup snapshot or code cache, so one blob works on every target and the Windows exe can be built from macOS.
- The runtime archive is checked against the release's `SHASUMS256.txt`. Every build writes `build-info-<target>.json` with the exe SHA-256; rebuilding the same commit gives the same hash.

## Alternatives
- Node + `node_modules` on the server: more files to copy and update, no single hash to compare.
- Other bundlers or packagers (pkg-style): unmaintained or add native pieces.
- A container: not available on the target server.

## Consequences
- The official `node.exe` signature no longer matches after injection, so `ems.exe` is unsigned. Antivirus may object (Track B check).
- Fallback if the exe is blocked: the official `node.exe` plus `dist/server.cjs` and the `dist/web` folder (`EMS_MIGRATIONS_DIR` points at the SQL files).
- SEA is still marked experimental in Node 24; the warning is turned off in the blob config.

## Revisit when
- Antivirus or company policy blocks the unsigned exe (switch to the fallback, or sign the exe).
- Moving to the next Node LTS (a separate batch, see 009).
