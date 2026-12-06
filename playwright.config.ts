import { defineConfig } from '@playwright/test';
import { E2E_BASE_URL, E2E_SERVER_PORTS, E2E_WORKERS } from './tests/browser/e2e-port.ts';

/**
 * 개별 `e2e-server` 자식 프로세스용 `webServer.env` 오버라이드를 구성한다.
 * Playwright가 `{ ...process.env, ...webServer.env }`로 병합하므로,
 * 각 서버가 단일 포트(`base + i`)만 담당하도록 `E2E_WORKERS='1'`로 고정하고
 * `TEST_PARALLEL_INDEX: ''`를 명시해 부모 환경 잔존값을 원천 차단한다
 * (`resolveTestParallelIndex`에서 빈 문자열은 미설정과 동일하게 `0`으로 처리된다).
 */
function buildWebServerEnv(port: number): Record<string, string> {
  return {
    E2E_PORT: String(port),
    E2E_WORKERS: '1',
    TEST_PARALLEL_INDEX: '',
  };
}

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
