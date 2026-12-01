const STATUSES = new Set(['done', 'pending', 'failed']);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const HCM_SEEN = new Set(['filed', 'leave', 'office', 'missing', 'unknown']);
const XM_SEEN = new Set(['exists', 'missing', 'unknown']);
const okHours = (h) => h === null || (typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 24);

function sameSecret(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

/** Valid report -> { days, weeks }; anything else -> null. Only done/pending/failed, no other data. */
export function parseReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const days = body.days === undefined ? [] : body.days;
  const weeks = body.weeks === undefined ? [] : body.weeks;
  if (!Array.isArray(days) || !Array.isArray(weeks) || days.length > 31 || weeks.length > 5) return null;
  for (const d of days) {
    if (!d || !ISO.test(d.date) || !STATUSES.has(d.hcm) || !STATUSES.has(d.tempo)) return null;
    if (d.hcm_seen !== undefined && !HCM_SEEN.has(d.hcm_seen)) return null;
    if (d.tempo_hours !== undefined && !okHours(d.tempo_hours)) return null;
  }
  for (const w of weeks) {
    if (!w || !ISO.test(w.week_start) || !STATUSES.has(w.xm)) return null;
    if (w.xm_seen !== undefined && !XM_SEEN.has(w.xm_seen)) return null;
  }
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
}

export async function handleReport(request, env, nowMs = Date.now()) {
  const auth = request.headers.get('Authorization') || '';
  if (!env.REPORT_KEY || !sameSecret(auth, `Bearer ${env.REPORT_KEY}`)) {
    return new Response('Unauthorized', { status: 401 });
  }
  let body;
  try { body = await request.json(); } catch { return new Response('Bad Request', { status: 400 }); }
  const report = parseReport(body);
  if (!report) return new Response('Bad Request', { status: 400 });

  const at = new Date(nowMs).toISOString();
  await env.DB.batch([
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
    env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('last_report_at', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1",
    ).bind(at),
  ]);
  return new Response(null, { status: 204 });
}
