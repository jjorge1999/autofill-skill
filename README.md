# InforAutofill – Part 1: office / WFH detection

> New here? See [GETTING-STARTED.md](GETTING-STARTED.md) for the full end-to-end setup walkthrough.

Records whether your PC is on the office network several times each workday. The unattended filing task (see below) uses this log.

Detection uses only local network identity: the Wi-Fi SSID, the default gateway's MAC address, and DNS suffixes on wired adapters. It does **not** use your public IP, because a corporate VPN would make home look like the office.

## Setup (Windows)

1. Copy this folder to `C:\InforAutofill`.
2. **In the office, with the VPN off**, open PowerShell and run the following. Answer `Y` to save the office SSID, gateway MAC and DNS suffix to `config.json`:
   ```powershell
   cd C:\InforAutofill
   powershell -ExecutionPolicy Bypass -File .\Find-OfficeNetwork.ps1
   ```
3. Install the scheduled tasks. The presence check runs at `check_times` on `workdays` and also when you log on; the filing task is described under "Unattended filing":
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\Install-Scheduler.ps1
   ```
   To remove both, run `.\Install-Scheduler.ps1 -Uninstall`.
4. Check what the tool detects right now. This prints the result without logging it:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\Detect-Presence.ps1 -Show
   ```
5. View the per-day summary. The default range is the start of this month through today:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\Get-DailySummary.ps1
   powershell -ExecutionPolicy Bypass -File .\Get-DailySummary.ps1 -From 2025-06-01 -To 2025-06-30 -AsJson -JsonPath .\june.json
   ```

## Day status

| status    | meaning |
|-----------|---------|
| `office`  | at least one reading that day was on the office network |
| `wfh`     | at least one off-office network reading and no office readings |
| `unknown` | no readings (PC off, maybe leave), or offline only. The tool never guesses these days. |

Only readings taken before `file_time` (default 16:30) count: an evening reading never decides a day.

On Windows 11 24H2 and later, Windows only reports the Wi-Fi SSID when Location services are on. If they're off, detection still works through the gateway MAC that `Find-OfficeNetwork.ps1` saved.

Log: `%LOCALAPPDATA%\InforAutofill\presence.csv` (`log_path` in `config.json`).
Logic tests: `powershell -File .\Tests\Test-Logic.ps1`, `.\Tests\Test-Summary.ps1`, `.\Tests\Test-AutoFile.ps1`, `.\Tests\Test-Wrappers.ps1` (and `.\Tests\Test-UI.ps1`, which shows the question dialog for 3 seconds).

## Unattended filing

The `InforAutofill-File` scheduled task runs `Invoke-AutoFile.ps1` on workdays at `file_time` (default 16:30, set in `config.json`) and 2 minutes after you log on. It logs a fresh presence reading, files HCM "Telecommuting: Full Day" for work-from-home days, tops every worked weekday up to at least 8 h in Tempo (see [tempo/README.md](tempo/README.md)), and fills and submits the XM weekly timesheet.

A day is filed only once its readings are complete. Today counts only at or after `file_time`; a run before that (for example at logon) handles days up to yesterday. Friday's XM week also waits until Friday at `file_time`, and a Saturday or Monday logon catches it up.

| Case | Action | Asks you? |
|---|---|---|
| Workday is `wfh` | HCM: submit Telecommuting Full Day (plan 248) | No |
| Workday is `office` (includes mixed office + remote) | HCM: nothing, even if `hcm/overrides.json` says `wfh` (that override is ignored and reported) | No |
| Workday has a Vacation / Sick / Leave / holiday entry in HCM (pending or approved) | HCM: nothing. XM: leave, 8 h | No |
| Workday is `unknown` and has no HCM leave entry | Ask "WFH / Office / Leave"; the answer is saved to `hcm/overrides.json`; WFH then files HCM. "Leave" files nothing in HCM (file the leave yourself); XM counts it 8 h. The dialog closes by itself after 15 minutes, same as "Ask me later" | **Yes** |
| HCM day has an entry that is neither Telecommuting nor leave (e.g. Official Business) | Notification; that day's XM week is not filed until the day is set in `hcm/overrides.json` | No |
| HCM leave entry and a `wfh`/`office` override on the same day | XM: leave, 8 h (HCM leave wins; a leave-type override still wins over HCM) | No |
| Unanswered `unknown` day at XM time | XM: counted as worked, 9 h | No |
| Worked weekday (office, WFH or unanswered `unknown`) | Tempo: at least 8 h; missing hours go to the issues in `tempo/tempo.config.json`, a day already at 8 h+ is left alone; leave/holiday days get nothing | No |
| XM week has every weekday worked or leave (Friday at `file_time`, or a later catch-up) | XM: fill and **submit** | No |
| XM week already has a timesheet that is not an empty draft | Left alone; notification to check it in XM | No |
| HCM request or XM submit not confirmed on screen | Notification to check it; not counted as filed, retried next run | No |
| Days more than 14 days back (HCM) or weeks more than 2 weeks back (XM) not yet handled | Not filed; notification listing them (XM weeks reported once) | No |
| Infor session expired | Notification; an Edge window opens for SSO/MFA; the run continues after sign-in | Sign-in only |

Hours: a worked day is 9 h (ERP_M3_Experience 2 + ERP_M3_Maintenance 7), a leave day is 8 h (Personal Time Off And Holidays). Future days, office days and leave days are never filed in HCM.

- Run log: `%LOCALAPPDATA%\InforAutofill\autofile.log`. State: `%LOCALAPPDATA%\InforAutofill\autofile-state.json`.
- Preview (no browser, no dialog, no changes): `.\Invoke-AutoFile.ps1 -WhatIf` lists the day statuses (with overrides) and the days it would ask about. It does not open HCM or XM, so it cannot see HCM leave (a leave day may be listed as one it would ask about) and does not check XM.
- `-Force` reconsiders the last 14 days for HCM; XM weeks already filed stay done. `-Today` cannot be later than the real date.
- Remove all scheduled tasks: `.\Install-Scheduler.ps1 -Uninstall`

## Window

An optional window shows the state of things and drives filing. Run `.\Install-Ui.ps1` once; it adds an **InforAutofill** shortcut to the Desktop and the Start menu. Open it from either. `.\Install-Ui.ps1 -Uninstall` removes the shortcuts. Filing runs without the window.

- It shows today, this week with the HCM marks per day, and the XM line.
- **Preview** is read-only (the same as `Invoke-AutoFile.ps1 -WhatIf`). **File now** does real filing, exactly like the scheduled run: it can submit HCM requests and the XM timesheet and may ask you questions.
- Click a day to mark it WFH, Office or Leave. This writes `hcm\overrides.json`. An office reading still wins over a WFH mark, and a leave mark must still be filed in HCM yourself.
- The On/Off switch enables or disables all four scheduled tasks (`InforAutofill-PresenceCheck`, `InforAutofill-File`, `InforAutofill-FileRetry` and `InforAutofill-LoginCheck`), so Off stops scheduled filing.
- Settings: filing time (`file_time`) and the log folder.

## Cloud status page and alerts (optional)

`cloud/` is a Cloudflare Worker (free plan) that gives you a private status page and phone alerts.

- **Page:** a banner for the latest reportable day (green all filed, amber needs your answer, red not filed, naming HCM, Tempo or XM) and a table of the last 14 workdays with HCM, XM (Fridays) and Tempo status. The page is behind Cloudflare Access.
- **Verified:** at the end of each filing run the PC also reads what HCM, XM and Tempo actually hold. A cell with ✓ comes from that reading (it wins over the PC's own record, also for the 19:30 alert); "not verified" means the reading failed (e.g. expired sign-in) and the PC's record is shown. Runs that find nothing due (most 17:30/19:00 retries) do not re-read, so a day you filed by hand after 16:30 can still show red until the next run. Run `.\Get-FilingStatus.ps1 -From yyyy-MM-dd -To yyyy-MM-dd` to check any range directly.
- **Privacy:** the PC sends only done / pending / failed per system after every run, plus per day filed / leave / office / missing for HCM, Tempo hours, and per week exists / missing for XM - never entry names, issue ids or other Infor text.
- **Alerts:** at 19:30 Manila, Monday to Saturday (the Saturday run re-checks Friday) the Worker sends one ntfy push to your phone if HCM or the Friday XM week is not filed. Tempo shows on the page but never alerts.
- **Fixed times:** the 16:30 page cutoff and the 19:30 alert are set in `cloud/` and do not follow a changed `file_time`.
- **PC off:** on a holiday or leave day with the PC off there is no report, so you can get one "no report from your PC" push; ignore it.
- **Setup:** one time, see `GETTING-STARTED.md` section 7c.
- **Turn off:** set `"cloud": {"url": ""}` in `config.json`.
