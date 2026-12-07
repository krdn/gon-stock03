import { defineConfig } from '@playwright/test';
import {
  buildWebServerEnv,
  E2E_BASE_URL,
  E2E_SERVER_PORTS,
  E2E_WORKERS,
} from './tests/browser/e2e-port.ts';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  // 워커 수와 webServer 포트 블록(E2E_SERVER_PORTS)의 단일 기준은 E2E_WORKERS다.
  // CLI --workers/-j 옵션은 config 평가 이후 적용되며 워커 프로세스 argv로 전달되지 않으므로,
  // 병렬도 조정 시 반드시 E2E_WORKERS 환경변수를 기준으로 지정한다.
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
