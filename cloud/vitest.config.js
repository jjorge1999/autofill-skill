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
