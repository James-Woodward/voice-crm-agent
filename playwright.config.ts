import 'dotenv/config';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [['list']],
  globalSetup: './tests/global-setup.ts',
  projects: [
    { name: 'browser', testDir: 'tests/browser', timeout: 30_000 },
    {
      name: 'e2e',
      testDir: 'tests/e2e',
      retries: 0,
      timeout: 180_000,
      use: { trace: 'retain-on-failure' },
    },
  ],
  workers: process.env.CI ? 1 : undefined,
});
