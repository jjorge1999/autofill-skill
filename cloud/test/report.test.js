import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { createHandler } from '../src/index.js';
import { parseReport } from '../src/report.js';
import { testKeys, req } from './helpers.js';

const good = {
  days: [{ date: '2026-11-27', hcm: 'done', tempo: 'failed' }],
  weeks: [{ week_start: '2026-11-22', xm: 'done' }],
};

async function post(body, { token = true, key = 'test-report-key' } = {}) {
  const { getKey, sign } = await testKeys();
  const app = createHandler({ getKey });
  return app.fetch(req('/api/report', { method: 'POST', token: token ? await sign() : undefined, key, body }), env, {});
}

describe('parseReport', () => {
  it('accepts a valid report', () => expect(parseReport(good)).toEqual(good));
  it('accepts empty lists', () => expect(parseReport({})).toEqual({ days: [], weeks: [] }));
  it('rejects unknown statuses', () => expect(parseReport({ days: [{ date: '2026-11-27', hcm: 'ok', tempo: 'done' }] })).toBeNull());
  it('rejects bad dates', () => expect(parseReport({ weeks: [{ week_start: '27/11/2026', xm: 'done' }] })).toBeNull());
  it('rejects too many days', () => {
    const days = Array.from({ length: 32 }, () => ({ date: '2026-11-27', hcm: 'done', tempo: 'done' }));
    expect(parseReport({ days })).toBeNull();
  });
});

describe('POST /api/report', () => {
  it('403 without an Access token', async () => {
    expect((await post(good, { token: false })).status).toBe(403);
  });
  it('401 with a wrong report key', async () => {
    expect((await post(good, { key: 'wrong' })).status).toBe(401);
  });
  it('400 on invalid JSON', async () => {
    expect((await post('{not json')).status).toBe(400);
  });
  it('204 stores days, weeks and last_report_at; a second report overwrites', async () => {
    expect((await post(good)).status).toBe(204);
    expect((await post({ days: [{ date: '2026-11-27', hcm: 'pending', tempo: 'done' }] })).status).toBe(204);
    const day = await env.DB.prepare('SELECT hcm, tempo FROM days WHERE date = ?1').bind('2026-11-27').first();
    expect(day).toEqual({ hcm: 'pending', tempo: 'done' });
    const week = await env.DB.prepare('SELECT xm FROM weeks WHERE week_start = ?1').bind('2026-11-22').first();
    expect(week.xm).toBe('done');
    const meta = await env.DB.prepare("SELECT value FROM meta WHERE key = 'last_report_at'").first();
    expect(meta.value).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
  it('405 for GET', async () => {
    const { getKey, sign } = await testKeys();
    const res = await createHandler({ getKey }).fetch(req('/api/report', { token: await sign() }), env, {});
    expect(res.status).toBe(405);
  });
});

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
