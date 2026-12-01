import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { bannerFor, renderPage } from '../src/page.js';
import { createHandler } from '../src/index.js';
import { testKeys, req } from './helpers.js';

const FRI_1700 = Date.parse('2026-11-27T09:00:00Z'); // Fri 17:00 Manila
const day = (date, hcm, tempo = 'done') =>
  env.DB.prepare('INSERT INTO days (date, hcm, tempo, updated_at) VALUES (?1, ?2, ?3, ?4)').bind(date, hcm, tempo, 'x').run();

describe('bannerFor', () => {
  it('no report', () => expect(bannerFor(undefined, undefined, false).cls).toBe('failed'));
  it('failed', () => expect(bannerFor({ hcm: 'failed' }, undefined, false).cls).toBe('failed'));
  it('Friday with XM not done', () => expect(bannerFor({ hcm: 'done', tempo: 'done' }, 'failed', true).cls).toBe('failed'));
  it('pending', () => expect(bannerFor({ hcm: 'pending', tempo: 'done' }, undefined, false)).toEqual({ cls: 'pending', text: 'Needs your answer: HCM' }));
  it('all filed', () => expect(bannerFor({ hcm: 'done', tempo: 'done' }, 'done', true)).toEqual({ cls: 'done', text: 'All filed' }));
  it('tempo failed is red', () => expect(bannerFor({ hcm: 'done', tempo: 'failed' }, 'done', false).cls).toBe('failed'));
  it('tempo pending is amber', () => expect(bannerFor({ hcm: 'done', tempo: 'pending' }, 'done', false)).toEqual({ cls: 'pending', text: 'Needs your answer: Tempo' }));
  it('names every failing system in HCM, Tempo, XM order', () => {
    expect(bannerFor({ hcm: 'failed', tempo: 'done' }, 'failed', true)).toEqual({ cls: 'failed', text: 'Not filed: HCM, XM' });
    expect(bannerFor({ hcm: 'done', tempo: 'failed' }, 'done', false)).toEqual({ cls: 'failed', text: 'Not filed: Tempo' });
    expect(bannerFor({ hcm: 'failed', tempo: 'failed' }, 'done', false).text).toBe('Not filed: HCM, Tempo');
  });
  it('no report text kept', () => expect(bannerFor(undefined, undefined, false).text).toBe('Not filed - no report from your PC'));
});

describe('renderPage', () => {
  it('shows banner, 14 workday rows, XM only on Fridays, no-report rows, last report', async () => {
    await day('2026-11-27', 'done', 'done');
    await env.DB.prepare('INSERT INTO weeks (week_start, xm, updated_at) VALUES (?1, ?2, ?3)').bind('2026-11-22', 'done', 'x').run();
    await env.DB.prepare("INSERT INTO meta VALUES ('last_report_at', '2026-11-27T11:00:00.000Z')").run();
    const html = await renderPage(env.DB, FRI_1700);
    expect(html).toContain('All filed');
    expect((html.match(/<tr class="row">/g) || []).length).toBe(14);
    expect(html).toContain('Fri 2026-11-27');
    expect(html).toContain('Tue 2026-11-10'); // 14th workday back
    expect(html).toContain('No report');      // e.g. Thu 2026-11-26
    expect(html).toContain('Last report from PC: 2026-11-27 19:00 (Manila)');
    expect(html).not.toContain('<script');
  });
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
  it('before 16:30 the banner is about the previous workday', async () => {
    await day('2026-11-26', 'pending');
    const html = await renderPage(env.DB, Date.parse('2026-11-27T02:00:00Z')); // Fri 10:00
    expect(html).toContain('Needs your answer');
    expect(html).toContain('Thu 2026-11-26');
  });
});

describe('GET /', () => {
  it('403 without Access, 200 HTML with Access', async () => {
    const { getKey, sign } = await testKeys();
    const app = createHandler({ getKey, now: () => FRI_1700 });
    expect((await app.fetch(req('/'), env, {})).status).toBe(403);
    const res = await app.fetch(req('/', { token: await sign() }), env, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
