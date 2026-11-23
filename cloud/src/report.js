const STATUSES = new Set(['done', 'pending', 'failed']);
const ISO = /^\d{4}-\d{2}-\d{2}$/;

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
  }
  for (const w of weeks) {
    if (!w || !ISO.test(w.week_start) || !STATUSES.has(w.xm)) return null;
  }
  return {
    days: days.map(({ date, hcm, tempo }) => ({ date, hcm, tempo })),
    weeks: weeks.map(({ week_start, xm }) => ({ week_start, xm })),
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
    ...report.days.map((d) => env.DB.prepare(
      'INSERT INTO days (date, hcm, tempo, updated_at) VALUES (?1, ?2, ?3, ?4) ' +
      'ON CONFLICT(date) DO UPDATE SET hcm = ?2, tempo = ?3, updated_at = ?4',
    ).bind(d.date, d.hcm, d.tempo, at)),
    ...report.weeks.map((w) => env.DB.prepare(
      'INSERT INTO weeks (week_start, xm, updated_at) VALUES (?1, ?2, ?3) ' +
      'ON CONFLICT(week_start) DO UPDATE SET xm = ?2, updated_at = ?3',
    ).bind(w.week_start, w.xm, at)),
    env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('last_report_at', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1",
    ).bind(at),
  ]);
  return new Response(null, { status: 204 });
}
