# Verified Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The cloud status page and the 19:30 watchdog use what HCM, XM and Tempo actually hold (read by the PC at the end of every filing run), falling back to the PC's own belief only when a read failed.

**Architecture:** The PC reads HCM calendar entries (inside the existing HCM filing call), XM timesheet weeks (`file-xm.js --list-weeks`) and Tempo day totals (new `file-tempo.js --totals`), turns them into per-day/per-week values, and adds them as optional fields to the existing report. The Worker stores them in new D1 columns and computes an "effective status" used by both the page and the watchdog.

**Tech Stack:** Cloudflare Worker (JS, D1, vitest + @cloudflare/vitest-pool-workers), Node 18 scripts (Playwright for HCM/XM, fetch for Tempo), Windows PowerShell 5.1.

Spec: `docs/superpowers/specs/2026-11-27-verified-status-design.md`

## Global Constraints

- The cloud never talks to Infor or Tempo; all reading happens on the PC.
- No Infor text in the cloud: no HCM entry names, no Tempo issue ids, no descriptions. Only the values below.
- `hcm_seen` in {filed, leave, office, missing, unknown}; `tempo_hours` a number 0..24 (rounded to 2 decimals) or null; `xm_seen` in {exists, missing, unknown}. All optional in the report.
- An absent `*_seen` / `tempo_hours` field leaves the stored value unchanged.
- Effective HCM: PC `pending` wins → else `hcm_seen` filed/leave/office = done (verified) → `missing` = failed (verified) → else PC `hcm` (not verified).
- Effective XM: `exists` = done (verified), `missing` = failed (verified), else PC `xm`. Effective Tempo: hours known → done if ≥ 8 else failed (verified); else PC `tempo`.
- Tempo never alerts.
- Reading never changes a filing run's result, exit code or notifications; a failure writes one `verify <system> failed: <message>` line to `autofile.log`.
- Never commit `hcm/overrides.json`. Never print secrets (Tempo token, report key, service token).
- Windows PowerShell 5.1: no `??`, `?.`, ternary; unroll JSON arrays with `ForEach-Object { $_ }`.

---

### Task 1: Worker stores the verified fields

**Files:**
- Create: `cloud/migrations/0002_verified.sql`
- Modify: `cloud/src/report.js`
- Modify: `cloud/test/report.test.js`, `cloud/test/page.test.js:9,30`, `cloud/test/watchdog.test.js:16-17`

**Interfaces:**
- Produces: D1 columns `days.hcm_seen TEXT`, `days.tempo_hours REAL`, `days.seen_at TEXT`, `weeks.xm_seen TEXT`, `weeks.seen_at TEXT`. `parseReport(body)` returns days `{date,hcm,tempo[,hcm_seen][,tempo_hours]}` and weeks `{week_start,xm[,xm_seen]}` (optional keys only when present in the input).

- [ ] **Step 1: Migration**

`cloud/migrations/0002_verified.sql`:
```sql
ALTER TABLE days  ADD COLUMN hcm_seen TEXT;
ALTER TABLE days  ADD COLUMN tempo_hours REAL;
ALTER TABLE days  ADD COLUMN seen_at TEXT;
ALTER TABLE weeks ADD COLUMN xm_seen TEXT;
ALTER TABLE weeks ADD COLUMN seen_at TEXT;
```

- [ ] **Step 2: Fix positional inserts in existing tests** (the tables now have more columns)

`cloud/test/page.test.js` line 9 and `cloud/test/watchdog.test.js` line 16:
```js
env.DB.prepare('INSERT INTO days (date, hcm, tempo, updated_at) VALUES (?1, ?2, ?3, ?4)')
```
`cloud/test/page.test.js` line 30 and `cloud/test/watchdog.test.js` line 17:
```js
env.DB.prepare('INSERT INTO weeks (week_start, xm, updated_at) VALUES (?1, ?2, ?3)')
```

- [ ] **Step 3: Failing tests** — append to `cloud/test/report.test.js`:
```js
describe('verified fields', () => {
  const seen = {
    days: [{ date: '2026-11-27', hcm: 'done', tempo: 'done', hcm_seen: 'filed', tempo_hours: 8.25 }],
    weeks: [{ week_start: '2026-11-22', xm: 'done', xm_seen: 'exists' }],
  };
  it('parseReport keeps them', () => expect(parseReport(seen)).toEqual(seen));
  it('parseReport accepts tempo_hours null', () =>
    expect(parseReport({ days: [{ date: '2026-11-27', hcm: 'done', tempo: 'done', tempo_hours: null }] }).days[0].tempo_hours).toBeNull());
  it('rejects bad hcm_seen', () => expect(parseReport({ days: [{ date: '2026-11-27', hcm: 'done', tempo: 'done', hcm_seen: 'Sick Leave' }] })).toBeNull());
  it('rejects bad xm_seen', () => expect(parseReport({ weeks: [{ week_start: '2026-11-22', xm: 'done', xm_seen: 'yes' }] })).toBeNull());
  it('rejects tempo_hours out of range', () => expect(parseReport({ days: [{ date: '2026-11-27', hcm: 'done', tempo: 'done', tempo_hours: 25 }] })).toBeNull());
  it('rounds tempo_hours to 2 decimals', () =>
    expect(parseReport({ days: [{ date: '2026-11-27', hcm: 'done', tempo: 'done', tempo_hours: 8.3125 }] }).days[0].tempo_hours).toBe(8.31));
  it('stores them; a later report without them keeps them', async () => {
    expect((await post(seen)).status).toBe(204);
    expect((await post(good)).status).toBe(204);
    const d = await env.DB.prepare('SELECT hcm, hcm_seen, tempo_hours, seen_at FROM days WHERE date = ?1').bind('2026-11-27').first();
    expect(d.hcm).toBe('done');
    expect(d.hcm_seen).toBe('filed');
    expect(d.tempo_hours).toBe(8.25);
    expect(d.seen_at).toMatch(/^\d{4}-/);
    const w = await env.DB.prepare('SELECT xm_seen FROM weeks WHERE week_start = ?1').bind('2026-11-22').first();
    expect(w.xm_seen).toBe('exists');
  });
  it('a later report with new values overwrites them', async () => {
    await post(seen);
    await post({ days: [{ ...seen.days[0], hcm_seen: 'missing', tempo_hours: null }], weeks: [{ ...seen.weeks[0], xm_seen: 'unknown' }] });
    const d = await env.DB.prepare('SELECT hcm_seen, tempo_hours FROM days WHERE date = ?1').bind('2026-11-27').first();
    expect(d).toEqual({ hcm_seen: 'missing', tempo_hours: null });
  });
});
```

- [ ] **Step 4: Run** `cd cloud; npx vitest run test/report.test.js` — expect the new tests to FAIL (fields dropped / not rejected).

- [ ] **Step 5: Implement** in `cloud/src/report.js`:

Below `const ISO`:
```js
const HCM_SEEN = new Set(['filed', 'leave', 'office', 'missing', 'unknown']);
const XM_SEEN = new Set(['exists', 'missing', 'unknown']);
const okHours = (h) => h === null || (typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 24);
```
In `parseReport`, inside the day loop add:
```js
    if (d.hcm_seen !== undefined && !HCM_SEEN.has(d.hcm_seen)) return null;
    if (d.tempo_hours !== undefined && !okHours(d.tempo_hours)) return null;
```
inside the week loop add:
```js
    if (w.xm_seen !== undefined && !XM_SEEN.has(w.xm_seen)) return null;
```
Replace the `return { ... }` with:
```js
  return {
    days: days.map((d) => {
      const o = { date: d.date, hcm: d.hcm, tempo: d.tempo };
      if (d.hcm_seen !== undefined) o.hcm_seen = d.hcm_seen;
      if (d.tempo_hours !== undefined) o.tempo_hours = d.tempo_hours === null ? null : Math.round(d.tempo_hours * 100) / 100;
      return o;
    }),
    weeks: weeks.map((w) => {
      const o = { week_start: w.week_start, xm: w.xm };
      if (w.xm_seen !== undefined) o.xm_seen = w.xm_seen;
      return o;
    }),
  };
```
Replace the two upsert statements in `handleReport`:
```js
    ...report.days.map((d) => {
      const hasHcm = d.hcm_seen !== undefined ? 1 : 0;
      const hasTempo = d.tempo_hours !== undefined ? 1 : 0;
      return env.DB.prepare(
        'INSERT INTO days (date, hcm, tempo, updated_at, hcm_seen, tempo_hours, seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ' +
        'ON CONFLICT(date) DO UPDATE SET hcm = ?2, tempo = ?3, updated_at = ?4, ' +
        'hcm_seen = CASE WHEN ?8 = 1 THEN ?5 ELSE hcm_seen END, ' +
        'tempo_hours = CASE WHEN ?9 = 1 THEN ?6 ELSE tempo_hours END, ' +
        'seen_at = CASE WHEN ?8 = 1 OR ?9 = 1 THEN ?4 ELSE seen_at END',
      ).bind(d.date, d.hcm, d.tempo, at, hasHcm ? d.hcm_seen : null, hasTempo ? d.tempo_hours : null,
        hasHcm || hasTempo ? at : null, hasHcm, hasTempo);
    }),
    ...report.weeks.map((w) => {
      const has = w.xm_seen !== undefined ? 1 : 0;
      return env.DB.prepare(
        'INSERT INTO weeks (week_start, xm, updated_at, xm_seen, seen_at) VALUES (?1, ?2, ?3, ?4, ?5) ' +
        'ON CONFLICT(week_start) DO UPDATE SET xm = ?2, updated_at = ?3, ' +
        'xm_seen = CASE WHEN ?6 = 1 THEN ?4 ELSE xm_seen END, seen_at = CASE WHEN ?6 = 1 THEN ?3 ELSE seen_at END',
      ).bind(w.week_start, w.xm, at, has ? w.xm_seen : null, has ? at : null, has);
    }),
```

- [ ] **Step 6: Run** `cd cloud; npx vitest run` — all PASS.

- [ ] **Step 7: Commit**
```
git add cloud/migrations/0002_verified.sql cloud/src/report.js cloud/test/report.test.js cloud/test/page.test.js cloud/test/watchdog.test.js
git commit -m "feat(cloud): store verified hcm_seen / tempo_hours / xm_seen"
```

---

### Task 2: Effective status on the page and in the watchdog

**Files:**
- Create: `cloud/src/status.js`, `cloud/test/status.test.js`
- Modify: `cloud/src/page.js`, `cloud/src/watchdog.js`, `cloud/test/page.test.js`, `cloud/test/watchdog.test.js`

**Interfaces:**
- Consumes: Task 1 columns.
- Produces: `effectiveHcm(row) -> {status, verified} | null`, `effectiveXm(row) -> {status, verified} | null`, `effectiveTempo(row) -> {status, verified, hours} | null` where `status` in {done, pending, failed}. `row` is a D1 row (`days` row with `hcm, tempo, hcm_seen, tempo_hours`, or `weeks` row with `xm, xm_seen`) or undefined/null.

- [ ] **Step 1: Failing tests** `cloud/test/status.test.js`:
```js
import { describe, it, expect } from 'vitest';
import { effectiveHcm, effectiveXm, effectiveTempo } from '../src/status.js';

describe('effectiveHcm', () => {
  it('no row', () => expect(effectiveHcm(undefined)).toBeNull());
  it('pending wins over seen', () => expect(effectiveHcm({ hcm: 'pending', hcm_seen: 'filed' })).toEqual({ status: 'pending', verified: false }));
  for (const s of ['filed', 'leave', 'office']) {
    it(`${s} -> done verified`, () => expect(effectiveHcm({ hcm: 'failed', hcm_seen: s })).toEqual({ status: 'done', verified: true }));
  }
  it('missing -> failed verified even if PC says done', () => expect(effectiveHcm({ hcm: 'done', hcm_seen: 'missing' })).toEqual({ status: 'failed', verified: true }));
  it('unknown -> PC status', () => expect(effectiveHcm({ hcm: 'done', hcm_seen: 'unknown' })).toEqual({ status: 'done', verified: false }));
  it('null -> PC status', () => expect(effectiveHcm({ hcm: 'failed', hcm_seen: null })).toEqual({ status: 'failed', verified: false }));
});
describe('effectiveXm', () => {
  it('no row', () => expect(effectiveXm(null)).toBeNull());
  it('exists', () => expect(effectiveXm({ xm: 'failed', xm_seen: 'exists' })).toEqual({ status: 'done', verified: true }));
  it('missing', () => expect(effectiveXm({ xm: 'done', xm_seen: 'missing' })).toEqual({ status: 'failed', verified: true }));
  it('unknown', () => expect(effectiveXm({ xm: 'done', xm_seen: 'unknown' })).toEqual({ status: 'done', verified: false }));
});
describe('effectiveTempo', () => {
  it('8h done', () => expect(effectiveTempo({ tempo: 'failed', tempo_hours: 8 })).toEqual({ status: 'done', verified: true, hours: 8 }));
  it('7.5h failed', () => expect(effectiveTempo({ tempo: 'done', tempo_hours: 7.5 })).toEqual({ status: 'failed', verified: true, hours: 7.5 }));
  it('null -> PC', () => expect(effectiveTempo({ tempo: 'done', tempo_hours: null })).toEqual({ status: 'done', verified: false, hours: null }));
});
```

Add to `cloud/test/watchdog.test.js` (inside `describe('watchdog')`):
```js
  const seenDay = (date, hcm, hcmSeen) =>
    env.DB.prepare('INSERT INTO days (date, hcm, tempo, updated_at, hcm_seen) VALUES (?1, ?2, ?3, ?4, ?5)').bind(date, hcm, 'done', 'x', hcmSeen).run();
  it('verified missing alerts although the PC says done', async () => {
    await seenDay('2026-11-25', 'done', 'missing');
    const f = fakeFetch();
    expect((await run(WED_1930, f)).reasons).toEqual(['HCM: today not filed in HCM (checked)']);
  });
  it('verified office does not alert although the PC says failed', async () => {
    await seenDay('2026-11-25', 'failed', 'office');
    const f = fakeFetch();
    expect((await run(WED_1930, f)).sent).toBe(false);
  });
  it('verified missing XM week on Friday', async () => {
    await day('2026-11-27', 'done');
    await env.DB.prepare('INSERT INTO weeks (week_start, xm, updated_at, xm_seen) VALUES (?1, ?2, ?3, ?4)').bind('2026-11-22', 'done', 'x', 'missing').run();
    const f = fakeFetch();
    expect((await run(FRI_1930, f)).reasons).toEqual(["XM: this week's timesheet not found in XM (checked)"]);
  });
```

Add to `cloud/test/page.test.js` (inside the describe that renders the page; reuse its existing `day` helper and render call pattern — read the file first and follow it):
```js
  it('shows a check mark for verified cells, "not verified" otherwise, and Tempo hours', async () => {
    await env.DB.prepare('INSERT INTO days (date, hcm, tempo, updated_at, hcm_seen, tempo_hours, seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind('2026-11-26', 'done', 'failed', 'x', 'filed', 8.25, '2026-11-26T09:00:00.000Z').run();
    await day('2026-11-25', 'done', 'done');
    const html = await renderPage(env.DB, Date.parse('2026-11-27T09:00:00Z'));
    expect(html).toContain('8.25h ✓');
    expect(html).toContain('Done ✓');
    expect(html).toContain('not verified');
    expect(html).toContain('Last verified in Infor: 2026-11-26 17:00 (Manila)');
  });
```

- [ ] **Step 2: Run** `cd cloud; npx vitest run` — new tests FAIL (module missing).

- [ ] **Step 3: Implement** `cloud/src/status.js`:
```js
/** Effective statuses: what Infor/Tempo was seen to hold wins; otherwise what the PC believes. */
export function effectiveHcm(row) {
  if (!row) return null;
  if (row.hcm === 'pending') return { status: 'pending', verified: false };
  if (row.hcm_seen === 'filed' || row.hcm_seen === 'leave' || row.hcm_seen === 'office') return { status: 'done', verified: true };
  if (row.hcm_seen === 'missing') return { status: 'failed', verified: true };
  return { status: row.hcm, verified: false };
}

export function effectiveXm(row) {
  if (!row) return null;
  if (row.xm_seen === 'exists') return { status: 'done', verified: true };
  if (row.xm_seen === 'missing') return { status: 'failed', verified: true };
  return { status: row.xm, verified: false };
}

export function effectiveTempo(row) {
  if (!row) return null;
  if (typeof row.tempo_hours === 'number') return { status: row.tempo_hours >= 8 ? 'done' : 'failed', verified: true, hours: row.tempo_hours };
  return { status: row.tempo, verified: false, hours: null };
}
```

`cloud/src/watchdog.js` — import `effectiveHcm, effectiveXm` from `./status.js` and replace `reasonsFor`:
```js
export async function reasonsFor(db, date) {
  const reasons = [];
  const day = await db.prepare('SELECT hcm, hcm_seen FROM days WHERE date = ?1').bind(date).first();
  const h = effectiveHcm(day);
  if (!h) reasons.push('no report from your PC today');
  else if (h.status === 'pending') reasons.push('HCM: today needs your WFH/office answer');
  else if (h.status === 'failed') reasons.push(h.verified ? 'HCM: today not filed in HCM (checked)' : "HCM: today's filing failed - check autofile.log");
  if (weekday(date) === 5) {
    const x = effectiveXm(await db.prepare('SELECT xm, xm_seen FROM weeks WHERE week_start = ?1').bind(weekStart(date)).first());
    if (!x || x.status !== 'done') reasons.push(x && x.verified ? "XM: this week's timesheet not found in XM (checked)" : "XM: this week's timesheet not submitted");
  }
  return reasons;
}
```

`cloud/src/page.js`:
- import `{ effectiveHcm, effectiveXm, effectiveTempo }` from `./status.js`.
- Replace `badge`:
```js
function badge(eff) {
  if (!eff) return '<span class="b none">No report</span>';
  const label = eff.hours !== undefined && eff.hours !== null ? `${eff.hours.toFixed(2)}h` : (LABELS[eff.status] || eff.status);
  const tail = eff.verified ? ' ✓' : '';
  const nv = eff.verified ? '' : ' <span class="nv">not verified</span>';
  return `<span class="b ${esc(eff.status)}">${esc(label)}${tail}</span>${nv}`;
}
```
- `bannerFor` keeps its signature (it receives plain status strings).
- In `renderPage`: select the new columns and compute effective statuses:
```js
  const { results: dayRows } = await db.prepare('SELECT date, hcm, tempo, hcm_seen, tempo_hours FROM days WHERE date >= ?1 AND date <= ?2')
    .bind(oldest, latest).all();
  const { results: weekRows } = await db.prepare('SELECT week_start, xm, xm_seen FROM weeks WHERE week_start >= ?1')
    .bind(weekStart(oldest)).all();
  const meta = await db.prepare("SELECT value FROM meta WHERE key = 'last_report_at'").first();
  const seen = await db.prepare('SELECT MAX(s) AS v FROM (SELECT MAX(seen_at) AS s FROM days UNION ALL SELECT MAX(seen_at) FROM weeks)').first();
  const days = new Map(dayRows.map((r) => [r.date, r]));
  const weeks = new Map(weekRows.map((r) => [r.week_start, r]));

  const st = (e) => (e ? e.status : undefined);
  const latestRow = days.get(latest);
  const banner = bannerFor(latestRow ? { hcm: st(effectiveHcm(latestRow)), tempo: st(effectiveTempo(latestRow)) } : undefined,
    st(effectiveXm(weeks.get(weekStart(latest)))), weekday(latest) === 5);
  const rows = dates.map((d) => {
    const r = days.get(d);
    const xm = weekday(d) === 5 ? badge(effectiveXm(weeks.get(weekStart(d)))) : '<span class="dash">-</span>';
    return `<tr class="row"><td>${DAY_NAMES[weekday(d)]} ${d}</td><td>${badge(effectiveHcm(r))}</td><td>${xm}</td><td>${badge(effectiveTempo(r))}</td></tr>`;
  }).join('\n');
```
- CSS: add `.nv { color:var(--muted); font-size:11px; margin-left:4px; }`.
- Footer:
```html
<footer>Last report from PC: ${esc(meta ? manilaStamp(meta.value) : 'never')}<br>Last verified in Infor: ${esc(seen && seen.v ? manilaStamp(seen.v) : 'never')}</footer>
```

- [ ] **Step 4: Run** `cd cloud; npx vitest run` — all PASS (existing watchdog/page tests keep their texts because unverified rows fall back to the PC status).

- [ ] **Step 5: Commit**
```
git add cloud/src/status.js cloud/src/page.js cloud/src/watchdog.js cloud/test/status.test.js cloud/test/page.test.js cloud/test/watchdog.test.js
git commit -m "feat(cloud): page and watchdog use verified status, PC status as fallback"
```

---

### Task 3: `file-tempo.js --totals` (read-only day totals)

**Files:**
- Modify: `tempo/file-tempo.js`, `tempo/test/run-tests.js`

**Interfaces:**
- Produces: `node file-tempo.js --totals --from yyyy-mm-dd --to yyyy-mm-dd` (also via `run-tempo.ps1 -From .. -To .. --totals`) prints exactly one line `TOTALS {"yyyy-mm-dd": <hours>, ...}` (only dates with worklogs; hours rounded to 2 decimals), exit 0, `log.result = 'totals'`. Never posts.

- [ ] **Step 1: Failing test** — in `tempo/test/run-tests.js`, before the `// 11. helpers` block:
```js
  // 10b. --totals: read-only hours per day
  api = fakeApi([wl('2026-10-19', 101, 2), wl('2026-10-19', 999, 6.25), wl('2026-10-21', 202, 1.5)]);
  lines.length = 0;
  r = await run(['--totals', '--from', '2026-10-19', '--to', '2026-10-23', '--config', cfgFile], deps(api));
  assert.strictEqual(r.exitCode, EXIT.OK, JSON.stringify(r.log.error));
  assert.strictEqual(posts(api).length, 0);
  assert.strictEqual(api.calls.length, 1);
  assert.ok(lines.includes('TOTALS {"2026-10-19":8.25,"2026-10-21":1.5}'), lines.join('\n'));
  assert.strictEqual(r.log.result, 'totals');
  console.log('PASS  --totals prints hours per day, read-only');
```

- [ ] **Step 2: Run** `node tempo/test/run-tests.js` — FAIL (`Unknown argument: --totals`).

- [ ] **Step 3: Implement** in `tempo/file-tempo.js`:
- `flags`: add `'--totals': 'totals'`.
- Usage text: add line `'       node file-tempo.js --totals --from d --to d   (read-only: TOTALS {date: hours})\n'`.
- After the `if (opts.recent) { ... }` block, before `validateConfig(cfg);`:
```js
    if (opts.totals) {
      const from = parseIso(opts.from), to = parseIso(opts.to || opts.from);
      if (!from || !to) throw new TempoError('ARGS', '--totals needs --from (and --to) as yyyy-MM-dd');
      if (!cfg.authorAccountId) throw new TempoError('CONFIG', '--totals needs authorAccountId in tempo.config.json');
      const base = String(cfg.apiBaseUrl || 'https://api.tempo.io/4').replace(/\/+$/, '');
      const all = await fetchWorklogs(fetchImpl, base, `Bearer ${readToken(cfg, env)}`, cfg.authorAccountId, iso(from), iso(to));
      const byDay = {};
      for (const w of all) byDay[w.date] = (byDay[w.date] || 0) + w.seconds;
      const totals = {};
      for (const d of Object.keys(byDay).sort()) totals[d] = Math.round(byDay[d] / 36) / 100;
      out('TOTALS ' + JSON.stringify(totals));
      log.result = 'totals';
      return { exitCode: EXIT.OK, log };
    }
```

- [ ] **Step 4: Run** `node tempo/test/run-tests.js` — all PASS.

- [ ] **Step 5: Commit**
```
git add tempo/file-tempo.js tempo/test/run-tests.js
git commit -m "feat(tempo): read-only --totals (hours per day)"
```

---

### Task 4: HCM entries exported after filing, for a separate window

**Files:**
- Modify: `hcm/file-hcm.js` (usage ~line 63, `parseArgs` ~lines 69-97, `main` ~lines 844-900)

**Interfaces:**
- Produces: `--entries-out <path> [--entries-from d --entries-to d]`; the window defaults to `--from/--to`. The export now runs **after** the filing jobs (so it shows what this run filed). Output file unchanged: `{"yyyy-mm-dd": ["<entry text>", ...]}`. An export error is logged (`Calendar export failed: <msg>`) and does not change the jobs' results.

- [ ] **Step 1: parseArgs** — add cases:
```js
      case '--entries-from': a.entriesFrom = val(); break;
      case '--entries-to': a.entriesTo = val(); break;
```
extend the date check list to `['from', 'to', 'today', 'entriesFrom', 'entriesTo']` (message `--${k}` is fine), and replace the entries validation with:
```js
  if (a.entriesOut && !((a.entriesFrom && a.entriesTo) || (a.from && a.to))) throw new Error('--entries-out needs --entries-from/--entries-to or --from/--to');
```
- [ ] **Step 2: usage** — after the `--entries-out` lines add:
```
  --entries-from <d> --entries-to <d>  window for --entries-out (default --from/--to); read after filing
```
- [ ] **Step 3: main** — delete the `if (args.entriesOut) { ... }` block that sits before `const state = { strategy: null };` and insert after the `for (const job of jobs) { ... }` loop (still inside the `else` branch):
```js
        if (args.entriesOut) {
          const eFrom = args.entriesFrom || args.from, eTo = args.entriesTo || args.to;
          try {
            const entries = await exportEntries(frame, cfg, eFrom, eTo);
            fs.writeFileSync(path.resolve(args.entriesOut), JSON.stringify(entries, null, 2));
            log(`Entries ${eFrom}..${eTo}: ${Object.keys(entries).length} day(s) read`);
          } catch (e) {
            log(`Calendar export failed: ${e.message.split('\n')[0]}`);
          }
        }
```
- [ ] **Step 4: Verify** `node hcm/file-hcm.js --help` shows the new lines; `node -e "require('child_process')"` is not needed. Run the read-only live check: `.\Get-FilingStatus.ps1 -From 2026-11-16 -To 2026-11-27` — HCM column filled as before.
- [ ] **Step 5: Commit**
```
git add hcm/file-hcm.js
git commit -m "feat(hcm): --entries-from/--entries-to; entries exported after filing"
```

---

### Task 5: PC verification functions and payload fields

**Files:**
- Create: `AutoFile.Verify.ps1`, `Tests/Test-Verify.ps1`
- Modify: `AutoFile.Cloud.ps1` (`Get-CloudStatusPayload`)

**Interfaces:**
- Produces (in `AutoFile.Verify.ps1`, needs `AutoFile.Common.ps1` + `Presence.Common.ps1` dot-sourced):
  - `Get-HcmSeen -Dates [string[]] -Entries [hashtable] -Overrides [hashtable] -Presence [hashtable]` → `[hashtable]` date → filed|leave|office|missing.
  - `Get-XmSeen -WeekStarts [string[]] -Weeks [object[]]` (`Weeks` items have `start`, `end` iso strings) → `[hashtable]` week_start → exists|missing.
  - `Read-HcmEntries -Path` → `[hashtable]` date → `[string[]]`, or `$null` if the file is missing.
  - `Get-XmWeekList -NodeScript` → `[object[]]` (start,end,label) or `$null` on failure.
  - `Get-TempoTotals -TempoScript -From [datetime] -To [datetime]` → `[hashtable]` date → `[double]` hours, or `$null` on failure.
  - `Get-VerifiedStatus -From -To -Workdays -EntriesPath -Overrides -Presence -XmNodeScript -TempoScript [-Log]` → `@{ Hcm = <hashtable or $null>; Xm = <hashtable or $null>; TempoHours = <hashtable or $null> }` (`$null` = that system could not be read).
  - `Get-CloudStatusPayload ... [-Seen <that hashtable>]`: with `-Seen`, each day gets `hcm_seen` (map value, else `unknown`) and `tempo_hours` (map value, else 0 when Tempo was read; `$null` when not), each week gets `xm_seen` (map value, else `unknown`). Without `-Seen` the payload is unchanged.

- [ ] **Step 1: Failing tests** `Tests/Test-Verify.ps1`:
```powershell
# Verified status (no network). Run: powershell -File .\Tests\Test-Verify.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Presence.Common.ps1')
. (Join-Path $root 'AutoFile.Common.ps1')
. (Join-Path $root 'AutoFile.Cloud.ps1')
. (Join-Path $root 'AutoFile.Verify.ps1')

$script:failures = 0
function Assert-Equal($Expected, $Actual, [string]$Name) {
    if ("$Expected" -ceq "$Actual") { Write-Host "PASS  $Name" -ForegroundColor Green }
    else { Write-Host "FAIL  $Name  expected '$Expected' got '$Actual'" -ForegroundColor Red; $script:failures++ }
}

$entries = @{ '2026-11-23' = @('Telecommuting: Full Day'); '2026-11-24' = @('Sick Leave: Full Day'); '2026-11-16' = @('49th ASEAN Summit') }
$ov = @{ '2026-11-25' = 'office'; '2026-11-26' = 'wfh'; '2026-11-19' = 'skip' }
$pres = @{ '2026-11-27' = 'office'; '2026-11-20' = 'wfh'; '2026-11-26' = 'office' }
$h = Get-HcmSeen -Dates @('2026-11-23', '2026-11-24', '2026-11-16', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-20', '2026-11-19', '2026-11-18') -Entries $entries -Overrides $ov -Presence $pres
Assert-Equal 'filed' $h['2026-11-23'] 'Telecommuting entry = filed'
Assert-Equal 'leave' $h['2026-11-24'] 'leave entry = leave'
Assert-Equal 'leave' $h['2026-11-16'] 'holiday entry = leave'
Assert-Equal 'office' $h['2026-11-25'] 'office override, no entry = office'
Assert-Equal 'missing' $h['2026-11-26'] 'wfh override beats office reading = missing'
Assert-Equal 'office' $h['2026-11-27'] 'office reading, no entry = office'
Assert-Equal 'missing' $h['2026-11-20'] 'wfh reading, no entry = missing'
Assert-Equal 'office' $h['2026-11-19'] 'skip override = nothing expected'
Assert-Equal 'missing' $h['2026-11-18'] 'unknown day, no entry = missing'

$weeks = @([pscustomobject]@{ start = '2026-11-15'; end = '2026-11-21'; label = 'x' })
$x = Get-XmSeen -WeekStarts @('2026-11-15', '2026-11-22') -Weeks $weeks
Assert-Equal 'exists' $x['2026-11-15'] 'week in the list exists'
Assert-Equal 'missing' $x['2026-11-22'] 'week not in the list is missing'

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("verify-{0}.json" -f [guid]::NewGuid())
[IO.File]::WriteAllText($tmp, '{"2026-11-23":["Telecommuting: Full Day"],"2026-11-24":["A","B"]}')
$e = Read-HcmEntries -Path $tmp
Assert-Equal 'Telecommuting: Full Day' (@($e['2026-11-23']) -join '|') 'entries read'
Assert-Equal 'A|B' (@($e['2026-11-24']) -join '|') 'two entries kept as a list'
Remove-Item $tmp
Assert-Equal $true ($null -eq (Read-HcmEntries -Path $tmp)) 'missing file = $null'

function St { [pscustomobject]@{ startedOn = '2026-10-02'; hcmCoveredThrough = '2026-11-27'; tempoCoveredThrough = '2026-11-27'; xmWeeksDone = @('2026-11-22') } }
$seen = @{ Hcm = @{ '2026-11-27' = 'filed' }; TempoHours = @{ '2026-11-27' = 8.25 }; Xm = @{ '2026-11-22' = 'exists' } }
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen $seen
$fri = @($p.days | Where-Object { $_.date -eq '2026-11-27' })[0]
$thu = @($p.days | Where-Object { $_.date -eq '2026-11-26' })[0]
Assert-Equal 'filed' $fri.hcm_seen 'hcm_seen from the map'
Assert-Equal 'unknown' $thu.hcm_seen 'hcm_seen unknown when not in the map'
Assert-Equal 8.25 $fri.tempo_hours 'tempo hours'
Assert-Equal 0 $thu.tempo_hours 'no worklogs = 0h when Tempo was read'
Assert-Equal 'exists' (@($p.weeks | Where-Object { $_.week_start -eq '2026-11-22' })[0]).xm_seen 'xm_seen'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen @{ Hcm = $null; TempoHours = $null; Xm = $null }
Assert-Equal 'unknown' (@($p.days)[0]).hcm_seen 'HCM not read = unknown'
Assert-Equal $true ($null -eq (@($p.days)[0]).tempo_hours) 'Tempo not read = null'
Assert-Equal 'unknown' (@($p.weeks)[0]).xm_seen 'XM not read = unknown'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27')
Assert-Equal $false ((@($p.days)[0]).Contains('hcm_seen')) 'no -Seen = no fields'
$json = ConvertTo-Json -InputObject (Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen $seen) -Depth 5 -Compress
Assert-Equal $true ($json -match '"tempo_hours":8.25') 'serialises as a number'

if ($script:failures) { Write-Host "$script:failures failure(s)" -ForegroundColor Red; exit 1 }
Write-Host 'All verify tests passed' -ForegroundColor Green
```

- [ ] **Step 2: Run** `powershell -NoProfile -File .\Tests\Test-Verify.ps1` — FAIL (file missing).

- [ ] **Step 3: Implement** `AutoFile.Verify.ps1`:
```powershell
# Verified status: what HCM, XM and Tempo actually hold (docs/superpowers/specs/2026-11-27-verified-status-design.md).
# Only filed/leave/office/missing, exists/missing and hours leave this file - never entry text or issue ids.
# Needs Presence.Common.ps1 and AutoFile.Common.ps1 dot-sourced first.

function Get-HcmSeen {
    param([string[]]$Dates, [hashtable]$Entries = @{}, [hashtable]$Overrides = @{}, [hashtable]$Presence = @{})
    $out = @{}
    foreach ($d in $Dates) {
        $texts = @(@($Entries[$d]) | Where-Object { $_ })
        if (@($texts | Where-Object { $_ -match 'telecommut' }).Count) { $out[$d] = 'filed'; continue }
        if ($texts.Count) { $out[$d] = 'leave'; continue }   # leave, holidays and other entries: something is filed
        $ov = [string]$Overrides[$d]
        if ($ov -match '^(office|skip|none|ignore)$') { $out[$d] = 'office' }
        elseif (-not $ov -and [string]$Presence[$d] -eq 'office') { $out[$d] = 'office' }
        else { $out[$d] = 'missing' }   # WFH, unknown, or leave answered but not filed in HCM
    }
    return $out
}

function Get-XmSeen {
    param([string[]]$WeekStarts, [object[]]$Weeks = @())
    $out = @{}
    foreach ($ws in $WeekStarts) {
        $mon = ConvertTo-IsoDate ((ConvertFrom-IsoDate $ws).AddDays(1))
        $hit = @($Weeks | Where-Object { [string]$_.start -le $mon -and [string]$_.end -ge $mon })
        $out[$ws] = if ($hit.Count) { 'exists' } else { 'missing' }
    }
    return $out
}

function Read-HcmEntries {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $json = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    $map = @{}
    foreach ($p in $json.PSObject.Properties) { $map[$p.Name] = @($p.Value | ForEach-Object { [string]$_ }) }
    return $map
}

function Invoke-NodeLines {
    param([string]$Script, [string[]]$NodeArgs)
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& node $Script @NodeArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    return [pscustomobject]@{ Code = $code; Lines = $lines }
}

function Get-XmWeekList {
    param([string]$NodeScript)
    $r = Invoke-NodeLines -Script $NodeScript -NodeArgs @('--list-weeks', '--headless', '--non-interactive')
    $line = $r.Lines | Where-Object { $_ -like 'WEEKS *' } | Select-Object -Last 1
    if ($r.Code -ne 0 -or -not $line) { return $null }
    return ,@(($line.Substring(6) | ConvertFrom-Json) | ForEach-Object { $_ })   # 5.1 emits a JSON array as one object
}

function Get-TempoTotals {
    param([string]$TempoScript, [datetime]$From, [datetime]$To)
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& $TempoScript -From (ConvertTo-IsoDate $From) -To (ConvertTo-IsoDate $To) --totals *>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    $line = $lines | Where-Object { $_ -like 'TOTALS *' } | Select-Object -Last 1
    if ($code -ne 0 -or -not $line) { return $null }
    $json = $line.Substring(7) | ConvertFrom-Json
    $map = @{}
    foreach ($p in $json.PSObject.Properties) { $map[$p.Name] = [double]$p.Value }
    return $map
}

function Get-VerifiedStatus {
    param(
        [datetime]$From, [datetime]$To, [string[]]$Workdays = @('Mon', 'Tue', 'Wed', 'Thu', 'Fri'),
        [string]$EntriesPath, [hashtable]$Overrides = @{}, [hashtable]$Presence = @{},
        [string]$XmNodeScript, [string]$TempoScript, [scriptblock]$Log = { param($m) }
    )
    $dates = @(); $sundays = @()
    for ($d = $From.Date; $d -le $To.Date; $d = $d.AddDays(1)) {
        if (@($Workdays) -contains (Get-DayAbbrev $d)) { $dates += ConvertTo-IsoDate $d }
        $sun = ConvertTo-IsoDate ($d.AddDays(-[int]$d.DayOfWeek))
        if ($sundays -notcontains $sun) { $sundays += $sun }
    }
    $r = @{ Hcm = $null; Xm = $null; TempoHours = $null }
    try {
        $entries = Read-HcmEntries -Path $EntriesPath
        if ($null -eq $entries) { & $Log 'verify HCM failed: calendar entries were not exported' }
        else { $r.Hcm = Get-HcmSeen -Dates $dates -Entries $entries -Overrides $Overrides -Presence $Presence }
    } catch { & $Log "verify HCM failed: $($_.Exception.Message)" }
    try {
        $weeks = Get-XmWeekList -NodeScript $XmNodeScript
        if ($null -eq $weeks) { & $Log 'verify XM failed: timesheet weeks could not be read' }
        else { $r.Xm = Get-XmSeen -WeekStarts $sundays -Weeks $weeks }
    } catch { & $Log "verify XM failed: $($_.Exception.Message)" }
    try {
        $r.TempoHours = Get-TempoTotals -TempoScript $TempoScript -From $From -To $To
        if ($null -eq $r.TempoHours) { & $Log 'verify Tempo failed: totals could not be read' }
    } catch { & $Log "verify Tempo failed: $($_.Exception.Message)" }
    return $r
}
```

In `AutoFile.Cloud.ps1` `Get-CloudStatusPayload`: add parameter `[hashtable]$Seen = $null` and replace the two `+=` lines:
```powershell
        $day = [ordered]@{ date = $iso; hcm = $hcm; tempo = $tempo }
        if ($Seen) {
            $day.hcm_seen = if ($Seen.Hcm -and $Seen.Hcm.ContainsKey($iso)) { [string]$Seen.Hcm[$iso] } else { 'unknown' }
            $day.tempo_hours = if ($null -eq $Seen.TempoHours) { $null }
                               elseif ($Seen.TempoHours.ContainsKey($iso)) { [math]::Round([double]$Seen.TempoHours[$iso], 2) }
                               else { 0 }
        }
        $days += $day
```
```powershell
        $wk = [ordered]@{ week_start = $iso; xm = $(if ($done -contains $iso) { 'done' } else { 'failed' }) }
        if ($Seen) { $wk.xm_seen = if ($Seen.Xm -and $Seen.Xm.ContainsKey($iso)) { [string]$Seen.Xm[$iso] } else { 'unknown' } }
        $weeks += $wk
```

- [ ] **Step 4: Run** `powershell -NoProfile -File .\Tests\Test-Verify.ps1` and `powershell -NoProfile -File .\Tests\Test-Cloud.ps1` — all PASS.

- [ ] **Step 5: Commit**
```
git add AutoFile.Verify.ps1 AutoFile.Cloud.ps1 Tests/Test-Verify.ps1
git commit -m "feat: PC-side verified status (HCM/XM/Tempo) in the cloud payload"
```

---

### Task 6: Wire it into the filing run and Get-FilingStatus.ps1

**Files:**
- Modify: `Invoke-AutoFile.ps1` (lines ~36, ~46, ~89, ~171, ~195, end of the `try` before `} catch`, ~266)
- Modify: `Get-FilingStatus.ps1`

**Interfaces:**
- Consumes: Task 4 flags, Task 5 functions.

- [ ] **Step 1: Invoke-AutoFile.ps1**
- Dot-source after `AutoFile.Cloud.ps1`: `. (Join-Path $here 'AutoFile.Verify.ps1')`
- After `$leavePath = ...`: `$entriesPath = Join-Path $dataDir 'hcm-entries.json'`
- Line 89 becomes `$state = $null; $lastDay = $null; $pending = @(); $seen = $null   # read by the cloud report in finally`
- Before the first HCM call (line ~170, next to `Remove-Item -LiteralPath $leavePath`): `Remove-Item -LiteralPath $entriesPath -ErrorAction SilentlyContinue` and define
```powershell
    $verifyFrom = $lastDay.AddDays(-20)   # the 21 days the cloud report covers
    $entriesArgs = @('--entries-out', $entriesPath, '--entries-from', (ConvertTo-IsoDate $verifyFrom), '--entries-to', (ConvertTo-IsoDate $lastDay))
```
- Append `+ $entriesArgs` to `$hcmArgs` (line 171) and to the answered-days call's argument array (line 195), so the last HCM call of the run leaves the entries as they are after all filing.
- At the end of the `try` block (after the XM loop, before `} catch {` at ~line 260):
```powershell
    if (-not $WhatIf) {
        try {
            $presence = @{}
            foreach ($s in @(& (Join-Path $here 'Get-DailySummary.ps1') -From $verifyFrom -To $lastDay -ConfigPath $ConfigPath)) { $presence[[string]$s.date] = [string]$s.status }
            $seen = Get-VerifiedStatus -From $verifyFrom -To $lastDay -Workdays @($config.workdays) -EntriesPath $entriesPath `
                -Overrides (Read-JsonMap -Path $overridesPath) -Presence $presence `
                -XmNodeScript (Join-Path $here 'xm\file-xm.js') -TempoScript $tempoScript -Log { param($m) Write-RunLog $m }
            Write-RunLog ("verified: HCM {0}, XM {1}, Tempo {2}" -f $(if ($seen.Hcm) { 'read' } else { 'unknown' }), $(if ($seen.Xm) { 'read' } else { 'unknown' }), $(if ($null -ne $seen.TempoHours) { 'read' } else { 'unknown' }))
        } catch { Write-RunLog "verify failed: $($_.Exception.Message)"; $seen = $null }
    }
```
- Line ~266: `$payload = Get-CloudStatusPayload -State $state -LastDay $lastDay -Pending @($pending) -Workdays @($config.workdays) -Seen $seen`

- [ ] **Step 2: Get-FilingStatus.ps1** — dot-source `AutoFile.Common.ps1` and `AutoFile.Verify.ps1`; replace the HCM JSON parsing with `Read-HcmEntries`, the XM block with `Get-XmWeekList -NodeScript (Join-Path $here 'xm\file-xm.js')`, add `$tempo = Get-TempoTotals -TempoScript (Join-Path $here 'tempo\run-tempo.ps1') -From $fromDate -To $toDate` and a `Tempo` column (`'{0:0.00}h' -f hours`, `0.00h` when absent, `(not read)` when `$null`). Keep its own lock and output otherwise as is.

- [ ] **Step 3: Run all PC tests**
```
powershell -NoProfile -File .\Tests\Test-AutoFile.ps1
powershell -NoProfile -File .\Tests\Test-Cloud.ps1
powershell -NoProfile -File .\Tests\Test-Verify.ps1
```
All PASS.

- [ ] **Step 4: Live read-only check** `.\Get-FilingStatus.ps1 -From 2026-11-16 -To 2026-11-27` — HCM, XM and Tempo columns filled.

- [ ] **Step 5: Commit**
```
git add Invoke-AutoFile.ps1 Get-FilingStatus.ps1
git commit -m "feat: filing run verifies HCM/XM/Tempo and reports it to the status page"
```

---

### Task 7: Deploy and live check

- [ ] **Step 1:** `cd cloud; npx vitest run` — all PASS.
- [ ] **Step 2:** `npx wrangler d1 migrations apply inforautofill-status --remote` (applies 0002 only).
- [ ] **Step 3:** `npx wrangler deploy`.
- [ ] **Step 4:** From the repo root run `.\Invoke-AutoFile.ps1`; `autofile.log` shows `verified: HCM read, XM read, Tempo read` and `cloud report sent`.
- [ ] **Step 5:** Query D1: `npx wrangler d1 execute inforautofill-status --remote --command "SELECT date, hcm, hcm_seen, tempo_hours FROM days ORDER BY date DESC LIMIT 5"` — `hcm_seen` and `tempo_hours` filled. Open the page: ✓ marks, Tempo hours, "Last verified in Infor" footer.
- [ ] **Step 6:** Update `README.md` "Cloud status" section: the page shows ✓ when the value was read from Infor/Tempo, "not verified" when only the PC's record is known. Commit `docs: verified status on the cloud page`.
