# Cloud Status Page and Watchdog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Cloudflare Worker (D1 + cron) that receives the PC's filing status, shows it on an Access-protected status page, and pushes an ntfy alert at 19:30 Manila when a workday (or Friday's XM week) is not filed.

**Architecture:** New Wrangler project in `cloud/` with small ES modules (time, access, report, watchdog, page) wired by `src/index.js` through a `createHandler(deps)` factory so tests inject a local JWKS and a fake ntfy fetch. PC side: `AutoFile.Cloud.ps1` derives a done/pending/failed payload from `autofile-state.json` and `Invoke-AutoFile.ps1` posts it after every run; failures only log.

**Tech Stack:** Cloudflare Workers (JS modules), D1, Cron Triggers, Cloudflare Access, `jose`, Wrangler 4, Vitest 3.2 + `@cloudflare/vitest-pool-workers` 0.8; Windows PowerShell 5.1; ntfy.sh.

Spec: `docs/superpowers/specs/2026-11-23-cloud-status-watchdog-design.md`

## Global Constraints

- Everything must stay on free plans (Workers, D1, Cron Triggers, Zero Trust Free, ntfy.sh).
- The cloud never receives WFH/office/leave details, names, or Infor data: only `done` / `pending` / `failed` per day (HCM, Tempo) and per week (XM).
- Status values: exactly `done`, `pending`, `failed`.
- Dates `yyyy-mm-dd` in Asia/Manila (UTC+8, no DST); `week_start` is the Sunday of the Sun–Sat XM week.
- Crons (UTC): `30 11 * * MON-FRI` (19:30 Manila) and `0 1 * * SAT` (Saturday 09:00 Manila).
- Rows older than 90 days are deleted on every scheduled run.
- At most one ntfy push per date; Tempo never triggers an alert.
- Every Worker route requires a valid `Cf-Access-Jwt-Assertion` (403 otherwise); `POST /api/report` also requires `Authorization: Bearer <REPORT_KEY>` (401 otherwise).
- `preview_urls: false`. Secrets (`REPORT_KEY`, `NTFY_TOPIC`) only via `wrangler secret put` / `.dev.vars` (gitignored); never committed, never logged.
- PC reporting never changes a filing run's result, exit code, or notifications; failure = one `cloud report failed: ...` line in `autofile.log`. 10 s timeout.
- PowerShell code must run on Windows PowerShell 5.1 (no `??`, `?.`, ternary).

## File Structure

```
cloud/                         (new Wrangler project)
  package.json                 deps + scripts
  wrangler.jsonc               Worker config, D1 binding DB, crons, vars
  vitest.config.js             workers pool, D1 migrations, test bindings
  .gitignore                   node_modules, .wrangler, .dev.vars
  migrations/0001_init.sql     days, weeks, alerts, meta
  src/time.js                  Manila date helpers (pure)
  src/access.js                verifyAccess(request, env, getKey?)
  src/report.js                parseReport(body), handleReport(request, env, nowMs?)
  src/watchdog.js              reasonsFor, sendNtfy, cleanup, runWatchdog
  src/page.js                  bannerFor, renderPage(db, nowMs?)
  src/index.js                 createHandler(deps) + default export
  test/apply-migrations.js     setup file
  test/helpers.js              local RSA key, token signer, request builder
  test/time.test.js
  test/access.test.js
  test/report.test.js
  test/watchdog.test.js
  test/page.test.js
AutoFile.Cloud.ps1             Get-CloudStatusPayload, Read/Write-CloudSecrets, Send-CloudStatus
Set-CloudSecrets.ps1           one-time DPAPI secrets writer
Tests/Test-Cloud.ps1           PC-side tests
Invoke-AutoFile.ps1            (modify) report at end of every run
config.json                    (modify) "cloud": {"url": ""}
README.md                      (modify) "Cloud status" section
```

---

### Task 0: Commit the pending reliability fixes (prerequisite, needs the user's OK)

The working tree already holds uncommitted, tested fixes (presence check, sign-in check, evening retries). Task 7 edits `Invoke-AutoFile.ps1`, so they must be committed first or they get mixed into the cloud commit.

- [ ] **Step 1: Confirm with the user, then commit**

```bash
git add Detect-Presence.ps1 Get-DailySummary.ps1 Install-Scheduler.ps1 Invoke-AutoFile.ps1 Invoke-LoginCheck.ps1 config.json xm/file-xm.js xm/test/run-mock.js
git commit -m "fix: presence check under Task Scheduler, morning sign-in check, evening filing retries"
```

(`hcm/overrides.json` is the user's personal data; commit it only if the user says so.)

---

### Task 1: Scaffold the Wrangler project, D1 schema and time helpers

**Files:**
- Create: `cloud/package.json`, `cloud/wrangler.jsonc`, `cloud/vitest.config.js`, `cloud/.gitignore`, `cloud/migrations/0001_init.sql`, `cloud/src/time.js`, `cloud/test/apply-migrations.js`, `cloud/test/time.test.js`

**Interfaces:**
- Produces (`src/time.js`): `manilaNow(nowMs?) -> Date` (read with UTC getters), `manilaDate(nowMs?) -> 'yyyy-mm-dd'`, `addDays(iso, n) -> iso`, `weekday(iso) -> 0..6 (Sun=0)`, `isWorkday(iso) -> bool` (Mon–Fri), `weekStart(iso) -> iso Sunday`, `lastReportableWorkday(nowMs?) -> iso` (today if a workday and Manila time ≥ 16:30, else the previous workday).
- Produces: D1 tables `days(date, hcm, tempo, updated_at)`, `weeks(week_start, xm, updated_at)`, `alerts(date, sent_at, reason)`, `meta(key, value)`.
- Produces: test bindings `REPORT_KEY='test-report-key'`, `NTFY_TOPIC='test-topic'`, `ACCESS_TEAM_DOMAIN='team.example.com'`, `ACCESS_AUD='test-aud'`, `PAGE_URL='https://status.example.com/'`.

- [ ] **Step 1: Create `cloud/package.json`**

```json
{
  "name": "inforautofill-status",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "vitest run",
    "dev": "wrangler dev",
    "deploy": "wrangler deploy"
  },
  "dependencies": {
    "jose": "^5.9.6"
  },
  "devDependencies": {
    "@cloudflare/vitest-pool-workers": "~0.8.60",
    "vitest": "~3.2.4",
    "wrangler": "^4.20.0"
  }
}
```

- [ ] **Step 2: Create `cloud/wrangler.jsonc`**

```jsonc
{
  "name": "inforautofill-status",
  "main": "src/index.js",
  "compatibility_date": "2025-09-01",
  "workers_dev": true,
  // no second, unprotected *.workers.dev preview hostname
  "preview_urls": false,
  "triggers": { "crons": ["30 11 * * MON-FRI", "0 1 * * SAT"] },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "inforautofill-status",
      // replaced in Task 8 with the id printed by `wrangler d1 create`
      "database_id": "00000000-0000-0000-0000-000000000000",
      "migrations_dir": "migrations"
    }
  ],
  // filled in Task 8 after Cloudflare Access is enabled; empty = every request is refused (fail closed)
  "vars": { "ACCESS_TEAM_DOMAIN": "", "ACCESS_AUD": "", "PAGE_URL": "" }
}
```

- [ ] **Step 3: Create `cloud/.gitignore`**

```
node_modules/
.wrangler/
.dev.vars
```

- [ ] **Step 4: Create `cloud/migrations/0001_init.sql`**

```sql
CREATE TABLE days   (date TEXT PRIMARY KEY, hcm TEXT NOT NULL, tempo TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE weeks  (week_start TEXT PRIMARY KEY, xm TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE alerts (date TEXT PRIMARY KEY, sent_at TEXT NOT NULL, reason TEXT NOT NULL);
CREATE TABLE meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

- [ ] **Step 5: Create `cloud/vitest.config.js`**

```js
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import { fileURLToPath } from 'node:url';

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(fileURLToPath(new URL('./migrations', import.meta.url)));
  return {
    test: {
      setupFiles: ['./test/apply-migrations.js'],
      poolOptions: {
        workers: {
          singleWorker: true,
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: {
            bindings: {
              TEST_MIGRATIONS: migrations,
              REPORT_KEY: 'test-report-key',
              NTFY_TOPIC: 'test-topic',
              ACCESS_TEAM_DOMAIN: 'team.example.com',
              ACCESS_AUD: 'test-aud',
              PAGE_URL: 'https://status.example.com/',
            },
          },
        },
      },
    },
  };
});
```

- [ ] **Step 6: Create `cloud/test/apply-migrations.js`**

```js
import { applyD1Migrations, env } from 'cloudflare:test';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
```

- [ ] **Step 7: Write the failing test `cloud/test/time.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { manilaDate, addDays, weekday, isWorkday, weekStart, lastReportableWorkday } from '../src/time.js';

const at = (iso) => Date.parse(iso);

describe('time helpers (Asia/Manila, UTC+8)', () => {
  it('manilaDate rolls over at 16:00 UTC', () => {
    expect(manilaDate(at('2026-11-27T15:59:00Z'))).toBe('2026-11-27');
    expect(manilaDate(at('2026-11-27T16:00:00Z'))).toBe('2026-11-28');
  });
  it('addDays crosses months', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
  });
  it('weekday / isWorkday / weekStart', () => {
    expect(weekday('2026-11-27')).toBe(5); // Friday
    expect(isWorkday('2026-11-27')).toBe(true);
    expect(isWorkday('2026-11-28')).toBe(false); // Saturday
    expect(weekStart('2026-11-27')).toBe('2026-11-22');
    expect(weekStart('2026-11-22')).toBe('2026-11-22');
  });
  it('lastReportableWorkday: today only from 16:30 Manila', () => {
    expect(lastReportableWorkday(at('2026-11-27T08:29:00Z'))).toBe('2026-11-26'); // Fri 16:29
    expect(lastReportableWorkday(at('2026-11-27T08:30:00Z'))).toBe('2026-11-27'); // Fri 16:30
    expect(lastReportableWorkday(at('2026-11-28T04:00:00Z'))).toBe('2026-11-27'); // Sat noon
    expect(lastReportableWorkday(at('2026-11-30T01:00:00Z'))).toBe('2026-11-27'); // Mon 09:00
  });
});
```

- [ ] **Step 8: Install and run to see it fail**

Run: `cd cloud && npm install && npx vitest run test/time.test.js`
Expected: FAIL, `Failed to load url ../src/time.js` (file does not exist). If `npm install` cannot resolve `@cloudflare/vitest-pool-workers@~0.8.60`, install the newest `0.8.x` (`npm i -D @cloudflare/vitest-pool-workers@0.8`) — 0.8 is the line that pairs with Vitest 3.2 and `defineWorkersConfig`.

- [ ] **Step 9: Implement `cloud/src/time.js`**

```js
// Asia/Manila is UTC+8 all year (no DST), so a fixed offset is exact.
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Current Manila wall-clock time as a Date; read it with the getUTC* methods. */
export function manilaNow(nowMs = Date.now()) {
  return new Date(nowMs + MANILA_OFFSET_MS);
}

export function manilaDate(nowMs = Date.now()) {
  return manilaNow(nowMs).toISOString().slice(0, 10);
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday .. 6 = Saturday */
export function weekday(iso) {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

export function isWorkday(iso) {
  const w = weekday(iso);
  return w >= 1 && w <= 5;
}

/** Sunday of the Sun-Sat XM week containing iso. */
export function weekStart(iso) {
  return addDays(iso, -weekday(iso));
}

/** Today if it is a workday and Manila time is 16:30 or later (filing time), else the previous workday. */
export function lastReportableWorkday(nowMs = Date.now()) {
  const now = manilaNow(nowMs);
  let d = now.toISOString().slice(0, 10);
  const afterFileTime = now.getUTCHours() * 60 + now.getUTCMinutes() >= 16 * 60 + 30;
  if (isWorkday(d) && afterFileTime) return d;
  do { d = addDays(d, -1); } while (!isWorkday(d));
  return d;
}
```

- [ ] **Step 10: Run the test to see it pass**

Run: `cd cloud && npx vitest run test/time.test.js`
Expected: PASS (4 tests). The migration setup file also runs, proving the D1 binding and schema load.

- [ ] **Step 11: Commit**

```bash
git add cloud/package.json cloud/package-lock.json cloud/wrangler.jsonc cloud/vitest.config.js cloud/.gitignore cloud/migrations/0001_init.sql cloud/src/time.js cloud/test/apply-migrations.js cloud/test/time.test.js
git commit -m "feat(cloud): scaffold status Worker project, D1 schema and Manila time helpers"
```

---

### Task 2: Cloudflare Access token verification

**Files:**
- Create: `cloud/src/access.js`, `cloud/test/helpers.js`, `cloud/test/access.test.js`

**Interfaces:**
- Consumes: env vars `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`.
- Produces (`src/access.js`): `verifyAccess(request: Request, env, getKey?: JWTVerifyGetKey) -> Promise<boolean>`; `remoteKeySet(teamDomain) -> JWTVerifyGetKey` (cached `createRemoteJWKSet` of `https://<team>/cdn-cgi/access/certs`).
- Produces (`test/helpers.js`): `testKeys() -> Promise<{ getKey, sign(claims?, opts?) -> Promise<string> }>`; `req(path, { method?, token?, key?, body? }) -> Request`.

- [ ] **Step 1: Create `cloud/test/helpers.js`**

```js
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';

let cached;
/** Local RS256 key pair standing in for Cloudflare Access's signing keys. */
export async function testKeys() {
  if (cached) return cached;
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-kid', alg: 'RS256' };
  const getKey = createLocalJWKSet({ keys: [jwk] });
  const sign = (claims = {}, { aud = 'test-aud', iss = 'https://team.example.com', exp = '5m' } = {}) =>
    new SignJWT({ email: 'me@example.com', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(exp)
      .sign(privateKey);
  cached = { getKey, sign };
  return cached;
}

/** Build a request; token = Access JWT, key = REPORT_KEY for the Authorization header. */
export function req(path, { method = 'GET', token, key, body } = {}) {
  const headers = new Headers();
  if (token) headers.set('Cf-Access-Jwt-Assertion', token);
  if (key) headers.set('Authorization', `Bearer ${key}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(`https://status.example.com${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}
```

- [ ] **Step 2: Write the failing test `cloud/test/access.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { verifyAccess } from '../src/access.js';
import { testKeys, req } from './helpers.js';

describe('verifyAccess', () => {
  it('accepts a valid token for our team and AUD', async () => {
    const { getKey, sign } = await testKeys();
    expect(await verifyAccess(req('/', { token: await sign() }), env, getKey)).toBe(true);
  });
  it('rejects a request without the Access header', async () => {
    const { getKey } = await testKeys();
    expect(await verifyAccess(req('/'), env, getKey)).toBe(false);
  });
  it('rejects a token for another application (aud)', async () => {
    const { getKey, sign } = await testKeys();
    expect(await verifyAccess(req('/', { token: await sign({}, { aud: 'other-app' }) }), env, getKey)).toBe(false);
  });
  it('rejects a token from another team (iss)', async () => {
    const { getKey, sign } = await testKeys();
    expect(await verifyAccess(req('/', { token: await sign({}, { iss: 'https://evil.example.com' }) }), env, getKey)).toBe(false);
  });
  it('rejects an expired token', async () => {
    const { getKey, sign } = await testKeys();
    const token = await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 });
    expect(await verifyAccess(req('/', { token }), env, getKey)).toBe(false);
  });
  it('fails closed when Access is not configured', async () => {
    const { getKey, sign } = await testKeys();
    expect(await verifyAccess(req('/', { token: await sign() }), { ...env, ACCESS_AUD: '' }, getKey)).toBe(false);
  });
});
```

- [ ] **Step 3: Run to see it fail**

Run: `cd cloud && npx vitest run test/access.test.js`
Expected: FAIL, cannot load `../src/access.js`.

- [ ] **Step 4: Implement `cloud/src/access.js`**

```js
import { createRemoteJWKSet, jwtVerify } from 'jose';

const keySets = new Map();

/** Cloudflare Access public keys for a team, fetched and cached by jose. */
export function remoteKeySet(teamDomain) {
  if (!keySets.has(teamDomain)) {
    keySets.set(teamDomain, createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`)));
  }
  return keySets.get(teamDomain);
}

/**
 * True only for a request carrying a valid Access token for this application.
 * Fails closed: missing config, header, bad signature, wrong iss/aud or expiry all return false.
 */
export async function verifyAccess(request, env, getKey) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  try {
    await jwtVerify(token, getKey || remoteKeySet(env.ACCESS_TEAM_DOMAIN), {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
    });
    return true;
  } catch {
    return false;
  }
}
```

- [ ] **Step 5: Run to see it pass**

Run: `cd cloud && npx vitest run test/access.test.js`
Expected: PASS (6 tests).

- [ ] **Step 6: Commit**

```bash
git add cloud/src/access.js cloud/test/helpers.js cloud/test/access.test.js
git commit -m "feat(cloud): verify Cloudflare Access tokens, fail closed"
```

---

### Task 3: Report endpoint and request router

**Files:**
- Create: `cloud/src/report.js`, `cloud/src/index.js`, `cloud/test/report.test.js`

**Interfaces:**
- Consumes: `verifyAccess` (Task 2); D1 tables (Task 1).
- Produces (`src/report.js`): `parseReport(body) -> { days: {date,hcm,tempo}[], weeks: {week_start,xm}[] } | null`; `handleReport(request, env, nowMs?) -> Promise<Response>` (204 / 400 / 401).
- Produces (`src/index.js`): `createHandler(deps?: { getKey?, fetchFn?, now?: () => number }) -> { fetch(request, env, ctx), scheduled(controller, env, ctx) }`; `export default createHandler()`. Task 4 fills `scheduled`, Task 5 adds `GET /`.

- [ ] **Step 1: Write the failing test `cloud/test/report.test.js`**

```js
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
```

- [ ] **Step 2: Run to see it fail**

Run: `cd cloud && npx vitest run test/report.test.js`
Expected: FAIL, cannot load `../src/index.js`.

- [ ] **Step 3: Implement `cloud/src/report.js`**

```js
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
```

- [ ] **Step 4: Implement `cloud/src/index.js`**

```js
import { verifyAccess } from './access.js';
import { handleReport } from './report.js';

/** deps are for tests: getKey (Access JWKS), fetchFn (ntfy), now (clock). */
export function createHandler(deps = {}) {
  const now = deps.now || Date.now;
  return {
    async fetch(request, env) {
      if (!(await verifyAccess(request, env, deps.getKey))) return new Response('Forbidden', { status: 403 });
      const { pathname } = new URL(request.url);
      if (pathname === '/api/report') {
        if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
        return handleReport(request, env, now());
      }
      return new Response('Not Found', { status: 404 });
    },
    async scheduled() {},
  };
}

export default createHandler();
```

- [ ] **Step 5: Run to see it pass**

Run: `cd cloud && npx vitest run`
Expected: PASS (time, access, report suites).

- [ ] **Step 6: Commit**

```bash
git add cloud/src/report.js cloud/src/index.js cloud/test/report.test.js
git commit -m "feat(cloud): POST /api/report stores done/pending/failed status in D1"
```

---

### Task 4: Watchdog (cron), ntfy push and 90-day cleanup

**Files:**
- Create: `cloud/src/watchdog.js`, `cloud/test/watchdog.test.js`
- Modify: `cloud/src/index.js` (`scheduled`)

**Interfaces:**
- Consumes: `manilaDate`, `addDays`, `weekday`, `weekStart`, `isWorkday` (Task 1); D1 tables.
- Produces (`src/watchdog.js`): `SAT_CRON = '0 1 * * SAT'`; `reasonsFor(db, date) -> Promise<string[]>`; `sendNtfy(fetchFn, topic, date, reasons, pageUrl) -> Promise<boolean>`; `cleanup(db, today) -> Promise<void>`; `runWatchdog(env, { cron, nowMs, fetchFn }) -> Promise<{ date, sent: boolean, reasons: string[] }>`.

- [ ] **Step 1: Write the failing test `cloud/test/watchdog.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { runWatchdog, cleanup, SAT_CRON } from '../src/watchdog.js';

const WEEKDAY_CRON = '30 11 * * MON-FRI';
const FRI_1930 = Date.parse('2026-11-27T11:30:00Z'); // Fri 27 Nov 19:30 Manila
const WED_1930 = Date.parse('2026-11-25T11:30:00Z');
const SAT_0900 = Date.parse('2026-11-28T01:00:00Z');

function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return new Response(null, { status }); };
  return { fn, calls };
}
const day = (date, hcm, tempo = 'done') =>
  env.DB.prepare('INSERT INTO days VALUES (?1, ?2, ?3, ?4)').bind(date, hcm, tempo, 'x').run();
const week = (ws, xm) => env.DB.prepare('INSERT INTO weeks VALUES (?1, ?2, ?3)').bind(ws, xm, 'x').run();
const run = (nowMs, f, cron = WEEKDAY_CRON) => runWatchdog(env, { cron, nowMs, fetchFn: f.fn });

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
  it('Saturday catch-up re-evaluates Friday', async () => {
    const f = fakeFetch();
    const r = await run(SAT_0900, f, SAT_CRON);
    expect(r.date).toBe('2026-11-27');
    expect(r.reasons).toContain("XM: this week's timesheet not submitted");
    expect(f.calls).toHaveLength(1);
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
});
```

- [ ] **Step 2: Run to see it fail**

Run: `cd cloud && npx vitest run test/watchdog.test.js`
Expected: FAIL, cannot load `../src/watchdog.js`.

- [ ] **Step 3: Implement `cloud/src/watchdog.js`**

```js
import { manilaDate, addDays, weekday, weekStart, isWorkday } from './time.js';

export const SAT_CRON = '0 1 * * SAT';

/** Why `date` is not fully filed (empty = fine). Tempo is deliberately ignored. */
export async function reasonsFor(db, date) {
  const reasons = [];
  const day = await db.prepare('SELECT hcm FROM days WHERE date = ?1').bind(date).first();
  if (!day) reasons.push('no report from your PC today');
  else if (day.hcm === 'pending') reasons.push('HCM: today needs your WFH/office answer');
  else if (day.hcm === 'failed') reasons.push("HCM: today's filing failed - check autofile.log");
  if (weekday(date) === 5) {
    const wk = await db.prepare('SELECT xm FROM weeks WHERE week_start = ?1').bind(weekStart(date)).first();
    if (!wk || wk.xm !== 'done') reasons.push("XM: this week's timesheet not submitted");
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
    console.error(`watchdog: ntfy request failed: ${e.message}`);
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

/** Weekday cron checks today; the Saturday cron re-checks Friday (in case Friday's push failed). */
export async function runWatchdog(env, { cron, nowMs = Date.now(), fetchFn = fetch } = {}) {
  const today = manilaDate(nowMs);
  const date = cron === SAT_CRON ? addDays(today, -1) : today;
  await cleanup(env.DB, today);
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
```

- [ ] **Step 4: Wire `scheduled` in `cloud/src/index.js`**

Add the import at the top:

```js
import { runWatchdog } from './watchdog.js';
```

Replace `async scheduled() {},` with:

```js
    async scheduled(controller, env, ctx) {
      ctx.waitUntil(runWatchdog(env, {
        cron: controller.cron,
        nowMs: controller.scheduledTime,
        fetchFn: deps.fetchFn || fetch,
      }));
    },
```

- [ ] **Step 5: Run to see it pass**

Run: `cd cloud && npx vitest run`
Expected: PASS (all suites, 9 new watchdog tests).

- [ ] **Step 6: Commit**

```bash
git add cloud/src/watchdog.js cloud/src/index.js cloud/test/watchdog.test.js
git commit -m "feat(cloud): 19:30 watchdog with one ntfy push per day, Saturday catch-up, 90-day cleanup"
```

---

### Task 5: Status page

**Files:**
- Create: `cloud/src/page.js`, `cloud/test/page.test.js`
- Modify: `cloud/src/index.js` (add `GET /`)

**Interfaces:**
- Consumes: `addDays`, `isWorkday`, `weekday`, `weekStart`, `lastReportableWorkday` (Task 1).
- Produces (`src/page.js`): `bannerFor(day: {hcm}|undefined, xm: string|undefined, isFriday: boolean) -> { cls: 'done'|'pending'|'failed', text }`; `renderPage(db, nowMs?) -> Promise<string>` (HTML).

- [ ] **Step 1: Write the failing test `cloud/test/page.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { bannerFor, renderPage } from '../src/page.js';
import { createHandler } from '../src/index.js';
import { testKeys, req } from './helpers.js';

const FRI_1700 = Date.parse('2026-11-27T09:00:00Z'); // Fri 17:00 Manila
const day = (date, hcm, tempo = 'done') =>
  env.DB.prepare('INSERT INTO days VALUES (?1, ?2, ?3, ?4)').bind(date, hcm, tempo, 'x').run();

describe('bannerFor', () => {
  it('no report', () => expect(bannerFor(undefined, undefined, false).cls).toBe('failed'));
  it('failed', () => expect(bannerFor({ hcm: 'failed' }, undefined, false).cls).toBe('failed'));
  it('Friday with XM not done', () => expect(bannerFor({ hcm: 'done' }, 'failed', true).cls).toBe('failed'));
  it('pending', () => expect(bannerFor({ hcm: 'pending' }, undefined, false)).toEqual({ cls: 'pending', text: 'Needs your answer' }));
  it('all filed', () => expect(bannerFor({ hcm: 'done' }, 'done', true)).toEqual({ cls: 'done', text: 'All filed' }));
});

describe('renderPage', () => {
  it('shows banner, 14 workday rows, XM only on Fridays, no-report rows, last report', async () => {
    await day('2026-11-27', 'done', 'failed');
    await env.DB.prepare('INSERT INTO weeks VALUES (?1, ?2, ?3)').bind('2026-11-22', 'done', 'x').run();
    await env.DB.prepare("INSERT INTO meta VALUES ('last_report_at', '2026-11-27T11:00:00.000Z')").run();
    const html = await renderPage(env.DB, FRI_1700);
    expect(html).toContain('All filed');
    expect((html.match(/<tr class="row">/g) || []).length).toBe(14);
    expect(html).toContain('Fri 2026-11-27');
    expect(html).toContain('Mon 2026-11-10'); // 14th workday back
    expect(html).toContain('No report');      // e.g. Thu 2026-11-26
    expect(html).toContain('Last report from PC: 2026-11-27 19:00 (Manila)');
    expect(html).not.toContain('<script');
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
```

- [ ] **Step 2: Run to see it fail**

Run: `cd cloud && npx vitest run test/page.test.js`
Expected: FAIL, cannot load `../src/page.js`.

- [ ] **Step 3: Implement `cloud/src/page.js`**

```js
import { addDays, isWorkday, weekday, weekStart, lastReportableWorkday } from './time.js';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LABELS = { done: 'Done', pending: 'Needs answer', failed: 'Failed' };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function badge(status) {
  if (!status) return '<span class="b none">No report</span>';
  return `<span class="b ${esc(status)}">${esc(LABELS[status] || status)}</span>`;
}

export function bannerFor(day, xm, isFriday) {
  if (!day) return { cls: 'failed', text: 'Not filed - no report from your PC' };
  if (day.hcm === 'failed' || (isFriday && xm !== 'done')) return { cls: 'failed', text: 'Not filed' };
  if (day.hcm === 'pending') return { cls: 'pending', text: 'Needs your answer' };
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

  const { results: dayRows } = await db.prepare('SELECT date, hcm, tempo FROM days WHERE date >= ?1 AND date <= ?2')
    .bind(oldest, latest).all();
  const { results: weekRows } = await db.prepare('SELECT week_start, xm FROM weeks WHERE week_start >= ?1')
    .bind(weekStart(oldest)).all();
  const meta = await db.prepare("SELECT value FROM meta WHERE key = 'last_report_at'").first();
  const days = new Map(dayRows.map((r) => [r.date, r]));
  const weeks = new Map(weekRows.map((r) => [r.week_start, r.xm]));

  const banner = bannerFor(days.get(latest), weeks.get(weekStart(latest)), weekday(latest) === 5);
  const rows = dates.map((d) => {
    const r = days.get(d);
    const xm = weekday(d) === 5 ? badge(weeks.get(weekStart(d))) : '<span class="dash">-</span>';
    return `<tr class="row"><td>${DAY_NAMES[weekday(d)]} ${d}</td><td>${badge(r && r.hcm)}</td><td>${xm}</td><td>${badge(r && r.tempo)}</td></tr>`;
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
<footer>Last report from PC: ${esc(meta ? manilaStamp(meta.value) : 'never')}</footer>
</main>
</body>
</html>`;
}
```

- [ ] **Step 4: Add `GET /` to `cloud/src/index.js`**

Add the import:

```js
import { renderPage } from './page.js';
```

Insert before `return new Response('Not Found', { status: 404 });`:

```js
      if (pathname === '/' && request.method === 'GET') {
        return new Response(await renderPage(env.DB, now()), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
```

- [ ] **Step 5: Run to see it pass**

Run: `cd cloud && npx vitest run`
Expected: PASS (all suites).

- [ ] **Step 6: Commit**

```bash
git add cloud/src/page.js cloud/src/index.js cloud/test/page.test.js
git commit -m "feat(cloud): Access-protected status page with banner and 14-workday table"
```

---

### Task 6: PC-side payload, DPAPI secrets and sender

**Files:**
- Create: `AutoFile.Cloud.ps1`, `Set-CloudSecrets.ps1`, `Tests/Test-Cloud.ps1`

**Interfaces:**
- Consumes: `ConvertTo-IsoDate`, `ConvertFrom-IsoDate` (`AutoFile.Common.ps1`), `Get-DayAbbrev` (`Presence.Common.ps1`); state object with `startedOn`, `hcmCoveredThrough`, `tempoCoveredThrough`, `xmWeeksDone`.
- Produces:
  - `Get-CloudStatusPayload -State <obj> -LastDay <datetime> [-Pending <string[]>] [-Workdays <string[]>] [-DaysBack 14]` → ordered hashtable `@{ days = @(@{date;hcm;tempo}...); weeks = @(@{week_start;xm}...) }`
  - `Get-CloudSecretsPath` → `%LOCALAPPDATA%\InforAutofill\cloud-secrets.dpapi`
  - `Write-CloudSecrets -Secrets <obj{reportKey;accessClientId;accessClientSecret}> [-Path]`, `Read-CloudSecrets [-Path]` → object or `$null`
  - `Send-CloudStatus -Config <obj> -Payload <obj> [-Log <scriptblock>] [-SecretsPath] [-TimeoutSec 10]` → `$true` only on HTTP 204; never throws.

Status rules (spec, plus one refinement): HCM `done` if date ≤ `hcmCoveredThrough`; otherwise `pending` if an unanswered day of this run is on or before it (the coverage watermark cannot pass an unanswered day, so later days wait on it too); otherwise `failed`. Tempo `done` if ≤ `tempoCoveredThrough`, else `failed`. XM: the two previous weeks, plus the current week when `LastDay` is Friday/Saturday, never before the week of `startedOn`; `done` if in `xmWeeksDone`, else `failed`.

- [ ] **Step 1: Write the failing test `Tests/Test-Cloud.ps1`**

```powershell
# Cloud status payload + sender (no real network). Run: powershell -File .\Tests\Test-Cloud.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Presence.Common.ps1')
. (Join-Path $root 'AutoFile.Common.ps1')
. (Join-Path $root 'AutoFile.Cloud.ps1')

$script:failures = 0
function Assert-Equal($Expected, $Actual, [string]$Name) {
    if ("$Expected" -ceq "$Actual") { Write-Host "PASS  $Name" -ForegroundColor Green }
    else { Write-Host "FAIL  $Name  expected '$Expected' got '$Actual'" -ForegroundColor Red; $script:failures++ }
}
function D([string]$s) { ConvertFrom-IsoDate $s }
function St($covered, $tempo, $done, $started = '2026-10-02') {
    [pscustomobject]@{ startedOn = $started; hcmCoveredThrough = $covered; tempoCoveredThrough = $tempo; xmWeeksDone = @($done) }
}
function DayOf($p, $date) { @($p.days | Where-Object { $_.date -eq $date })[0] }

# Friday 2026-11-27, everything covered, this week done
$p = Get-CloudStatusPayload -State (St '2026-11-27' '2026-11-20' @('2026-11-08', '2026-11-15', '2026-11-22')) -LastDay (D '2026-11-27')
Assert-Equal 10 @($p.days).Count '14 days back = 10 workdays'
Assert-Equal '2026-11-16' @($p.days)[0].date 'oldest workday first'
Assert-Equal 'done' (DayOf $p '2026-11-27').hcm 'covered day is done'
Assert-Equal 'failed' (DayOf $p '2026-11-27').tempo 'tempo past its watermark is failed'
Assert-Equal 'done' (DayOf $p '2026-11-20').tempo 'tempo within watermark is done'
Assert-Equal '2026-11-08,2026-11-15,2026-11-22' (($p.weeks | ForEach-Object { $_.week_start }) -join ',') 'Friday reports current + 2 previous weeks'
Assert-Equal 'done,done,done' (($p.weeks | ForEach-Object { $_.xm }) -join ',') 'weeks done'

# Friday unanswered: covered through Thursday, Friday pending
$p = Get-CloudStatusPayload -State (St '2026-11-26' '2026-11-26' @('2026-11-08', '2026-11-15')) -LastDay (D '2026-11-27') -Pending @('2026-11-27')
Assert-Equal 'pending' (DayOf $p '2026-11-27').hcm 'unanswered day is pending'
Assert-Equal 'failed' @($p.weeks)[-1].xm 'XM week not done is failed'

# earlier pending day blocks later days: they are pending, not failed
$p = Get-CloudStatusPayload -State (St '2026-11-24' '2026-11-24' @()) -LastDay (D '2026-11-26') -Pending @('2026-11-25')
Assert-Equal 'pending' (DayOf $p '2026-11-26').hcm 'day after a pending day is pending'

# run failed (no pending): uncovered day is failed
$p = Get-CloudStatusPayload -State (St '2026-11-25' '2026-11-25' @()) -LastDay (D '2026-11-26')
Assert-Equal 'failed' (DayOf $p '2026-11-26').hcm 'uncovered, not pending = failed'

# Wednesday: current week not reported; nothing before startedOn
$p = Get-CloudStatusPayload -State (St '2026-11-25' '2026-11-25' @() '2026-11-20') -LastDay (D '2026-11-25')
Assert-Equal '2026-11-15' (($p.weeks | ForEach-Object { $_.week_start }) -join ',') 'midweek: only weeks from startedOn, not current'
Assert-Equal '2026-11-20' @($p.days)[0].date 'no days before startedOn'

# JSON keeps arrays even with one element
$p = Get-CloudStatusPayload -State (St '2026-11-23' '2026-11-23' @() '2026-11-23') -LastDay (D '2026-11-23')
$json = ConvertTo-Json -InputObject $p -Depth 5 -Compress
Assert-Equal '{"days":[{"date":"2026-11-23","hcm":"done","tempo":"done"}],"weeks":[]}' $json 'single-day JSON shape'

# secrets round trip (DPAPI)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("cloud-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
$secPath = Join-Path $tmp 'cloud-secrets.dpapi'
Write-CloudSecrets -Secrets ([pscustomobject]@{ reportKey = 'k'; accessClientId = 'id'; accessClientSecret = 's' }) -Path $secPath
Assert-Equal 'id' (Read-CloudSecrets -Path $secPath).accessClientId 'secrets round trip'
Assert-Equal $true ([IO.File]::ReadAllText($secPath) -notmatch 'accessClientId') 'secrets file is encrypted'

# sender: off without config, logs without secrets, never throws on network error
$script:logged = @()
$log = { param($m) $script:logged += $m }
$payload = [ordered]@{ days = @(); weeks = @() }
Assert-Equal $false (Send-CloudStatus -Config ([pscustomobject]@{}) -Payload $payload -Log $log -SecretsPath $secPath) 'no cloud.url = off'
Assert-Equal 0 $script:logged.Count 'off logs nothing'
$cfg = [pscustomobject]@{ cloud = [pscustomobject]@{ url = 'http://127.0.0.1:9' } }
Assert-Equal $false (Send-CloudStatus -Config $cfg -Payload $payload -Log $log -SecretsPath (Join-Path $tmp 'missing.dpapi')) 'missing secrets = false'
Assert-Equal $true ($script:logged[-1] -like 'cloud report skipped*') 'missing secrets logged'
Assert-Equal $false (Send-CloudStatus -Config $cfg -Payload $payload -Log $log -SecretsPath $secPath -TimeoutSec 3) 'unreachable = false, no throw'
Assert-Equal $true ($script:logged[-1] -like 'cloud report failed:*') 'failure logged once'

Remove-Item -Recurse -Force $tmp
if ($script:failures) { Write-Host "$($script:failures) test(s) failed" -ForegroundColor Red; exit 1 }
Write-Host 'All cloud tests passed' -ForegroundColor Green
```

- [ ] **Step 2: Run to see it fail**

Run: `powershell -NoProfile -ExecutionPolicy Bypass -File .\Tests\Test-Cloud.ps1`
Expected: FAIL, `AutoFile.Cloud.ps1` not found.

- [ ] **Step 3: Implement `AutoFile.Cloud.ps1`**

```powershell
# Cloud status reporting (docs/superpowers/specs/2026-11-23-cloud-status-watchdog-design.md).
# Sends only done/pending/failed per day (HCM, Tempo) and per XM week - never WFH/office/leave or Infor data.
# Needs AutoFile.Common.ps1 and Presence.Common.ps1 dot-sourced first.

function Get-CloudStatusPayload {
    param(
        [Parameter(Mandatory = $true)]$State,
        [Parameter(Mandatory = $true)][datetime]$LastDay,
        [string[]]$Pending = @(),
        [string[]]$Workdays = @('Mon', 'Tue', 'Wed', 'Thu', 'Fri'),
        [int]$DaysBack = 14
    )
    $hcmCovered = ConvertFrom-IsoDate $State.hcmCoveredThrough
    $tempoCovered = ConvertFrom-IsoDate $State.tempoCoveredThrough
    $started = ConvertFrom-IsoDate $State.startedOn
    $firstPending = @(@($Pending) | Where-Object { $_ } | Sort-Object | Select-Object -First 1)
    $days = @()
    for ($d = $LastDay.Date.AddDays(-($DaysBack - 1)); $d -le $LastDay.Date; $d = $d.AddDays(1)) {
        if ($d -lt $started) { continue }
        if (@($Workdays) -notcontains (Get-DayAbbrev $d)) { continue }
        $iso = ConvertTo-IsoDate $d
        # the coverage watermark stops before an unanswered day, so days after it wait on that answer too
        $hcm = if ($d -le $hcmCovered) { 'done' }
               elseif ($firstPending.Count -and [string]::CompareOrdinal($iso, [string]$firstPending[0]) -ge 0) { 'pending' }
               else { 'failed' }
        $tempo = if ($d -le $tempoCovered) { 'done' } else { 'failed' }
        $days += [ordered]@{ date = $iso; hcm = $hcm; tempo = $tempo }
    }
    $weeks = @()
    $done = @($State.xmWeeksDone)
    $thisSun = $LastDay.Date.AddDays(-[int]$LastDay.DayOfWeek)
    $firstSun = $started.AddDays(-[int]$started.DayOfWeek)
    $includeThis = ($LastDay.DayOfWeek -eq [DayOfWeek]::Friday) -or ($LastDay.DayOfWeek -eq [DayOfWeek]::Saturday)
    foreach ($i in 2, 1, 0) {
        if ($i -eq 0 -and -not $includeThis) { continue }
        $w = $thisSun.AddDays(-7 * $i)
        if ($w -lt $firstSun) { continue }
        $iso = ConvertTo-IsoDate $w
        $weeks += [ordered]@{ week_start = $iso; xm = $(if ($done -contains $iso) { 'done' } else { 'failed' }) }
    }
    return [ordered]@{ days = $days; weeks = $weeks }
}

function Get-CloudSecretsPath { return (Join-Path $env:LOCALAPPDATA 'InforAutofill\cloud-secrets.dpapi') }

function Write-CloudSecrets {
    # DPAPI CurrentUser: only this Windows account on this PC can decrypt the file.
    param([Parameter(Mandatory = $true)]$Secrets, [string]$Path = (Get-CloudSecretsPath))
    Add-Type -AssemblyName System.Security
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = ConvertTo-Json -InputObject ([ordered]@{
        reportKey = [string]$Secrets.reportKey; accessClientId = [string]$Secrets.accessClientId; accessClientSecret = [string]$Secrets.accessClientSecret
    }) -Compress
    $bytes = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($json), $null, 'CurrentUser')
    [IO.File]::WriteAllBytes($Path, $bytes)
}

function Read-CloudSecrets {
    param([string]$Path = (Get-CloudSecretsPath))
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    Add-Type -AssemblyName System.Security
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $null, 'CurrentUser')
    return ([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
}

function Send-CloudStatus {
    # $true only when the Worker answered 204. Never throws: reporting must not affect filing.
    param(
        [Parameter(Mandatory = $true)]$Config,
        [Parameter(Mandatory = $true)]$Payload,
        [scriptblock]$Log = { param($m) },
        [string]$SecretsPath = (Get-CloudSecretsPath),
        [int]$TimeoutSec = 10
    )
    try {
        $url = $null
        if ($Config.PSObject.Properties.Name -contains 'cloud' -and $Config.cloud -and $Config.cloud.url) { $url = ([string]$Config.cloud.url).TrimEnd('/') }
        if (-not $url) { return $false }   # reporting is off
        $sec = Read-CloudSecrets -Path $SecretsPath
        if (-not $sec) { & $Log 'cloud report skipped: no secrets (run Set-CloudSecrets.ps1)'; return $false }
        $headers = @{
            'Authorization'           = "Bearer $($sec.reportKey)"
            'CF-Access-Client-Id'     = [string]$sec.accessClientId
            'CF-Access-Client-Secret' = [string]$sec.accessClientSecret
        }
        $body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Payload -Depth 5 -Compress))
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        # no redirects: an Access login redirect must count as a failure, not a success
        $res = Invoke-WebRequest -Method Post -Uri "$url/api/report" -Headers $headers -ContentType 'application/json' `
            -Body $body -TimeoutSec $TimeoutSec -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
        if ($res.StatusCode -ne 204) { & $Log "cloud report failed: HTTP $($res.StatusCode)"; return $false }
        & $Log 'cloud report sent'
        return $true
    } catch {
        & $Log "cloud report failed: $($_.Exception.Message)"
        return $false
    }
}
```

- [ ] **Step 4: Implement `Set-CloudSecrets.ps1`**

```powershell
<#
.SYNOPSIS
  One-time: stores the cloud report key and the Cloudflare Access service token for this Windows account.
.DESCRIPTION
  Writes %LOCALAPPDATA%\InforAutofill\cloud-secrets.dpapi (DPAPI, CurrentUser). Prompts for any value not given.
.EXAMPLE
  .\Set-CloudSecrets.ps1
#>
[CmdletBinding()]
param([string]$ReportKey, [string]$AccessClientId, [string]$AccessClientSecret)

$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
. (Join-Path $here 'AutoFile.Cloud.ps1')

function Read-Secret([string]$Prompt) {
    $s = Read-Host -Prompt $Prompt -AsSecureString
    return [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
if (-not $ReportKey) { $ReportKey = Read-Secret 'Report key (REPORT_KEY)' }
if (-not $AccessClientId) { $AccessClientId = Read-Host -Prompt 'Access service token Client ID' }
if (-not $AccessClientSecret) { $AccessClientSecret = Read-Secret 'Access service token Client Secret' }

Write-CloudSecrets -Secrets ([pscustomobject]@{ reportKey = $ReportKey; accessClientId = $AccessClientId; accessClientSecret = $AccessClientSecret })
Write-Host "Saved to $(Get-CloudSecretsPath)"
```

- [ ] **Step 5: Run to see it pass**

Run: `powershell -NoProfile -ExecutionPolicy Bypass -File .\Tests\Test-Cloud.ps1`
Expected: `All cloud tests passed`, exit 0.

- [ ] **Step 6: Commit**

```bash
git add AutoFile.Cloud.ps1 Set-CloudSecrets.ps1 Tests/Test-Cloud.ps1
git commit -m "feat: cloud status payload, DPAPI secrets and never-throwing sender"
```

---

### Task 7: Report after every filing run

**Files:**
- Modify: `Invoke-AutoFile.ps1` (dot-source, init vars, `finally` block)
- Modify: `config.json` (add `cloud`)
- Modify: `README.md` (section)
- Test: `Tests/Test-AutoFile.ps1`, `Tests/Test-Cloud.ps1` (rerun), `Invoke-AutoFile.ps1 -WhatIf`

**Interfaces:**
- Consumes: `Get-CloudStatusPayload`, `Send-CloudStatus` (Task 6); in `Invoke-AutoFile.ps1`: `$state`, `$lastDay`, `$pending`, `$config`, `Write-RunLog`.

- [ ] **Step 1: Dot-source the module** — in `Invoke-AutoFile.ps1`, after `. (Join-Path $here 'AutoFile.UI.ps1')` add:

```powershell
. (Join-Path $here 'AutoFile.Cloud.ps1')
```

- [ ] **Step 2: Initialise the variables the report reads** — replace

```powershell
$filed = @()
$failed = @()
$attention = @()
```

with

```powershell
$filed = @()
$failed = @()
$attention = @()
$state = $null; $lastDay = $null; $pending = @()   # read by the cloud report in finally
```

- [ ] **Step 3: Send the report in `finally`** — in the `finally` block, replace the first line `if (-not $WhatIf) {` with:

```powershell
    if (-not $WhatIf -and $state -and $lastDay) {
        # every run (incl. a no-op retry) resends the full status, so a failed 16:30 report is fixed by 17:30/19:00
        try {
            $payload = Get-CloudStatusPayload -State $state -LastDay $lastDay -Pending @($pending) -Workdays @($config.workdays)
            [void](Send-CloudStatus -Config $config -Payload $payload -Log { param($m) Write-RunLog $m })
        } catch { Write-RunLog "cloud report failed: $($_.Exception.Message)" }
    }
    if (-not $WhatIf) {
```

- [ ] **Step 4: Add the setting to `config.json`** — after the `"login_check_time":  "10:05",` line add:

```json
    "cloud":  {
                  "url":  ""
              },
```

(empty URL = reporting off until Task 8.)

- [ ] **Step 5: Add a README section** — append to `README.md`:

```markdown
## Cloud status page and alerts (optional)

`cloud/` is a Cloudflare Worker (free plan) that shows the last 14 workdays' filing status and pushes an
ntfy alert at 19:30 Manila when a workday (or Friday's XM week) is not filed. The PC sends only
done/pending/failed - never WFH/office/leave or Infor data. Setup: `docs/superpowers/plans/2026-11-23-cloud-status-watchdog.md`, Task 8.
Turn it off by setting `"cloud": {"url": ""}` in `config.json`.
```

- [ ] **Step 6: Verify nothing else changed**

Run:
```
powershell -NoProfile -ExecutionPolicy Bypass -File .\Tests\Test-AutoFile.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\Tests\Test-Cloud.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\Invoke-AutoFile.ps1 -WhatIf -Retry
```
Expected: both test files pass; the WhatIf run prints its usual lines and no `cloud report` line (WhatIf never reports).

- [ ] **Step 7: Commit**

```bash
git add Invoke-AutoFile.ps1 config.json README.md
git commit -m "feat: report filing status to the cloud after every run"
```

---

### Task 8: Deploy with Wrangler and verify live

Steps marked **(user)** need the user in a browser; everything else the agent runs. Never print secret values into logs or commit them.

- [ ] **Step 1 (user): sign in Wrangler**

Run: `cd cloud && npx wrangler login` → browser opens → approve. Verify: `npx wrangler whoami` shows the account.

- [ ] **Step 2: Create the D1 database and record its id**

Run: `cd cloud && npx wrangler d1 create inforautofill-status`
Copy the printed `database_id` into `cloud/wrangler.jsonc` (replace `00000000-0000-0000-0000-000000000000`).

- [ ] **Step 3: Apply the migration remotely**

Run: `cd cloud && npx wrangler d1 migrations apply inforautofill-status --remote`
Expected: `0001_init.sql` applied.

- [ ] **Step 4: Generate and store the two secrets**

PowerShell (values stay in variables, printed once only for the user to copy into Step 8/9):

```powershell
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
function New-Hex([int]$n) { $b = New-Object byte[] $n; $rng.GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') }) }
$reportKey = New-Hex 32
$topic = 'iaf-' + (New-Hex 12)
Set-Location C:\InforAutofill\cloud
$reportKey | npx wrangler secret put REPORT_KEY
$topic | npx wrangler secret put NTFY_TOPIC
```

Keep `$reportKey` and `$topic` in the session for Steps 7–9.

- [ ] **Step 5: First deploy**

Run: `cd cloud && npx wrangler deploy`
Expected: URL `https://inforautofill-status.<subdomain>.workers.dev`. Opening it now gives 403 (Access not configured yet = fail closed).

- [ ] **Step 6 (user): enable Cloudflare Access** (dashboard labels may differ slightly)

1. Workers & Pages → `inforautofill-status` → Settings → Domains & Routes → `workers.dev` → **Enable Cloudflare Access** (pick the Zero Trust **Free** plan if asked).
2. Open **Manage Cloudflare Access**: note the **team domain** (`<team>.cloudflareaccess.com`) and the application **AUD** tag.
3. Check the application's policy allows **your email** (One-time PIN).
4. Zero Trust → Access → Service credentials → **Service Tokens** → Create `inforautofill-pc`, duration *Non-expiring* → copy **Client ID** and **Client Secret** (shown once).
5. Back in the application → Policies → **Add policy**: Action **Service Auth**, Include → Service Token → `inforautofill-pc`.

- [ ] **Step 7: Set vars and redeploy**

In `cloud/wrangler.jsonc` set `ACCESS_TEAM_DOMAIN` (e.g. `myteam.cloudflareaccess.com`), `ACCESS_AUD`, and `PAGE_URL` (the workers.dev URL with trailing `/`). Run `npx wrangler deploy`.
Verify: opening the URL in a browser asks for the email PIN, then shows the page (all rows "No report").

- [ ] **Step 8: Configure the PC**

Set `"cloud": {"url": "https://inforautofill-status.<subdomain>.workers.dev"}` in `config.json`, then:

```powershell
.\Set-CloudSecrets.ps1 -ReportKey $reportKey -AccessClientId '<Client ID>' -AccessClientSecret '<Client Secret>'
```

(or run `.\Set-CloudSecrets.ps1` with no arguments and paste at the prompts).

- [ ] **Step 9 (user): subscribe on the phone**

Install the **ntfy** app → Subscribe → server `ntfy.sh`, topic = the value of `$topic`.
Test: `Invoke-RestMethod -Method Post -Uri "https://ntfy.sh/$topic" -Body 'InforAutofill test push'` → phone shows it.

- [ ] **Step 10: Live report**

Run: `.\Invoke-AutoFile.ps1 -Retry`
Expected: `autofile.log` gets `cloud report sent`; refreshing the page shows real statuses and "Last report from PC" ≈ now.

- [ ] **Step 11: Live watchdog check (local runtime, real ntfy)**

Create `cloud/.dev.vars` (gitignored) with `NTFY_TOPIC=<topic>` and `REPORT_KEY=<anything>`. Run `npx wrangler dev --test-scheduled`, then in another shell:
`curl "http://localhost:8787/__scheduled?cron=30+11+*+*+MON-FRI"`
Expected: the empty local DB has no report for today → phone receives "no report from your PC today". Delete `cloud/.dev.vars` afterwards.

- [ ] **Step 12: Commit the deployed config**

```bash
git add cloud/wrangler.jsonc config.json
git commit -m "chore(cloud): deploy status Worker (D1 id, Access team/AUD, page URL)"
```

(`database_id`, team domain, AUD and the workers.dev URL are identifiers, not secrets; `REPORT_KEY`, `NTFY_TOPIC` and the service token stay out of git.)
