# Verified status on the cloud page — design

Date: 2026-11-27
Status: approved in brainstorming (approach 1, "verified status wins, with fallback")
Builds on: 2026-11-23-cloud-status-watchdog-design.md

## Problem

The status page and the 19:30 watchdog use what the PC *believes* it filed (`autofile-state.json`
watermarks). If that belief is wrong (a filing that silently did not stick, a state file edited by hand,
a day filed before the watermark logic existed), the page says "Done" and no alert is sent.
`Get-FilingStatus.ps1` already reads the truth from HCM and XM; the page should show that truth.

## Non-goals

- The cloud still never talks to Infor or Tempo. All reading happens on the PC.
- No Infor text in the cloud: no HCM entry names, no Tempo issue ids, no descriptions.
- Tempo still never alerts.

## What the PC reads (end of every `Invoke-AutoFile.ps1` run)

| System | How | Result per item |
|---|---|---|
| HCM | the filing run's existing HCM step (already has the calendar open) exports the calendar entries **after** filing: `file-hcm.js --entries-out <f> --entries-from <d> --entries-to <d>` | per workday: `filed`, `leave`, `office`, `missing` |
| XM | one extra headless run `file-xm.js --list-weeks` (~1 min) | per week: `exists`, `missing` |
| Tempo | new read-only `file-tempo.js --totals <from> <to>` (one API call, no browser) prints `TOTALS {"yyyy-mm-dd": seconds}` | per workday: hours (number) |

The window is the same 21 days the report already covers.

HCM day value (computed on the PC, where WFH/office/leave is known):
- `filed`: a Telecommuting entry exists.
- `leave`: a leave or holiday entry exists (anything the HCM leave export classifies as leave, or a holiday).
- `office`: no entry, and the day is office (override `office`, or presence reading `office`).
- `missing`: no entry and the day is WFH or not yet known.

A system that could not be read (sign-in expired, timeout, browser error) gives `unknown` for all its items.
A run that does not open HCM at all (the `-Retry` no-op path) sends no `*_seen` fields; the Worker then keeps
the previous values. Reading never changes the run's result, exit code or notifications; a failure writes one
`verify <system> failed: <message>` line to `autofile.log`.

`Get-FilingStatus.ps1` reuses the same functions (new `AutoFile.Verify.ps1`) so the manual check and the
report agree.

## Report payload (additions)

```json
{"days":[{"date":"2026-11-27","hcm":"done","tempo":"done","hcm_seen":"filed","tempo_hours":8.25}],
 "weeks":[{"week_start":"2026-11-22","xm":"done","xm_seen":"exists"}]}
```

- `hcm_seen` in {filed, leave, office, missing, unknown}; `tempo_hours` a number 0..24 with at most 2
  decimals, or null (unknown); `xm_seen` in {exists, missing, unknown}. All optional.
- Validation otherwise unchanged (400 on bad values).

## Worker

Migration `0002_verified.sql`:

```sql
ALTER TABLE days  ADD COLUMN hcm_seen TEXT;
ALTER TABLE days  ADD COLUMN tempo_hours REAL;
ALTER TABLE days  ADD COLUMN seen_at TEXT;
ALTER TABLE weeks ADD COLUMN xm_seen TEXT;
ALTER TABLE weeks ADD COLUMN seen_at TEXT;
```

Upsert: `hcm`, `tempo`, `xm` as today; a `*_seen` / `tempo_hours` field present in the report overwrites
the column and sets `seen_at`; an absent field leaves the column as it is (`COALESCE`).

### Effective status (page and watchdog use the same function)

HCM for a day:
1. PC `hcm = pending` → pending (needs your answer), whatever was seen.
2. `hcm_seen` in {filed, leave, office} → done (verified).
3. `hcm_seen = missing` → failed (verified).
4. `hcm_seen` null/unknown → the PC's `hcm` (not verified).

XM for a week: `xm_seen = exists` → done (verified); `missing` → failed (verified); else the PC's `xm`.

Tempo for a day: `tempo_hours` known → done if ≥ 8, else failed (verified); else the PC's `tempo`.

### Page

- Badges as today, from the effective status; a verified badge carries a ✓, an unverified one the
  text "not verified".
- Tempo cell shows the hours when known (e.g. `8.25h ✓`).
- Footer adds "Last verified in Infor: <Manila time>" (newest `seen_at`).

### Watchdog

`reasonsFor` uses the effective status: HCM failed → "HCM: today not filed in HCM (checked)" when verified,
the current text otherwise; Friday XM the same way. Tempo still never alerts.

## Testing

- Worker (vitest): migration applies; report accepts/rejects the new fields; absent fields keep old values;
  effective-status table (each row above); page ✓ / "not verified" / Tempo hours; watchdog verified-missing
  alerts, verified-office does not, pending wins.
- PC (`Tests/Test-Verify.ps1`): HCM entries + overrides + presence → filed/leave/office/missing; unknown on
  read failure; payload carries the fields; no-op retry sends none.
- `file-tempo.js --totals`: test in `tempo/test/run-tests.js` (read-only, one GET, output format).
- `file-hcm.js --entries-from/--entries-to` after jobs: covered by the live run (the HCM mock test hangs).
- Live: deploy, run `Invoke-AutoFile.ps1 -Retry` and a full run, open the page and see ✓ on Nov days.
