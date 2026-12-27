# Site guide — from a release folder to a monitored site

For whoever stands at the site's Windows machine: an administrator, or a coding agent working for one. Each step gives
the command, what you should see, and what to do when you see something else. The reference for every option and code
is [operations.md](operations.md); this guide is the path through it.

**Two rules for the whole guide**
- *What is on the site stays on the site.* Host names, addresses, accounts, screenshots, logs, exported configuration:
  none of it goes to the developer, a chat, a ticket outside the company, or a repository — and notes about the site
  are kept in the site's own approved place, not in a copy of the source repository. The only things made to be sent
  out are the **share block** and the **diagnostics share text** — both are built from fixed lists of codes and contain
  no name of the site. A share block is printed at the end of `verify-release`, `install`, `upgrade`, `rollback`,
  `backup` and `restore-check`; the other scripts (`install-task`, `set-secret`, `stop`, `migrate`) print plain text.
- *An agent asks before it changes the machine.* Steps marked **[changes the machine]** install files, write machine
  settings, register a task or change the local security policy. Read-only steps are marked **[reads]**.

## 0. What you need

| | |
|---|---|
| A release folder | `mmp.exe`, `ops\`, `docs\`, `SHA256SUMS`, `sbom.cdx.json`, `build-info.json`, license files. It is built from the source with `npm run build && npm run sea:win && npm run release:win` (→ `dist/release/`) on a connected machine; the project's CI does not publish executables. |
| The Windows machine | Windows Server or Windows 10/11, an elevated Windows PowerShell 5.1. A machine that sleeps stops monitoring while it sleeps. |
| A SQL Server | 2022 is what is tested (Express is enough to start); reachable on TCP from the machine. A DBA, or you with a server administrator login in SSMS. |
| An account for MMP to run as | an ordinary local or domain account — not an administrator — with the right "Log on as a batch job". |
| A way to open the web port | a PFX certificate for HTTPS (AES256-SHA256 export), **or** an approved reverse proxy, **or** loopback only (trial). |
| Approval | installing software and creating a database on a company machine is the company's decision. Get it first. |

## 1. Bring the release in and check it  **[reads]**

1. On the connected machine: note the SHA-256 of the zip you made from the release folder.
2. Carry it in by the site's approved way. On the site machine compare the zip's SHA-256
   (`Get-FileHash <zip> -Algorithm SHA256`) with your note.
3. **Unblock the zip before extracting** (file Properties → Unblock, or `Unblock-File <zip>`): Windows marks downloaded
   files, and PowerShell refuses to run marked scripts.
4. Extract, open an elevated Windows PowerShell in the folder, and run:
   ```powershell
   .\ops\verify-release.ps1
   ```
   Expect `checked N files: 0 differ, 0 missing, 0 not in the list, 0 lines not understood` and a share block with
   `step verify ok`, `step motw ok`, `exit 0`.

| You see | Meaning | Do |
|---|---|---|
| `…cannot be loaded because running scripts is disabled` | execution policy | `powershell -ExecutionPolicy Bypass -File .\ops\verify-release.ps1` for this one process, if the site allows it; otherwise ask whoever owns the policy |
| `step verify fail sha_mismatch` / `file_missing` / `list_missing` | a file differs, is missing or is not in the list; or `SHA256SUMS` is missing, empty or damaged | stop; bring the release in again |
| `step motw fail motw_blocked` | files still carry the download mark | unblock the **zip** and extract again |

## 2. The database part (DBA)  **[changes the SQL Server]**

```powershell
.\ops\install.ps1 -PrintSql -DbName mmp      # or, with a prepared file (step 3):  -PrintSql -Settings C:\prep\mmp.env
```
prints two blocks of T-SQL. Passwords are typed into the script in SSMS in place of the `<…>` — they are not stored anywhere by MMP's scripts.

- **Block 1, now**: the empty database, the schema owner `mmp_schema` (`db_owner` of that database only), the runtime
  login `mmp_app` and its database user.
- **Block 2, after step 3 has created the schema**: `ALTER ROLE mmp_runtime ADD MEMBER mmp_app`.

Why three kinds of login: the schema owner is used only to migrate; the runtime login may do exactly what MMP needs
and MMP **refuses to start with more** (`runtime_privileged`); collectors get separate read-only logins (step 5).

## 3. Install  **[changes the machine]**

What it changes: copies the release to `C:\Program Files\MMP`; creates `C:\ProgramData\MMP\{config,logs,run,secrets}` with
permissions for Administrators, SYSTEM and the task account only; writes the settings file
`C:\ProgramData\MMP\config\mmp.env` (database, port, folders — no secret; nothing goes into the machine environment);
stores the runtime password in the DPAPI secrets file; registers the scheduled task `MMP` (start at boot, restart
within about two minutes after a crash). With `-GrantBatchLogon` it also adds the task account to "Log on as a batch
job" in the local security policy (only that right).

**One file of settings** — the short way, and the one that can be prepared on another PC:
1. copy `examples\mmp.env.example` **out of the release folder**, for example to `C:\prep\mmp.env`, and fill it in: the
   SQL Server, the way the web port is opened, the folders. Every line is explained in the file. No passwords. The
   filled-in file names your servers: it stays at the site.
2. check it (reads this file only; connects to nothing, changes nothing):
   ```powershell
   .\mmp.exe --check-settings C:\prep\mmp.env
   ```
   `settings: ok`, or one `problem:` line for each thing to correct, with the setting and its line number.
3. install:
   ```powershell
   .\ops\install.ps1 -Settings C:\prep\mmp.env -RunAs <account>      # add -GrantBatchLogon as below
   ```

**Or by parameters** — the same installation; the two ways are not mixed:
```powershell
.\ops\install.ps1 -DbServer <sql host> -RunAs <account> -SecretsFile C:\ProgramData\MMP\secrets\secrets.bin `
    -PfxPath C:\ProgramData\MMP\secrets\mmp.pfx -HostNames <the name users type>
#   (keep the PFX where only administrators and the task account can read it: the secrets folder is such a place.
#    Create it first for the PFX:  .\ops\set-secret.ps1 -Account <account> -File C:\ProgramData\MMP\secrets\secrets.bin)
#   instead of -PfxPath:  -PlainHttpProxy <proxy address>   or   -Loopback   (this machine only: a trial)
#   add -DbTrustCert when the SQL Server is a stock installation on this same machine (self-made certificate)
#   add -GrantBatchLogon when the account is new and no policy grants it the batch-logon right
```
It asks for: the schema owner's password, the first administrator's password (12+ characters — this is the web login
`admin`), the runtime login's password, the PFX password (with `-PfxPath`), the task account's password.

**The first run is expected to stop** like this, because block 2 has not been run yet:
```
step verify ok
step copy ok
step sleep ok
step migrate ok
step secrets ok
step task ok
step ready fail runtime_grants_missing
exit 1
```
Now have the DBA run **block 2**, then run the *same* command again. Expect `step copy skip same_build`, then
`step ready ok` and `exit 0`. `ready` is MMP's own word in its log that it started; without HTTPS — and unless MMP
listens on one address that answers its proxy only, or on a name (`step health skip`) — the script also asks the health
URL once: `step health ok`, or `step health warn http_503` when the first collection cycle has not finished
yet (the exit code is still 0 — look again after a minute, step 6).

| Share block line | Meaning | Do |
|---|---|---|
| `step legacy fail legacy_install_found` | signs of an installation under the product's earlier name (the script lists them) — or of other software that uses the same letters | **decide with the machine's owner which it is.** An earlier *trial* of this product: remove it as the script says, have the DBA drop its trial database, run again. Anything else: change nothing and run again with `-IgnoreLegacy` |
| `step legacy fail legacy_check_failed` | Task Scheduler could not be read | fix that, or `-IgnoreLegacy` when you know there is no earlier installation |
| `step task fail task_name_taken` | a scheduled task named `MMP` exists and runs something else | it is not MMP's: leave it; ask its owner |
| `step verify fail not_elevated` | the PowerShell is not elevated | open it with "Run as administrator" |
| `step settings fail settings_conflict` | a value is in the file's care and was also given as a parameter | say it in the file only |
| `step settings fail settings_in_release` | the settings file lies in the release folder | move it out: that folder must stay as it was shipped |
| `step settings fail settings_secrets_changed` | this installation keeps its passwords in a secrets file the new settings do not name | write the `MMP_SECRETS_FILE` line the script shows |
| `step settings fail settings_changed` | the file was saved again while it was being checked | run again |
| `step settings fail settings_check_failed` | `mmp.exe` gave no answer (a security product may have blocked it) | run `.\mmp.exe --check-settings <file>` by hand and look |
| `step settings fail` + another word | the file's content; the line above the block names the setting and its line | correct it (operations.md "Settings and secrets") |
| `step start ok resumed` | the run failed, and the MMP that was running before runs again with its earlier settings | correct the cause given above it, run again |
| `step start fail not_running` | the run failed after the task was registered anew: MMP is stopped | correct the cause, run the same command again |
| `step secrets fail not_restored` | the run failed and the secrets file could not be put back as it was | enter the passwords again with `set-secret.ps1` |
| `step copy fail installed_other` | another build is already installed there | that is an upgrade: `upgrade.ps1` from the new folder (step 7) |
| `step sleep warn sleep_on_ac` | the machine sleeps on mains power | change the power plan, or accept gaps (a trial) |
| `step migrate fail db_connect_failed` | cannot reach or log in to the SQL Server | name, port 1433, firewall, TCP enabled, the schema owner's password; `-DbTrustCert` for a self-made certificate, `-DbCaFile` / `MMP_DB_CA_FILE` for one from the company's own CA (the CAs of Windows are not looked at) |
| `step migrate fail admin_password_short` | the first administrator's password is shorter than 12 characters | run again |
| `step migrate fail schema_refused` | the database's schema history does not fit this build (the log line says which: `hash_mismatch`, `schema_newer`, `gap`) | **never edit it by hand.** Only when the owner and the DBA confirm it is a disposable *trial* database: drop it, create it empty (block 1), run again. Otherwise stop and see operations.md "Start refusals" |
| `step task fail account_missing` / `account_is_admin` | no such account / it is an administrator | create an ordinary account; a new local account must be in *Users* |
| `step task fail bad_password` | Task Scheduler refused the account's password | run again and type it correctly |
| `step task fail batch_logon_denied` / `task_not_run` | the account may not log on as a batch job | run again with `-GrantBatchLogon`, or have the right granted by policy |
| `step ready fail runtime_grants_missing` | the runtime user is not in `mmp_runtime` | block 2, then run again |
| `step ready fail runtime_privileged` | the runtime login has too many rights | make it a member of `mmp_runtime` only |
| `step ready fail secrets_unreadable` | the task account cannot open the secrets file (the log line gives a reason) | reason `file`: `.\ops\set-secret.ps1 -Account <account>` rewrites the folder's permissions for that account. Reason `ps_…` / `load` (PowerShell is restricted for that account): install again without `-SecretsFile` — secrets are then machine variables, see step 5 |
| `step migrate fail db_ca_file_unreadable`, `step ready fail db_ca_file_unreadable` | the file of `MMP_DB_CA_FILE` / `-DbCaFile` is not there (`migrate`), or the task account cannot read it (`ready`) | a PEM file, readable for the task account |
| `step ready fail tls_pfx_unreadable` | the PFX or its password | export it again with AES256-SHA256 and its private key |
| `step ready fail ready_timeout` + `step task warn exit_N` | MMP ended with exit code N before logging | step 6 |
| `step ready fail ready_timeout` alone | MMP is running but not ready: most often it cannot log in to the database (`db_connect_failed` again and again in `mmp.log` — a mistyped runtime password, or the login is refused) | store the password again (`set-secret.ps1 -Name MMP_DB_PASSWORD`, or the machine variable), restart the task |
| `step ready fail fatal` | MMP stopped on something unexpected — for instance the port is in use | the `fatal` line in `mmp.log` carries a code (`EADDRINUSE`: another program has the port; choose another with `-Port`) |

Other machines reach MMP only if the firewall lets them: allow inbound TCP 8480 (or the `-Port` you chose) for the
networks that should see it — the scripts add no firewall rule.

After `exit 0`: **restart the machine once** and, without logging on at its console, open the web page from another
machine (or check `C:\ProgramData\MMP\logs\mmp.log` for a `ready` line after the boot time). A start at boot with
nobody logged on is the case that matters.

## 4. First login  **[changes MMP's configuration]**

Open the page the way the web port was opened in step 3:
- `-PfxPath`: `https://<name>:8480/` — a name in the certificate;
- `-PlainHttpProxy`: the **proxy's** HTTPS address (MMP itself answers only the proxy and this machine); the proxy must
  pass the `Host` header on, and the name users type must be given with `-HostNames`;
- `-Loopback`: `http://localhost:8480/` on the machine itself.

Sign in as `admin` with the password from step 3. Change it on the account page (`#/account`) if it was shared; under 관리 → 사용자 create personal accounts
(`operator` for the shift, `viewer` for readers, `wall` for a display) — the last active administrator cannot be
removed.

People can sign in with their Windows password instead of one of MMP's: operations.md "Sign-in with the company
directory". Do this after everything else works; `admin` keeps its own password. Read there first how
`MMP_LDAP_MAX_FAILURES` relates to the domain's lockout policy — ask the directory's owner for those two numbers.

`localhost`, the machine's own name and its addresses are always accepted; any other name (a DNS alias, the proxy's public name) must be one of `-HostNames`, or the answer is 421 (`MMP_HOSTS`, operations.md "Accounts").

## 5. Configure what to watch  **[changes MMP's configuration; reads the targets]**

Work in this order under 관리; every save is checked and audited, nothing is deleted (things are switched off).
Commands from here on are run in an elevated PowerShell **in the installation folder** (`cd 'C:\Program Files\MMP'`),
not in the release folder you installed from.

1. **Credentials for collectors** — by name only. For each monitored SQL Server have its DBA create a *read-only*
   login (`VIEW SERVER STATE` for the OS numbers, and `VIEW ANY DEFINITION` for the database-health preset). Store user and password on the MMP machine:
   ```powershell
   .\ops\set-secret.ps1 -Name MMP_SRC_DB1_USER
   .\ops\set-secret.ps1 -Name MMP_SRC_DB1_PASSWORD
   .\ops\stop.ps1; Start-ScheduledTask MMP          # a running MMP does not see new secrets
   ```
   Names must start with `MMP_SRC_`. The value never appears in MMP's screens, database or logs.
   *Installed without `-SecretsFile`?* Then MMP does not read that file: set each one as a machine variable instead, with
   typed input (the command is in operations.md "Settings and secrets"), and restart the task the same way.
2. **Where HTTP collection may go** — the setting `http_allow`. Its default `loopback,private` already covers this
   machine and the private address ranges; nothing outside the list is contacted. Change
   it under 관리 → 설정; what may be listed is in operations.md "Where collection may connect, and how". What MMP
   sends to a monitored system is `GET`, `HEAD` or one `SELECT` — nothing else can be configured. An address that answers
   only to `POST` needs a `GET` address beside it (a health URL its owner adds).
3. **시스템** (targets) — one per server or system: a name your team uses, and under 담당 whom to call (a role and an
   extension, not a person's name). **업무** (services) — what the plant would say has stopped: packing, shipping. **업무 구성** —
   which systems each service runs on; a database that two services share is linked to both.
4. **수집 원천** (sources) — how to ask: `sql_scan` (server, database, the two variable *names*, one `SELECT`, which columns
   are which numbers, and which column tells the rows apart when each row is a drive or a line of its own) or `http_check` (URL, expected status, values from the JSON body). Use **지금 한 번 수집** before
   saving: it asks once and stores nothing.
5. **신호** (signals) — one number of one source for one system, with a category. It counts for every service its system is
   part of; 전용 업무 is only for what is one service's own on a shared system.
6. **임계 정책** (policies) — direction, Amber / Red thresholds, how many in a row; the preview shows how the last 24 hours
   would have been judged.
7. **보드** (boards) and the wall — the preset summary board works as it is; a wall account gets the boards it should rotate.
8. **점검** (maintenance) — planned work is entered beforehand so it does not alert; collection and recording continue.

**The same by a file** — when the configuration was prepared beforehand (or for a second machine): a *bundle* with
placeholders and a *values file* with this site's names and addresses (operations.md "Configuration bundles";
`examples\demo.mmp.json` shows the form). The values file is written here, at the site, and stays here.
```powershell
& .\mmp.exe --config-preview <bundle.mmp.json> --values <site.values.json>                    # [reads] what would be done
& .\mmp.exe --config-apply   <bundle.mmp.json> --values <site.values.json> --plan <fingerprint>   # [changes MMP's configuration]
```
The preview lists every entity (`create`, `same`, `skip_differs`, `error`) and ends with a fingerprint; apply takes
that fingerprint and does exactly that plan, or refuses if anything changed in between. It asks for the `admin`
password. Rows that exist and differ are left alone unless you add `--update` — and then the preview says first how
many signals would start again as unknown and how many open alerts would close. `error` lines give the path into the
bundle and a reason; fix the bundle or the values file and preview again. Steps 1 and 2 above (secrets, `http_allow`)
are still done by hand: a bundle carries no secret and no setting.

Check the result on 상황판: a signal that stays Gray says why (a reason code); `secret_env_missing` means step 1 was
not done for that name or MMP was not restarted.

## 6. When something is wrong  **[reads — except `--probe-host` and `--out`, which need a yes]**

The installed `mmp.exe` finds the installation's settings file by itself, from any folder.
```powershell
& 'C:\Program Files\MMP\mmp.exe' --diagnose                      # prints the share text; writes nothing
& 'C:\Program Files\MMP\mmp.exe' --diagnose --probe-host         # also checks PowerShell, DPAPI, permissions - for YOUR account
& 'C:\Program Files\MMP\mmp.exe' --diagnose --out "$env:TEMP\mmp-diag.txt"   # [writes one new file] with the last 2 000 log events
```
`--probe-host` starts one Windows PowerShell and tries DPAPI (a security product may record that; the first use can
create that account's DPAPI key) — and here it tells about the account you are signed in with; what the *task's* account may do is checked from
the installed MMP itself: 관리 → 진단 → 환경 점검 실행. `--out` refuses to write over an existing file; read the file
before it leaves the machine.
The first lines (`verdict.fail: …`, `verdict.warn: …`) are codes explained on 관리 → 진단 and in operations.md
("Diagnostics", "Start refusals"). The share text names no host, account, path or address; **the screen and the raw log
do** — send the text, never a screenshot or the log file.

## 7. Keeping it

| | |
|---|---|
| *(run these in `C:\Program Files\MMP`)* | |
| Stop / start | `.\ops\stop.ps1` (clean stop; `-Disable` to keep it stopped) · `Enable-ScheduledTask MMP; Start-ScheduledTask MMP` |
| Back up | `.\ops\backup.ps1` (copy-only, a new file each time) · prove it restores: `.\ops\restore-check.ps1 -File <file> -DbaUser <login>` · scheduled backups are the DBA's |
| Upgrade | from the **new** release folder (the only command here that is not run in the installation folder): `.\ops\upgrade.ps1` (backs up while the old one runs, keeps the old release in `prev\`) |
| Roll back | from the installation folder: `.\ops\rollback.ps1`; after a schema change it prints the restore the DBA must do first |
| Keep a copy of the configuration | `& .\mmp.exe --config-export <new file>` — the file names the site: it stays at the site |
| Change a setting | edit `C:\ProgramData\MMP\config\mmp.env` (operations.md "Settings and secrets"), then `.\ops\stop.ps1; Start-ScheduledTask MMP` |
| Remove | `.\ops\install-task.ps1 -Uninstall -PurgeSecrets` (task, settings file, secrets file); folders, database and logins are the site's to remove |

## For agents working at a site

- Run **[reads]** steps freely; before a **[changes …]** step, show the exact command and what it changes, and wait
  for the administrator's yes. Never type or echo a password yourself: the scripts prompt the person for it.
- Decide from the share block and exit codes, which are stable, not from the wording of console text.
- Do not copy anything from the machine into a place that leaves the site (a public issue, a web search, a model
  prompt outside the company's approval) — not a host name, not a log line, not a query.
- When a step fails with a code that is not in the tables above, look it up in operations.md before trying anything
  else; do not edit the database, the task or the machine variables by hand to get past it.
