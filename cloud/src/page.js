import { addDays, isWorkday, weekday, weekStart, lastReportableWorkday } from './time.js';
import { effectiveHcm, effectiveXm, effectiveTempo } from './status.js';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LABELS = { done: 'Done', pending: 'Needs answer', failed: 'Failed' };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function badge(eff) {
  if (!eff) return '<span class="b none">No report</span>';
  const label = eff.hours !== undefined && eff.hours !== null ? `${eff.hours.toFixed(2)}h` : (LABELS[eff.status] || eff.status);
  const tail = eff.verified ? ' ✓' : '';
  const nv = eff.verified ? '' : ' <span class="nv">not verified</span>';
  return `<span class="b ${esc(eff.status)}">${esc(label)}${tail}</span>${nv}`;
}

export function bannerFor(day, xm, isFriday) {
  if (!day) return { cls: 'failed', text: 'Not filed - no report from your PC' };
  const failed = [];
  if (day.hcm === 'failed') failed.push('HCM');
  if (day.tempo === 'failed') failed.push('Tempo');
  if (isFriday && xm !== 'done') failed.push('XM');
  if (failed.length) return { cls: 'failed', text: `Not filed: ${failed.join(', ')}` };
  const pending = [];
  if (day.hcm === 'pending') pending.push('HCM');
  if (day.tempo === 'pending') pending.push('Tempo');
  if (pending.length) return { cls: 'pending', text: `Needs your answer: ${pending.join(', ')}` };
  return { cls: 'done', text: 'All filed' };
}

function manilaStamp(isoUtc) {
  const t = Date.parse(isoUtc);
  if (Number.isNaN(t)) return 'never';
  return `${new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')} (Manila)`;
}

export async function renderPage(db, nowMs = Date.now()) {
  const latest = lastReportableWorkday(nowMs);
  const dates = [];
  for (let d = latest; dates.length < 14; d = addDays(d, -1)) if (isWorkday(d)) dates.push(d);
  const oldest = dates[dates.length - 1];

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

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>InforAutofill Status</title>
<style>
:root { --bg:#f7f7f8; --fg:#1d1d1f; --muted:#6e6e73; --card:#fff; --line:#e3e3e6;
  --done:#1f7a3a; --done-bg:#e3f4e8; --pending:#8a5a00; --pending-bg:#fff1d6; --failed:#b3261e; --failed-bg:#fde7e5; --none:#6e6e73; --none-bg:#ececef; }
@media (prefers-color-scheme: dark) { :root { --bg:#111113; --fg:#ececf0; --muted:#9a9aa1; --card:#1b1b1e; --line:#2c2c31;
  --done:#7fd99a; --done-bg:#163222; --pending:#f3c062; --pending-bg:#3a2c0d; --failed:#ff8a80; --failed-bg:#3d1714; --none:#a1a1a8; --none-bg:#26262b; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:640px; margin:0 auto; padding:16px; }
h1 { font-size:18px; margin:4px 0 12px; }
.banner { border-radius:10px; padding:14px 16px; font-weight:600; margin-bottom:16px; }
.banner.done { background:var(--done-bg); color:var(--done); }
.banner.pending { background:var(--pending-bg); color:var(--pending); }
.banner.failed { background:var(--failed-bg); color:var(--failed); }
table { width:100%; border-collapse:collapse; background:var(--card); border-radius:10px; overflow:hidden; }
th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); font-size:14px; }
th { color:var(--muted); font-weight:500; }
.b { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; }
.b.done { background:var(--done-bg); color:var(--done); }
.b.pending { background:var(--pending-bg); color:var(--pending); }
.b.failed { background:var(--failed-bg); color:var(--failed); }
.b.none { background:var(--none-bg); color:var(--none); }
.dash { color:var(--muted); }
.nv { color:var(--muted); font-size:11px; margin-left:4px; }
footer { color:var(--muted); font-size:13px; margin-top:12px; }
</style>
</head>
<body>
<main>
<h1>InforAutofill status</h1>
<div class="banner ${banner.cls}">${esc(banner.text)} <span style="font-weight:400">(${DAY_NAMES[weekday(latest)]} ${latest})</span></div>
<table>
<thead><tr><th>Day</th><th>HCM</th><th>XM</th><th>Tempo</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<footer>Last report from PC: ${esc(meta ? manilaStamp(meta.value) : 'never')}<br>Last verified in Infor: ${esc(seen && seen.v ? manilaStamp(seen.v) : 'never')}</footer>
</main>
</body>
</html>`;
}
