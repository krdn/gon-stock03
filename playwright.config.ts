import { defineConfig } from '@playwright/test';
import { E2E_BASE_URL } from './tests/browser/e2e-port.ts';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  workers: 1,
  use: { baseURL: E2E_BASE_URL, viewport: { width: 1440, height: 1050 }, trace: 'retain-on-failure' },
  webServer: {
    command: 'node --import tsx scripts/e2e-server.ts',
    url: E2E_BASE_URL,
    reuseExistingServer: false,
    timeout: 30000,
  },
  reporter: [['list'], ['html', { open: 'never' }]],
});
