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
