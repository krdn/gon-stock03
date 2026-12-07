import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { makeServer } from '../server/http.ts';
import {
  buildWebServerEnv,
  DEFAULT_E2E_PORT,
  listenFixtureServer,
  resolveE2ePort,
  resolveOptionalFixturePort,
  resolveWorkerPort,
  rewriteUrlPort,
} from './browser/e2e-port.ts';

test('resolveE2ePort: 미지정·빈 문자열은 4314를 반환하고 유효 범위 정수를 허용한다', () => {
  assert.equal(resolveE2ePort(undefined), DEFAULT_E2E_PORT);
  assert.equal(resolveE2ePort(''), DEFAULT_E2E_PORT);
  assert.equal(resolveE2ePort('1024'), 1024);
  assert.equal(resolveE2ePort('4524'), 4524);
  assert.equal(resolveE2ePort('65535'), 65535);
});

test('resolveE2ePort: 범위 이탈·비정수·로컬 운영 포트(4303/4304)를 거부한다', () => {
  for (const invalid of ['0', '80', '1023', '4303', '4304', '65536', '-1', '4524.5', '4524a', ' 4524', '04524', 'NaN', ' ']) {
    assert.throws(() => resolveE2ePort(invalid), RangeError, `invalid=${JSON.stringify(invalid)}`);
  }
});

test('resolveOptionalFixturePort: 미지정·0은 OS 동적 포트 0을 반환하고 유효 포트를 검증한다', () => {
  assert.equal(resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT', undefined), 0);
  assert.equal(resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT', ''), 0);
  assert.equal(resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT', '0'), 0);
  assert.equal(resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT', '4587'), 4587);
  for (const invalid of ['4303', '4304', '1023', '65536', 'abc']) {
    assert.throws(
      () => resolveOptionalFixturePort('TRADING_SETTINGS_FIXTURE_PORT', invalid),
      RangeError,
      `invalid=${JSON.stringify(invalid)}`,
    );
  }
});

test('buildWebServerEnv: 필수 환경변수 3종을 순수 반환하고 부모 process.env를 변이 없이 격리·보존한다', () => {
  const beforeEnv = {
    E2E_PORT: process.env.E2E_PORT,
    E2E_WORKERS: process.env.E2E_WORKERS,
    TEST_PARALLEL_INDEX: process.env.TEST_PARALLEL_INDEX,
  };

  const env4314 = buildWebServerEnv(4314);
  assert.deepEqual(Object.keys(env4314).sort(), ['E2E_PORT', 'E2E_WORKERS', 'TEST_PARALLEL_INDEX']);
  assert.deepEqual(env4314, {
    E2E_PORT: '4314',
    E2E_WORKERS: '1',
    TEST_PARALLEL_INDEX: '',
  });
  assert.deepEqual(buildWebServerEnv(65535), {
    E2E_PORT: '65535',
    E2E_WORKERS: '1',
    TEST_PARALLEL_INDEX: '',
  });

  // 기존 부모 환경변수는 보존하면서 워커·병렬 인덱스 잔존값만 안전하게 덮어쓴다.
  const parentEnv: NodeJS.ProcessEnv = {
    E2E_PORT: '4314',
    E2E_WORKERS: '3',
    TEST_PARALLEL_INDEX: '2',
    UNRELATED_PARENT_VAR: 'keep-me',
  };
  const merged = { ...parentEnv, ...buildWebServerEnv(4525) };
  assert.equal(merged.E2E_PORT, '4525');
  assert.equal(merged.E2E_WORKERS, '1');
  assert.equal(merged.TEST_PARALLEL_INDEX, '');
  assert.equal(merged.UNRELATED_PARENT_VAR, 'keep-me');
  assert.equal(parentEnv.E2E_PORT, '4314');
  assert.equal(parentEnv.E2E_WORKERS, '3');
  assert.equal(parentEnv.TEST_PARALLEL_INDEX, '2');

  // 호출 전후 process.env 부작용이 없어야 한다.
  assert.deepEqual(
    {
      E2E_PORT: process.env.E2E_PORT,
      E2E_WORKERS: process.env.E2E_WORKERS,
      TEST_PARALLEL_INDEX: process.env.TEST_PARALLEL_INDEX,
    },
    beforeEnv,
  );

  for (const invalid of [0, -1, 1023, 4303, 4304, 65536, 4314.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => buildWebServerEnv(invalid), RangeError, `invalid=${String(invalid)}`);
  }
});

test('resolveWorkerPort: 활성 슬롯 포트를 결정론적으로 반환하고 범위 이탈·예약 포트를 거부한다', () => {
  assert.equal(resolveWorkerPort(0, 4314, 3), 4314);
  assert.equal(resolveWorkerPort(1, 4314, 3), 4315);
  assert.equal(resolveWorkerPort(2, 4314, 3), 4316);
  assert.equal(resolveWorkerPort(0, 65535, 1), 65535);

  for (const invalidSlot of [-1, 3, 1.5, Number.NaN]) {
    assert.throws(() => resolveWorkerPort(invalidSlot, 4314, 3), RangeError, `slot=${String(invalidSlot)}`);
  }
  assert.throws(() => resolveWorkerPort(0, 4302, 3), RangeError);
  assert.throws(() => resolveWorkerPort(0, 65534, 3), RangeError);
});

test('rewriteUrlPort: 루프백 기준 포트만 대상 포트로 치환하고 쿼리·비일치 포트는 보존한다', () => {
  assert.equal(
    rewriteUrlPort('http://127.0.0.1:4524/api/backtest/daily?tag=:4524', 51234, 4524),
    'http://127.0.0.1:51234/api/backtest/daily?tag=:4524',
  );
  assert.equal(
    rewriteUrlPort('http://localhost:4524/api/state', 51234, 4524),
    'http://localhost:51234/api/state',
  );
  assert.equal(
    rewriteUrlPort('http://127.0.0.1:4525/api/state', 51234, 4524),
    'http://127.0.0.1:4525/api/state',
  );
  assert.equal(
    rewriteUrlPort('https://example.com:4524/api/state', 51234, 4524),
    'https://example.com:4524/api/state',
  );
  assert.throws(() => rewriteUrlPort('http://127.0.0.1:4524/api/state', 0, 4524), RangeError);
});

test('listenFixtureServer + makeServer([E2E_PORT, 0]): 동적 바인딩 포트 Host 및 동적 E2E_PORT Origin을 허용하고 타 Origin은 403 차단한다', async () => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const dynamicE2ePort = 4524;
  const server = makeServer(store, kis, [dynamicE2ePort, 0]);
  const actualPort = await listenFixtureServer(server);
  try {
    assert.ok(actualPort > 0 && actualPort !== dynamicE2ePort);
    const rewritten = rewriteUrlPort(`http://127.0.0.1:${dynamicE2ePort}/api/state`, actualPort, dynamicE2ePort);
    assert.equal(rewritten, `http://127.0.0.1:${actualPort}/api/state`);

    const allowedByE2eOrigin = await fetch(rewritten, {
      headers: { Origin: `http://127.0.0.1:${dynamicE2ePort}` },
    });
    assert.equal(allowedByE2eOrigin.status, 200);

    const allowedBySelfOrigin = await fetch(rewritten, {
      headers: { Origin: `http://127.0.0.1:${actualPort}` },
    });
    assert.equal(allowedBySelfOrigin.status, 200);

    const blockedByForeignOrigin = await fetch(rewritten, {
      headers: { Origin: 'http://127.0.0.1:4314' },
    });
    assert.equal(blockedByForeignOrigin.status, 403);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});
