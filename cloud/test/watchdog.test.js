import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { runWatchdog, cleanup } from '../src/watchdog.js';

const CRON = '30 11 * * MON-SAT';
const FRI_1930 = Date.parse('2026-11-27T11:30:00Z'); // Fri 27 Nov 19:30 Manila
const WED_1930 = Date.parse('2026-11-25T11:30:00Z');
const SAT_1930 = Date.parse('2026-11-28T11:30:00Z'); // Sat 28 Nov 19:30 Manila

function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return new Response(null, { status }); };
  return { fn, calls };
}
const day = (date, hcm, tempo = 'done') =>
  env.DB.prepare('INSERT INTO days (date, hcm, tempo, updated_at) VALUES (?1, ?2, ?3, ?4)').bind(date, hcm, tempo, 'x').run();
const week = (ws, xm) => env.DB.prepare('INSERT INTO weeks (week_start, xm, updated_at) VALUES (?1, ?2, ?3)').bind(ws, xm, 'x').run();
const run = (nowMs, f, cron = CRON) => runWatchdog(env, { cron, nowMs, fetchFn: f.fn });

describe('watchdog', () => {
  it('no report today -> one push, alert recorded', async () => {
    const f = fakeFetch();
    const r = await run(WED_1930, f);
    expect(r.reasons).toEqual(['no report from your PC today']);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe('https://ntfy.sh/test-topic');
    expect(f.calls[0].init.headers.Priority).toBe('high');
    expect(f.calls[0].init.headers.Click).toBe('https://status.example.com/');
    expect(await env.DB.prepare('SELECT date FROM alerts').first()).toEqual({ date: '2026-11-25' });
  });
  it('all done -> no push', async () => {
    await day('2026-11-27', 'done');
    await week('2026-11-22', 'done');
    const f = fakeFetch();
    expect((await run(FRI_1930, f)).sent).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
  it('HCM pending and failed have their own reasons', async () => {
    await day('2026-11-24', 'pending');
    await day('2026-11-25', 'failed');
    expect((await run(Date.parse('2026-11-24T11:30:00Z'), fakeFetch())).reasons)
      .toEqual(['HCM: today needs your WFH/office answer']);
    expect((await run(WED_1930, fakeFetch())).reasons)
      .toEqual(["HCM: today's filing failed - check autofile.log"]);
  });
  it('Friday: XM not done is a reason; Wednesday never checks XM', async () => {
    await day('2026-11-27', 'done');
    await week('2026-11-22', 'failed');
    expect((await run(FRI_1930, fakeFetch())).reasons).toEqual(["XM: this week's timesheet not submitted"]);
    await day('2026-11-25', 'done');
    expect((await run(WED_1930, fakeFetch())).reasons).toEqual([]);
  });
  it('Tempo failed alone never alerts', async () => {
    await day('2026-11-25', 'done', 'failed');
    const f = fakeFetch();
    await run(WED_1930, f);
    expect(f.calls).toHaveLength(0);
  });
  it('at most one push per day', async () => {
    const f = fakeFetch();
    await run(WED_1930, f);
    await run(WED_1930, f);
    expect(f.calls).toHaveLength(1);
  });
  it('ntfy failure is not recorded, so the next run retries', async () => {
    const bad = fakeFetch(500);
    expect((await run(WED_1930, bad)).sent).toBe(false);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM alerts').first()).toEqual({ n: 0 });
    const good = fakeFetch();
    expect((await run(WED_1930, good)).sent).toBe(true);
  });
  it('Saturday 19:30 re-evaluates Friday', async () => {
    const f = fakeFetch();
    const r = await run(SAT_1930, f, '30 11 * * MON-SAT');
    expect(r.date).toBe('2026-11-27');
    expect(r.reasons).toContain("XM: this week's timesheet not submitted");
    expect(f.calls).toHaveLength(1);
  });
  it('Saturday run with Friday already alerted -> no push', async () => {
    await env.DB.prepare('INSERT INTO alerts VALUES (?1, ?2, ?3)').bind('2026-11-27', 'x', 'y').run();
    const f = fakeFetch();
    expect((await run(SAT_1930, f)).sent).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
  it('Saturday run with Friday all done -> no push', async () => {
    await day('2026-11-27', 'done');
    await week('2026-11-22', 'done');
    const f = fakeFetch();
    const r = await run(SAT_1930, f);
    expect(r.date).toBe('2026-11-27');
    expect(r.sent).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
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
  it('cleanup deletes rows older than 90 days', async () => {
    await day('2026-08-01', 'done');
    await day('2026-11-20', 'done');
    await week('2026-08-02', 'done');
    await env.DB.prepare('INSERT INTO alerts VALUES (?1, ?2, ?3)').bind('2026-08-03', 'x', 'y').run();
    await cleanup(env.DB, '2026-11-27');
    const { results } = await env.DB.prepare('SELECT date FROM days').all();
    expect(results).toEqual([{ date: '2026-11-20' }]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM weeks').first()).toEqual({ n: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM alerts').first()).toEqual({ n: 0 });
  });
  it('cleanup still runs when the date is already alerted', async () => {
    await day('2026-08-01', 'done');
    await env.DB.prepare('INSERT INTO alerts VALUES (?1, ?2, ?3)').bind('2026-11-25', 'x', 'y').run();
    const f = fakeFetch();
    expect((await run(WED_1930, f)).sent).toBe(false);
    expect(f.calls).toHaveLength(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM days').first()).toEqual({ n: 0 });
  });
});
