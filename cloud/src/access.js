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
