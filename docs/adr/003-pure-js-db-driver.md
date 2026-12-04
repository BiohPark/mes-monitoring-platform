# 003 Pure JavaScript SQL Server driver, SQL logins only

- Status: accepted · 2026-12-04 (decided in T0, recorded afterwards)

## Context
A single executable cannot load native modules that were not built for it, and the platform talks only to SQL Server.

## Decision
- Use `mssql` with its pure JavaScript TDS driver (`tedious`). No native driver.
- SQL logins only. `@azure/identity` is replaced at build time by a stub (`build/stubs/azure-identity.cjs`) that throws if an Entra ID login is attempted. This removed about 20 transitive packages, one of them outside the license allow-list.

## Alternatives
- The native ODBC-based driver: Windows integrated logins, but a native module inside the SEA.
- Writing a TDS client: far more code to maintain.

## Consequences
- Windows integrated authentication is not available; the platform and each collector use their own SQL logins (platform login ≠ collector read-only login, see 008).
- Driver updates arrive with `mssql`; the license gate checks every bundled package.

## Revisit when
- The operator requires Windows or Entra ID authentication.
