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
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    console.warn('access denied: Access not configured (ACCESS_TEAM_DOMAIN/ACCESS_AUD empty)');
    return false;
  }
  if (!token) {
    console.warn('access denied: no Cf-Access-Jwt-Assertion header');
    return false;
  }
  try {
    await jwtVerify(token, getKey || remoteKeySet(env.ACCESS_TEAM_DOMAIN), {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    });
    return true;
  } catch (e) {
    // Log only the error class: never the token or the message.
    console.warn(`access denied: ${e.code || e.name}`);
    return false;
  }
}
