import { describe, it, expect, vi } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import { env } from 'cloudflare:test';
import { verifyAccess } from '../src/access.js';
import { testKeys, req } from './helpers.js';

describe('verifyAccess', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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
  it('rejects a token signed by a different key pair (same kid)', async () => {
    const { getKey } = await testKeys();
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({ email: 'me@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
      .setIssuer('https://team.example.com')
      .setAudience('test-aud')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(other.privateKey);
    warn.mockClear();
    expect(await verifyAccess(req('/', { token: forged }), env, getKey)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^access denied:/));
  });
  it('fails closed when the team domain is empty', async () => {
    const { getKey, sign } = await testKeys();
    expect(await verifyAccess(req('/', { token: await sign() }), { ...env, ACCESS_TEAM_DOMAIN: '' }, getKey)).toBe(false);
  });
});
