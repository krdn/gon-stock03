import { defineConfig } from '@playwright/test';
import { E2E_BASE_URL, E2E_SERVER_PORTS, E2E_WORKERS } from './tests/browser/e2e-port.ts';

/**
 * `process.env`에서 문자열 값만 추출해 개별 `e2e-server` 자식 프로세스용 환경변수를 구성한다.
 * 각 서버는 단일 포트(`base + i`)만 담당하므로 `E2E_WORKERS=1`로 고정하고 `TEST_PARALLEL_INDEX`는 제거한다.
 */
function buildWebServerEnv(port: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'TEST_PARALLEL_INDEX') env[key] = value;
  }
  env.E2E_PORT = String(port);
  env.E2E_WORKERS = '1';
  return env;
}

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  workers: E2E_WORKERS,
  retries: 0,
  use: { baseURL: E2E_BASE_URL, viewport: { width: 1440, height: 1050 }, trace: 'retain-on-failure' },
  webServer: E2E_SERVER_PORTS.map(port => ({
    command: 'node --import tsx scripts/e2e-server.ts',
    env: buildWebServerEnv(port),
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 30000,
  })),
  reporter: [['list'], ['html', { open: 'never' }]],
});
