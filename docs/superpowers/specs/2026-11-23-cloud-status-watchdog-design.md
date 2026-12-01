# Cloud status page and watchdog — design

Date: 2026-11-23
Status: approved in brainstorming, pending spec review

## Problem

Filing runs only on the PC. When the PC is off, offline, or a run fails at 16:30 and the 17:30/19:00
retries also fail, nothing tells the user until they look at HCM/XM days later (Oct 16 filed on Oct 20,
Nov 20 filed on Nov 23). The user wants a phone alert the same evening and a status page viewable from
the phone, hosted on Cloudflare, deployed with Wrangler, at no cost.

## Non-goals

- Filing in the cloud. Presence detection needs the PC's network, and Infor sessions/credentials must
  not leave the PC. The cloud side never talks to Infor.
- Storing WFH/office/leave details, names or any Infor data in the cloud.
- Alerting on Tempo (not set up yet; it would alert daily).

## Overview

One Cloudflare Worker, `inforautofill-status`, in a new `cloud/` folder (its own Wrangler project):

| Route | Purpose |
|---|---|
| `POST /api/report` | The PC reports the filing status after every run |
| `GET /` | Status page |
| `scheduled()` | Watchdog (19:30 Manila, Monday to Saturday; Saturday re-checks Friday) |

Storage: Cloudflare D1 (binding `DB`). Alerts: ntfy.sh push to a private random topic.
Protection: Cloudflare Access on the `workers.dev` hostname, plus checks inside the Worker.

### Files

```
cloud/
  wrangler.jsonc            name, main, compatibility_date, D1 binding DB, crons, preview_urls: false
  package.json              wrangler, vitest, @cloudflare/vitest-pool-workers, jose
  src/index.js              routes + scheduled handler (thin)
  src/report.js             validate + upsert a report
  src/watchdog.js           decide alerts for a date; send ntfy; record alert; cleanup
  src/page.js               render the status page HTML
  src/access.js             verify the Cf-Access-Jwt-Assertion token (jose, team certs, AUD)
  migrations/0001_init.sql  tables below
  test/*.test.js            vitest (workers pool)
AutoFile.Cloud.ps1          Send-CloudStatus + Get-CloudStatusPayload (PC side)
Set-CloudSecrets.ps1        one-time: stores report key + Access service token with DPAPI
Tests/Test-Cloud.ps1        PC-side tests
```

Changes to existing files: `Invoke-AutoFile.ps1` calls `Send-CloudStatus` at the end of every run
(including the `-Retry` no-op path); `config.json` gains `"cloud": {"url": "..."}`; README/GETTING-STARTED
get a short "Cloud status" section.

## Data model (D1)

```sql
CREATE TABLE days   (date TEXT PRIMARY KEY, hcm TEXT NOT NULL, tempo TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE weeks  (week_start TEXT PRIMARY KEY, xm TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE alerts (date TEXT PRIMARY KEY, sent_at TEXT NOT NULL, reason TEXT NOT NULL);
CREATE TABLE meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- last_report_at
```

- Status values: `done` (handled: filed, or nothing to file), `pending` (waiting for the user's
  WFH/office answer), `failed` (anything else not handled).
- Dates are `yyyy-mm-dd` in Asia/Manila; `week_start` is the Sunday of the Sun–Sat XM week.
- Rows older than 90 days are deleted by the scheduled handler.

## PC side: what is reported

`Send-CloudStatus` runs at the end of every `Invoke-AutoFile.ps1` run (16:30, retries, logon run),
after the state is saved. The payload is derived from `autofile-state.json` plus that run's unanswered
days, for workdays (config `workdays`) in the last 21 days (enough for the 14 workdays the page shows) up to the run's last counted day (today only
from `file_time` on, as for filing):

- HCM per day: `done` if `date <= hcmCoveredThrough`; else `pending` if the day was asked about and
  not answered in this run; else `failed`.
- Tempo per day: `done` if `date <= tempoCoveredThrough`, else `failed`.
- XM per week, for the current week (on Friday/Saturday) and the two previous weeks:
  `done` if in `xmWeeksDone`, else `failed`.

Body example:

```json
{"days":[{"date":"2026-11-27","hcm":"done","tempo":"failed"}],
 "weeks":[{"week_start":"2026-11-22","xm":"done"}]}
```

Request: `POST {cloud.url}/api/report`, headers `Authorization: Bearer <REPORT_KEY>`,
`CF-Access-Client-Id`, `CF-Access-Client-Secret`; timeout 10 s.

Secrets on the PC: `%LOCALAPPDATA%\InforAutofill\cloud-secrets.dpapi` (DPAPI CurrentUser, same approach
as `tempo-token.dpapi`), written by `Set-CloudSecrets.ps1`. If `cloud.url` or the secrets file is missing,
reporting is off and nothing is logged beyond one line per run.

Error handling: reporting is wrapped in try/catch and never changes the run's result, exit code or
notifications. A failure writes one `cloud report failed: <message>` line to `autofile.log`. Because the
retries resend the full state, a failed 16:30 report is corrected by 17:30/19:00.

## Worker

### `POST /api/report`

- Requires a valid Access token (see Protection) and `Authorization: Bearer` equal to `REPORT_KEY`
  (constant-time compare). Otherwise 401.
- Validates: dates match `^\d{4}-\d{2}-\d{2}$`, statuses in {done, pending, failed}, at most 31 days and
  5 weeks. Otherwise 400.
- Upserts `days` and `weeks`, sets `meta.last_report_at`. Returns 204.

### Watchdog (`scheduled()`)

Cron (UTC): `30 11 * * MON-SAT` (19:30 Manila, Monday to Saturday). Single cron because the account's free plan allows 5 cron triggers per account.

At 19:30 on a workday, for today (Manila date):
1. No `days` row for today → reason "no report from your PC today".
2. `hcm = pending` → "HCM: today needs your WFH/office answer".
3. `hcm = failed` → "HCM: today's filing failed - check autofile.log".
4. Friday only: this week's `weeks.xm` missing or not `done` → "XM: this week's timesheet not submitted".

If there is at least one reason and no `alerts` row for today: send one ntfy push with all reasons, then
insert the `alerts` row. Tempo is shown on the page but never alerts. HCM leave/holiday days are
reported as `done` by the PC, so they do not alert.

Saturday 19:30 run: re-evaluates Friday and sends only if Friday's alert is still unsent (ntfy failed on
Friday). Every scheduled run also deletes rows older than 90 days.

ntfy: `POST https://ntfy.sh/<NTFY_TOPIC>` with title "InforAutofill", priority high, a click link to the
status page. On a non-2xx response or network error the alert is not recorded, so a later run retries.
The topic name is a secret (it is the only protection of an ntfy.sh topic) and is never logged.

### Status page (`GET /`)

Server-rendered HTML, no scripts, phone-friendly, light/dark via `prefers-color-scheme`.

- Banner from the latest workday that should be reported (today from 16:30 Manila, otherwise the previous
  workday): green "All filed", amber "Needs your answer", red "Not filed" (failed or no report).
- Table of the last 14 workdays: date, HCM, Tempo, and XM on Fridays (from `weeks`), as badges;
  a missing row shows "no report".
- Footer: "Last report from PC: <Manila time>".

## Protection

- Cloudflare Access enabled on the Worker's `workers.dev` hostname. One Access application, two policies:
  "Allow" for the user's email (one-time PIN), "Service Auth" for one service token used by the PC.
- The Worker verifies `Cf-Access-Jwt-Assertion` on every route (signature against
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, `aud` = the application AUD, not expired)
  and returns 403 without it, so a misconfigured toggle cannot expose the page. Team domain and AUD are
  Worker vars.
- `preview_urls: false` so no second, unprotected hostname exists.
- Secrets via `wrangler secret put`: `REPORT_KEY`, `NTFY_TOPIC`. Never committed.

## Cost

All on free plans: Workers (100k requests/day), cron triggers, D1 (5 GB, 100k writes/day),
Cloudflare Zero Trust Free (up to 50 users; enabling it may ask to pick the Free plan and possibly a
payment card, $0), ntfy.sh. Expected use: about 5 reports and a few page views per day.

## Deployment

1. User: `npx wrangler login` (browser sign-in, once).
2. `npx wrangler d1 create inforautofill-status`, put the id in `wrangler.jsonc`.
3. `npx wrangler d1 migrations apply inforautofill-status --remote`.
4. `npx wrangler secret put REPORT_KEY` and `NTFY_TOPIC` (random values generated locally).
5. `npx wrangler deploy`.
6. User, dashboard: enable Access on the `workers.dev` route, add the email policy, create the service
   token and a Service Auth policy; copy team domain + AUD into `wrangler.jsonc` vars and redeploy.
7. PC: add `cloud.url` to `config.json`, run `Set-CloudSecrets.ps1`.
8. User: install the ntfy app and subscribe to the topic.

## Testing

- Worker (vitest + `@cloudflare/vitest-pool-workers`, local D1, fetch mock for ntfy and Access certs):
  report auth (no/invalid Access token → 403, wrong key → 401), validation (400), upsert; each watchdog
  reason; one push per day; ntfy failure → not recorded and retried; Friday XM rule; Tempo never alerts;
  Saturday catch-up; 90-day cleanup; page banner states and "no report" rows.
- PC (`Tests/Test-Cloud.ps1`, existing test style): payload derivation from sample states (covered,
  pending, failed, XM weeks, today before/after file_time); `Send-CloudStatus` with an unreachable URL
  returns without throwing and logs one line; missing config/secrets = off.
- Live: deploy, run `Invoke-AutoFile.ps1 -Retry` to send a real report, open the page through Access,
  trigger the watchdog once against today to receive a real test push.
