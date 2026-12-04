#!/usr/bin/env bash
# CI: SQL Server 2022 for the tests, with an SA password made fresh for this run (masked in the log, never stored).
# Exports EMS_SA_PASSWORD to later steps through GITHUB_ENV and waits until the server accepts logins.
set -euo pipefail
pw="Ci-$(openssl rand -base64 33 | tr -dc 'A-Za-z0-9' | head -c 28)9a"
echo "::add-mask::$pw"
echo "EMS_SA_PASSWORD=$pw" >> "$GITHUB_ENV"
docker run -d --name ems-mssql \
  -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e MSSQL_MEMORY_LIMIT_MB=2048 -e MSSQL_SA_PASSWORD="$pw" \
  -p "127.0.0.1:${EMS_TEST_DB_PORT:-14330}:1433" \
  mcr.microsoft.com/mssql/server:2022-latest > /dev/null
EMS_SA_PASSWORD="$pw" node "$(dirname "$0")/wait-db.js" "$@"
