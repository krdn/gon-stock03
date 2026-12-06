import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  DEFAULT_CI_E2E_WORKERS,
  DEFAULT_LOCAL_E2E_WORKERS,
  E2E_BASE_PORT,
  E2E_BASE_URL,
  E2E_PARALLEL_INDEX,
  E2E_PORT,
  E2E_SERVER_PORTS,
  E2E_WORKERS,
  listenFixtureServer,
  resolveE2ePortBlock,
  resolveE2eWorkers,
  resolveTestParallelIndex,
  rewriteUrlPort,
} from './e2e-port';

test('E2E 워커 수·포트 블록·병렬 인덱스 해석은 범위 이탈과 예약 포트(4303/4304)를 fail-closed 거부한다', () => {
  expect(resolveE2eWorkers(undefined, 'true')).toBe(DEFAULT_CI_E2E_WORKERS);
  expect(resolveE2eWorkers('', '1')).toBe(DEFAULT_CI_E2E_WORKERS);
  expect(resolveE2eWorkers(undefined, undefined)).toBe(DEFAULT_LOCAL_E2E_WORKERS);
  expect(resolveE2eWorkers('', '')).toBe(DEFAULT_LOCAL_E2E_WORKERS);
  expect(resolveE2eWorkers('1', 'true')).toBe(1);
  expect(resolveE2eWorkers('3', 'true')).toBe(3);
  expect(resolveE2eWorkers('8', undefined)).toBe(8);

  for (const invalid of ['0', '-1', '1.5', '9', 'NaN', ' 3', '03', '3a']) {
    expect(() => resolveE2eWorkers(invalid, undefined), `workers=${invalid}`).toThrow(RangeError);
  }

  expect(resolveE2ePortBlock(4314, 3)).toEqual([4314, 4315, 4316]);
  expect(resolveE2ePortBlock(65533, 3)).toEqual([65533, 65534, 65535]);
  expect(resolveE2ePortBlock(65535, 1)).toEqual([65535]);
  expect(() => resolveE2ePortBlock(65534, 3)).toThrow(RangeError);
  expect(() => resolveE2ePortBlock(4301, 3)).toThrow(RangeError);
  expect(() => resolveE2ePortBlock(4302, 3)).toThrow(RangeError);
  expect(() => resolveE2ePortBlock(4303, 1)).toThrow(RangeError);
  expect(() => resolveE2ePortBlock(4304, 1)).toThrow(RangeError);

  expect(resolveTestParallelIndex(undefined, 1)).toBe(0);
  expect(resolveTestParallelIndex('', 1)).toBe(0);
  expect(resolveTestParallelIndex(undefined, 3)).toBe(0);
  expect(resolveTestParallelIndex('', 3)).toBe(0);
  expect(resolveTestParallelIndex('0', 3)).toBe(0);
  expect(resolveTestParallelIndex('2', 3)).toBe(2);
  for (const invalid of ['-1', '3', '1.5', '01', 'NaN', ' 0']) {
    expect(() => resolveTestParallelIndex(invalid, 3), `idx=${invalid}`).toThrow(RangeError);
  }
});

test.describe('워커별 독립 서버·baseURL·Origin 일치 탐침 (Opus 5.5 R6)', () => {
  test.describe.configure({ mode: 'parallel' });

  for (const slot of [0, 1, 2]) {
    test(`워커 슬롯 ${slot}: baseURL과 E2E_PORT가 parallelIndex 기준으로 분리되고 makeServer Origin이 일치한다`, async ({
      page,
      baseURL,
    }, testInfo) => {
      const expectedPort = E2E_BASE_PORT + testInfo.parallelIndex;
      const expectedBaseUrl = `http://127.0.0.1:${expectedPort}`;

      expect(E2E_SERVER_PORTS).toContain(expectedPort);
      expect(E2E_PARALLEL_INDEX).toBe(testInfo.parallelIndex);
      expect(E2E_PORT).toBe(expectedPort);
      expect(E2E_BASE_URL).toBe(expectedBaseUrl);
      expect(baseURL).toBe(expectedBaseUrl);

      testInfo.annotations.push({
        type: 'worker-isolation',
        description: `slot=${slot} workers=${E2E_WORKERS} parallelIndex=${testInfo.parallelIndex} port=${E2E_PORT} baseURL=${baseURL}`,
      });

      // 워커 전용 독립 e2e-server가 실제 응답하는지 확인
      const stateRes = await page.request.get('/api/state');
      expect(stateRes.status()).toBe(200);
      expect(new URL(stateRes.url()).port).toBe(String(expectedPort));

      // 보조 fixture 서버([E2E_PORT, 0]) + rewriteUrlPort가 워커 Origin을 200 허용하고 타 포트를 403 차단하는지 확인
      const { Store } = await import('../../server/store.ts');
      const { makeServer } = await import('../../server/http.ts');
      const { KisClient } = await import('../../server/kis.ts');
      const store = new Store(':memory:');
      const server = makeServer(
        store,
        new KisClient({ key: '', secret: '', account: '', product: '' }),
        [E2E_PORT, 0],
      );
      const actualPort = await listenFixtureServer(server);
      const observedStatuses: number[] = [];
      const observedSourcePorts: string[] = [];

      await page.route('**/api/state', async route => {
        const reqUrl = route.request().url();
        observedSourcePorts.push(new URL(reqUrl).port);
        const rewritten = rewriteUrlPort(reqUrl, actualPort);
        expect(new URL(rewritten).port).toBe(String(actualPort));
        const response = await route.fetch({ url: rewritten });
        observedStatuses.push(response.status());
        await route.fulfill({ response });
      });

      try {
        await page.goto('/dashboard');
        expect(new URL(page.url()).port).toBe(String(expectedPort));
        await expect.poll(() => observedStatuses.length).toBeGreaterThan(0);
        expect(observedSourcePorts.every(p => p === String(expectedPort))).toBe(true);
        expect(observedStatuses.every(s => s === 200)).toBe(true);

        const foreignPort = actualPort === 4303 ? 4304 : 4303;
        const foreignRes = await fetch(`http://127.0.0.1:${actualPort}/api/state`, {
          headers: { Origin: `http://127.0.0.1:${foreignPort}` },
        });
        expect(foreignRes.status).toBe(403);

        // W >= 2 실행 시 보조 fixture 서버도 이웃 워커 포트 Origin을 403으로 차단해야 한다.
        for (const neighborPort of E2E_SERVER_PORTS.filter(port => port !== E2E_PORT && port !== actualPort)) {
          const neighborFixtureRes = await fetch(`http://127.0.0.1:${actualPort}/api/state`, {
            headers: { Origin: `http://127.0.0.1:${neighborPort}` },
          });
          expect(neighborFixtureRes.status).toBe(403);
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
      }
    });
  }
});

test.describe('다중 워커(W >= 2) 서버 상태 격리·이웃 포트 403 차단 탐침', () => {
  test.describe.configure({ mode: 'parallel' });

  for (const probeSlot of [0, 1]) {
    test(`다중 워커 탐침 슬롯 ${probeSlot}: 자체 서버 상태 변이가 이웃 워커 서버로 누수되지 않고 이웃 포트 Origin을 403 차단한다`, async ({
      request,
    }, testInfo) => {
      test.skip(
        E2E_WORKERS < 2,
        `단일 워커 조건(E2E_WORKERS=${E2E_WORKERS})에서는 이웃 워커 서버가 없으므로 다중 워커 격리 탐침을 생략한다.`,
      );

      const neighborPorts = E2E_SERVER_PORTS.filter(port => port !== E2E_PORT);
      expect(neighborPorts.length).toBe(E2E_WORKERS - 1);
      expect(neighborPorts.length).toBeGreaterThanOrEqual(1);

      const marker = `e2e-worker-isolation-p${E2E_PORT}-idx${testInfo.parallelIndex}-slot${probeSlot}-${randomUUID()}`;
      const blockedMarker = `e2e-worker-blocked-p${E2E_PORT}-idx${testInfo.parallelIndex}-slot${probeSlot}-${randomUUID()}`;

      // 1. 자체 워커 서버에 고유 매매일지 마커를 기록해 자체 상태에는 반영됨을 확인한다.
      const writeRes = await request.post('/api/journal', {
        headers: {
          Origin: E2E_BASE_URL,
          'X-Workbench': 'local',
          'Content-Type': 'application/json',
        },
        data: { code: '005930', text: marker },
      });
      expect(writeRes.status()).toBe(200);
      expect(new URL(writeRes.url()).port).toBe(String(E2E_PORT));

      const selfStateRes = await request.get('/api/state');
      expect(selfStateRes.status()).toBe(200);
      const selfState = (await selfStateRes.json()) as { journal: Array<{ text: string }> };
      expect(selfState.journal.some(entry => entry.text === marker)).toBe(true);

      // 2. 모든 이웃 워커 서버에 대해 (a) 양방향 Origin 403 차단, (b) 교차 Origin 쓰기 403 차단,
      //    (c) 자체 상태 변이 미누수(독립 :memory: DB 격리)를 실측 확인한다.
      for (const neighborPort of neighborPorts) {
        const neighborOrigin = `http://127.0.0.1:${neighborPort}`;

        // 이웃 서버 -> 자체 Origin 거부 (403)
        const crossToNeighborRes = await fetch(`${neighborOrigin}/api/state`, {
          headers: { Origin: E2E_BASE_URL },
        });
        expect(crossToNeighborRes.status).toBe(403);
        const crossToNeighborBody = (await crossToNeighborRes.json()) as { error?: string };
        expect(crossToNeighborBody.error ?? '').toContain('로컬 워크스페이스');

        // 자체 서버 -> 이웃 Origin 거부 (403)
        const crossToSelfRes = await fetch(`${E2E_BASE_URL}/api/state`, {
          headers: { Origin: neighborOrigin },
        });
        expect(crossToSelfRes.status).toBe(403);
        const crossToSelfBody = (await crossToSelfRes.json()) as { error?: string };
        expect(crossToSelfBody.error ?? '').toContain('로컬 워크스페이스');

        // 이웃 서버 -> 자체 Origin 상태 변이(POST) 거부 (403)
        const crossPostRes = await fetch(`${neighborOrigin}/api/journal`, {
          method: 'POST',
          headers: {
            Origin: E2E_BASE_URL,
            'X-Workbench': 'local',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code: '005930', text: blockedMarker }),
        });
        expect(crossPostRes.status).toBe(403);

        // 대조군: 이웃 서버 자체 Origin 요청은 200 정상 응답이며, 자체 마커·차단 마커 모두 없어야 한다.
        const neighborStateRes = await fetch(`${neighborOrigin}/api/state`, {
          headers: { Origin: neighborOrigin },
        });
        expect(neighborStateRes.status).toBe(200);
        const neighborState = (await neighborStateRes.json()) as { journal: Array<{ text: string }> };
        expect(neighborState.journal.some(entry => entry.text === marker)).toBe(false);
        expect(neighborState.journal.some(entry => entry.text === blockedMarker)).toBe(false);
      }

      testInfo.annotations.push({
        type: 'multi-worker-isolation',
        description: `slot=${probeSlot} workers=${E2E_WORKERS} self=${E2E_PORT} neighbors=${neighborPorts.join(',')}`,
      });
    });
  }
});
