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
