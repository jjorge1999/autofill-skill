import { verifyAccess } from './access.js';
import { handleReport } from './report.js';
import { renderPage } from './page.js';
import { runWatchdog } from './watchdog.js';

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
      if (pathname === '/' && request.method === 'GET') {
        return new Response(await renderPage(env.DB, now()), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      return new Response('Not Found', { status: 404 });
    },
    async scheduled(controller, env, ctx) {
      ctx.waitUntil(runWatchdog(env, {
        cron: controller.cron,
        nowMs: controller.scheduledTime,
        fetchFn: deps.fetchFn || fetch,
      }));
    },
  };
}

export default createHandler();
