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
