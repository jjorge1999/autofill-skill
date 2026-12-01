import { manilaDate, addDays, weekday, weekStart, isWorkday } from './time.js';
import { effectiveHcm, effectiveXm } from './status.js';

/** Why `date` is not fully filed (empty = fine). Tempo is deliberately ignored. */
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

/** One ntfy push. True only on a 2xx. Never logs the topic (it is the topic's only protection). */
export async function sendNtfy(fetchFn, topic, date, reasons, pageUrl) {
  if (!topic) { console.error('watchdog: NTFY_TOPIC is not set'); return false; }
  const headers = { Title: `InforAutofill: ${date} not fully filed`, Priority: 'high', Tags: 'warning' };
  if (pageUrl) headers.Click = pageUrl;
  try {
    const res = await fetchFn(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers,
      body: reasons.map((r) => `- ${r}`).join('\n'),
    });
    if (!res.ok) { console.error(`watchdog: ntfy returned ${res.status}`); return false; }
    return true;
  } catch (e) {
    console.error(`watchdog: ntfy request failed: ${e.name}`);
    return false;
  }
}

export async function cleanup(db, today) {
  const cutoff = addDays(today, -90);
  await db.batch([
    db.prepare('DELETE FROM days WHERE date < ?1').bind(cutoff),
    db.prepare('DELETE FROM weeks WHERE week_start < ?1').bind(cutoff),
    db.prepare('DELETE FROM alerts WHERE date < ?1').bind(cutoff),
  ]);
}

/**
 * One cron (19:30 Manila, Mon-Sat). The date comes from the Manila day, not the cron string:
 * Mon-Fri check today; Saturday re-checks Friday (in case Friday's push failed). `cron` is accepted but ignored.
 */
export async function runWatchdog(env, { nowMs = Date.now(), fetchFn = fetch } = {}) {
  const today = manilaDate(nowMs);
  const date = weekday(today) === 6 ? addDays(today, -1) : today;
  try {
    return await alertFor(env, date, nowMs, fetchFn);
  } finally {
    // Housekeeping runs on every invocation but must never prevent or undo an alert.
    try {
      await cleanup(env.DB, today);
    } catch (e) {
      console.error('watchdog: cleanup failed: ' + (e.code || e.name));
    }
  }
}

async function alertFor(env, date, nowMs, fetchFn) {
  if (!isWorkday(date)) return { date, sent: false, reasons: [] };
  if (await env.DB.prepare('SELECT 1 FROM alerts WHERE date = ?1').bind(date).first()) {
    return { date, sent: false, reasons: [] };
  }
  const reasons = await reasonsFor(env.DB, date);
  if (!reasons.length) return { date, sent: false, reasons };
  const sent = await sendNtfy(fetchFn, env.NTFY_TOPIC, date, reasons, env.PAGE_URL);
  if (sent) {
    await env.DB.prepare('INSERT INTO alerts (date, sent_at, reason) VALUES (?1, ?2, ?3)')
      .bind(date, new Date(nowMs).toISOString(), reasons.join('; ')).run();
  }
  return { date, sent, reasons };
}
