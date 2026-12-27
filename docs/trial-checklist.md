# Trial checklist — MMP on one PC, synthetic data only

For a first look at MMP on a single Windows PC (Windows 10/11), before any real installation. The kit
(`ops\trial.ps1`) installs MMP so that it watches only what the kit itself makes — a small database with three
numbers in it, and MMP's own health address — lets you make an alert on purpose, checks what a script can check, and
takes everything away again. The real installation is another path: [site-guide.md](site-guide.md).

**Before you start**
- [ ] The owner of the PC and whoever decides about software on it agree to the trial.
- [ ] Nothing of the company is entered anywhere in it: no host names, no accounts, no data. The trial needs none.
- [ ] What you send back afterwards is **only the answer sheet at the end of this page and the share blocks** the kit
      prints (codes). No screenshots, no log files, no names.

What the kit does **not** do: it changes no setting of SQL Server, Windows services, the firewall, power options,
execution policy or any security product. It reports what it finds.

## 1. The SQL Server for the trial

The kit needs a SQL Server on this PC with three things: you are `sysadmin` through your Windows sign-in; SQL logins
are allowed ("mixed mode"); it listens on TCP at a fixed port. A stock SQL Server Express has the first and **not**
the other two. Set them once, in the SQL Server's own tools (this is a change to that SQL Server: yours to decide —
the kit will not do it):

- **When you install an Express for the trial**: in its setup choose *Custom*, and on the *Database Engine
  Configuration* page select **Mixed Mode** and type an `sa` password there (the trial never uses `sa`).
- **SQL logins on an existing instance**: SQL Server Management Studio → the server's Properties → Security →
  *SQL Server and Windows Authentication mode*.
- **TCP on a fixed port**: *SQL Server Configuration Manager* → SQL Server Network Configuration → Protocols →
  **TCP/IP: Enabled**; in its properties, tab *IP Addresses*, section **IPAll**: *TCP Port* `1433`, *TCP Dynamic Ports*
  empty.
- Restart the SQL Server service (Configuration Manager → SQL Server Services).

When the trial is over, uninstall the Express you installed for it the usual way (Apps → Installed apps).

## 2. Look, then install

Unblock the release zip **before** extracting it (Properties → Unblock). Open **Windows PowerShell as administrator**
in the extracted folder. If scripts are disabled: `powershell -ExecutionPolicy Bypass -File .\ops\trial.ps1 …` for that
one run, when that is allowed here.

- [ ] `.\ops\trial.ps1` — lists everything it would create and whether anything of that name exists already.
      Expect `step prereq ok` and `step collision ok nothing_left`.
      A named instance: `-SqlInstance .\SQLEXPRESS`; another port: `-SqlPort <port>`.

| `step prereq fail …` | Meaning |
|---|---|
| `sql_unreachable` | no SQL Server answered your Windows sign-in at `-SqlInstance` |
| `sql_not_sysadmin` | you are not `sysadmin` there |
| `sql_windows_auth_only` | SQL logins are not allowed (section 1) |
| `sql_tcp_off` | it does not answer on TCP `127.0.0.1:<port>` (section 1), or `-SqlPort` is another instance's |
| `sql_dynamic_port` | it has no fixed TCP port (section 1) |

- [ ] `.\ops\trial.ps1 -Install` — asks for one password: the web sign-in `admin` (12 characters or more; you choose
      it and type it in the browser). Every other password is made at random and never shown. Takes a few minutes.
      Expect the last share block to end with `step import ok` and `exit 0`.
- [ ] Open `http://localhost:8480/` **on this PC** (the trial answers nowhere else), sign in as `admin`.
      상황판 shows one service, `Trial`, and after about half a minute 「업무 1개 모두 정상」 and in its row 「필수 신호
      4개 모두 정상」 (until the first readings arrive it is 확인 불가).

## 3. An alert, on purpose

- [ ] `.\ops\trial.ps1 -Provoke red` — one synthetic number goes over its Red threshold. MMP reads it every 10 seconds
      and needs two readings in a row: within about a minute 상황판 shows `Trial` as **위험**, with the signal, its value and the
      new alert's number; one click on the number opens it in 알림.
- [ ] In 알림: open it, **확인** it with a note, look at the 인계 tab.
- [ ] `.\ops\trial.ps1 -Provoke clear` — within about a minute the signal is Green again and the alert is closed
      (it is under 이력).
- [ ] `.\ops\trial.ps1 -Provoke amber` then `clear` — `Trial` is **주의**, without an alert.

Answer `alert`: `ok` · `no_alert` (never appeared) · `no_close` (did not close) · `slow` (more than 3 minutes).

## 4. Does it look after itself?

- [ ] **Restart** the PC (다시 시작, not shut down). At the sign-in screen **wait three minutes**, note the time, then
      sign in and run `.\ops\trial.ps1 -Check`. It prints when the PC started and when MMP was first ready.
      Answer `boot`: `ok` (ready before you signed in) · `after_signin` · `not_started`.
- [ ] `.\ops\trial.ps1 -Check -Kill` — kills MMP's process and waits for Task Scheduler to bring it back (up to about
      two minutes). Expect `step kill ok`.
- [ ] With 상황판 open in the browser: in the installation folder (`cd 'C:\Program Files\MMP'`) run
      `.\ops\stop.ps1 -Disable`. That stops MMP altogether, the web page's server included: within about
      15 seconds a band across the page says 「서버에 연결할 수 없습니다」 and the time of the last answer. Then
      `Enable-ScheduledTask MMP; Start-ScheduledTask MMP`: the band goes within a minute.
      Answer `band`: `ok` · `no_band` · `stays`.
- [ ] Let the PC **sleep** for ten minutes (or close the lid), wake it. In a trial signal's chart (신호 → a signal)
      the ten minutes are a gap; collection goes on; a signal that was Green is Green. The platform's own entry may
      say it missed heartbeats — that is true and expected.
      Answer `sleep`: `ok` · `false_red` (a trial signal turned Red by itself) · `no_resume` (no new samples after waking).

## 5. Paper and the wall

- [ ] 보고 opens on **last month, which is empty** in a trial: use 「이번 달(잠정) 보기」 on the page. Print it from
      Edge (인쇄) to "Microsoft Print to PDF", and to a real printer if there is one. Look at: Korean text is whole
      (no boxes), the table fits the page width, the sign-off box (결재란) is there and goes away when unticked.
      Four signals fit on one page, so page breaks and the repeated table head are **not tested** by the trial.
      Answer `print`: `ok` · `glyphs` (broken characters) · `cut` (table cut at the side) · `no_signoff`.
- [ ] Open 전시 (the wall view, `#/wall/t1-summary`) full-screen on a second screen and leave it for 30 minutes. The clock in the corner
      runs, nothing scrolls, the time of the last data moves.
      Answer `wall`: `ok` · `scroll` · `frozen`.
- [ ] Did a security product show anything, ask anything or stop anything during install or run?
      Answer `edr`: `none` · `asked` · `blocked` (and at which step of which share block — the step's name only).

## 6. Take it away

- [ ] `.\ops\trial.ps1 -Remove` (from the release folder) — removes what `-Install` made, and only that: each object
      is checked against what the kit recorded when it made it; anything that is no longer the kit's is left alone and
      named. Expect `step remove ok nothing_left`. `-KeepLogs` keeps `C:\ProgramData\MMP\logs`.
- [ ] `.\ops\trial.ps1` again: no line says `EXISTS`.
- [ ] If `-Remove` says it **left something alone** (`step left warn left_not_ours`): that object has the kit's name but
      is not the one the kit made (or was changed since). It names it; look at it yourself, and run `-Remove` again
      when it is dealt with.
- [ ] If `-Remove` ends with `step remove fail profile_in_use`: Windows still holds the trial account's profile
      (it can, until the next start, even with nothing running as the account). Everything else is gone and the
      account is switched off. **Restart the PC and run `-Remove` again** — then expect `nothing_left`.
      Any other "still there" (a file in use): the same, restart and run it again. Its journal (`C:\ProgramData\MMP-trial`) stays until a run finds nothing left.
- [ ] Uninstall the SQL Server Express you installed for the trial, if you did.

What stays, because Windows and SQL Server write it themselves: event log entries, and SQL Server's own history.

## Answer sheet (send this, and the share blocks; nothing else)

```
MMP trial <version from a share block's first line>
windows: 10 | 11        sql: express <year>, default | named instance
alert:  ok | no_alert | no_close | slow
boot:   ok | after_signin | not_started
kill:   ok | fail
band:   ok | no_band | stays
sleep:  ok | false_red | no_resume
print:  ok | glyphs | cut | no_signoff        printer: pdf | pdf+paper
wall:   ok | scroll | frozen
edr:    none | asked | blocked
remove: ok | ok_after_restart | left
```
