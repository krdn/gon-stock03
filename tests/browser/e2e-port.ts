import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 기본 Playwright 격리 E2E 서버 포트(GitHub Actions CI 하위 호환 기본값). */
export const DEFAULT_E2E_PORT = 4314;

/** CI 환경 기본 Playwright 워커 수(PR-A 2-shard 결합 전까지 단일 워커 유지). */
export const DEFAULT_CI_E2E_WORKERS = 1;

/** 로컬 환경 기본 Playwright 워커 수. */
export const DEFAULT_LOCAL_E2E_WORKERS = 3;

/** 허용 Playwright 워커 수 하한·상한. */
export const MIN_E2E_WORKERS = 1;
export const MAX_E2E_WORKERS = 8;

/** 로컬 개발·운영 서버용 예약 포트(E2E·fixture 바인딩 금지). */
const RESERVED_LOCAL_PORTS = new Set([4303, 4304]);
const MIN_USER_PORT = 1024;
const MAX_USER_PORT = 65535;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * 포트 환경변수 문자열을 정수 및 허용 범위(`1024..65535`, `4303`·`4304` 제외)로 검증한다.
 */
function parseValidatedUserPort(envName: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new RangeError(
      `유효하지 않은 ${envName} 값입니다: ${JSON.stringify(raw)} (${MIN_USER_PORT}..${MAX_USER_PORT} 범위의 정수여야 합니다).`,
    );
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < MIN_USER_PORT || port > MAX_USER_PORT) {
    throw new RangeError(
      `${envName}(${port})가 허용 범위를 벗어났습니다 (${MIN_USER_PORT}..${MAX_USER_PORT}).`,
    );
  }
  if (RESERVED_LOCAL_PORTS.has(port)) {
    throw new RangeError(`${envName}(${port})에는 로컬 운영 포트(4303, 4304)를 사용할 수 없습니다.`);
  }
  return port;
}

/**
 * `E2E_PORT` 환경변수를 검증해 유효한 기준 포트 번호를 반환한다.
 * 미지정(`undefined` 또는 빈 문자열)이면 기본값 `4314`를 반환한다.
 */
export function resolveE2ePort(raw?: string): number {
  const value = arguments.length >= 1 ? raw : process.env.E2E_PORT;
  if (value === undefined || value === '') return DEFAULT_E2E_PORT;
  return parseValidatedUserPort('E2E_PORT', value);
}

/**
 * `E2E_WORKERS` 환경변수를 검증해 허용 범위(`1..8`)의 워커 수를 반환한다.
 * 미지정(`undefined` 또는 빈 문자열)이면 CI에서는 `1`, 로컬에서는 `3`을 반환한다.
 */
export function resolveE2eWorkers(raw?: string, ci?: string): number {
  const value = arguments.length >= 1 ? raw : process.env.E2E_WORKERS;
  const ciValue = arguments.length >= 2 ? ci : process.env.CI;
  if (value === undefined || value === '') {
    return ciValue ? DEFAULT_CI_E2E_WORKERS : DEFAULT_LOCAL_E2E_WORKERS;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new RangeError(
      `유효하지 않은 E2E_WORKERS 값입니다: ${JSON.stringify(value)} (${MIN_E2E_WORKERS}..${MAX_E2E_WORKERS} 범위의 정수여야 합니다).`,
    );
  }
  const workers = Number(value);
  if (!Number.isSafeInteger(workers) || workers < MIN_E2E_WORKERS || workers > MAX_E2E_WORKERS) {
    throw new RangeError(
      `E2E_WORKERS(${workers})가 허용 범위를 벗어났습니다 (${MIN_E2E_WORKERS}..${MAX_E2E_WORKERS}).`,
    );
  }
  return workers;
}

/**
 * 기준 포트 `basePort`부터 `workers`개 연속 포트 블록(`basePort .. basePort + workers - 1`) 전체가
 * `1024..65535` 범위 내이고 로컬 운영 포트(`4303`, `4304`)와 겹치지 않음을 검증해 포트 목록을 반환한다.
 */
export function resolveE2ePortBlock(basePort: number, workers: number): number[] {
  if (!Number.isSafeInteger(basePort) || basePort < MIN_USER_PORT || basePort > MAX_USER_PORT) {
    throw new RangeError(
      `기준 E2E_PORT(${basePort})가 허용 범위를 벗어났습니다 (${MIN_USER_PORT}..${MAX_USER_PORT}).`,
    );
  }
  if (!Number.isSafeInteger(workers) || workers < MIN_E2E_WORKERS || workers > MAX_E2E_WORKERS) {
    throw new RangeError(
      `E2E_WORKERS(${workers})가 허용 범위를 벗어났습니다 (${MIN_E2E_WORKERS}..${MAX_E2E_WORKERS}).`,
    );
  }
  const endPort = basePort + workers - 1;
  const ports: number[] = [];
  for (let i = 0; i < workers; i++) {
    const port = basePort + i;
    if (!Number.isSafeInteger(port) || port < MIN_USER_PORT || port > MAX_USER_PORT) {
      throw new RangeError(
        `E2E 포트 블록(${basePort}..${endPort})의 포트 ${port}가 허용 범위를 벗어났습니다 (${MIN_USER_PORT}..${MAX_USER_PORT}).`,
      );
    }
    if (RESERVED_LOCAL_PORTS.has(port)) {
      throw new RangeError(
        `E2E 포트 블록(${basePort}..${endPort})에 로컬 운영 포트(${port})가 포함되어 사용할 수 없습니다.`,
      );
    }
    ports.push(port);
  }
  return ports;
}

/**
 * 지정된 워커 슬롯(`0 .. workers - 1`)에 할당된 독립 `e2e-server` 포트를 반환한다.
 */
export function resolveWorkerPort(
  slot: number,
  basePort: number = E2E_BASE_PORT,
  workers: number = E2E_WORKERS,
): number {
  const ports = resolveE2ePortBlock(basePort, workers);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot >= ports.length) {
    throw new RangeError(
      `워커 슬롯(${slot})이 허용 범위를 벗어났습니다 (0..${ports.length - 1}).`,
    );
  }
  return ports[slot];
}

/**
 * 개별 `e2e-server` 자식 프로세스용 `webServer.env` 오버라이드를 구성한다.
 * Playwright가 `{ ...process.env, ...webServer.env }`로 병합하므로,
 * 각 서버가 단일 포트(`base + i`)만 담당하도록 `E2E_WORKERS='1'`로 고정하고
 * `TEST_PARALLEL_INDEX: ''`를 명시해 부모 환경 잔존값을 원천 차단한다
 * (`resolveTestParallelIndex`에서 빈 문자열은 미설정과 동일하게 `0`으로 처리된다).
 */
export function buildWebServerEnv(port: number): Record<string, string> {
  if (!Number.isSafeInteger(port)) {
    throw new RangeError(
      `유효하지 않은 E2E_PORT 값입니다: ${port} (${MIN_USER_PORT}..${MAX_USER_PORT} 범위의 정수여야 합니다).`,
    );
  }
  const validatedPort = parseValidatedUserPort('E2E_PORT', String(port));
  return {
    E2E_PORT: String(validatedPort),
    E2E_WORKERS: '1',
    TEST_PARALLEL_INDEX: '',
  };
}

/**
 * Playwright 워커의 `TEST_PARALLEL_INDEX` 환경변수를 검증해 `0..workers-1` 범위의 정수를 반환한다.
 * 미지정(`undefined` 또는 빈 문자열)이면 `0`을 반환한다.
 */
export function resolveTestParallelIndex(raw?: string, workers: number = E2E_WORKERS): number {
  const value = arguments.length >= 1 ? raw : process.env.TEST_PARALLEL_INDEX;
  if (!Number.isSafeInteger(workers) || workers < MIN_E2E_WORKERS || workers > MAX_E2E_WORKERS) {
    throw new RangeError(
      `E2E_WORKERS(${workers})가 허용 범위를 벗어났습니다 (${MIN_E2E_WORKERS}..${MAX_E2E_WORKERS}).`,
    );
  }
  if (value === undefined || value === '') return 0;
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new RangeError(
      `유효하지 않은 TEST_PARALLEL_INDEX 값입니다: ${JSON.stringify(value)} (0..${workers - 1} 범위의 정수여야 합니다).`,
    );
  }
  const index = Number(value);
  if (!Number.isSafeInteger(index) || index < 0 || index >= workers) {
    throw new RangeError(
      `TEST_PARALLEL_INDEX(${index})가 허용 범위를 벗어났습니다 (0..${workers - 1}).`,
    );
  }
  return index;
}

/**
 * 선택적 보조 fixture 포트 환경변수를 해석한다.
 * 미지정(`undefined`, 빈 문자열) 또는 `'0'`이면 OS 동적 할당 포트 `0`을 반환하고,
 * 그 외 값은 `1024..65535`(`4303`·`4304` 제외) 정수로 검증한다.
 */
export function resolveOptionalFixturePort(
  envName: string,
  raw: string | undefined = process.env[envName],
): number {
  if (raw === undefined || raw === '' || raw === '0') return 0;
  return parseValidatedUserPort(envName, raw);
}

/** Playwright 전체 실행의 기준 E2E 포트(숫자, 기본 `4314`). */
export const E2E_BASE_PORT: number = resolveE2ePort();

/** Playwright 병렬 워커 수(CI 기본 `1`, 로컬 기본 `3`, `1..8`). */
export const E2E_WORKERS: number = resolveE2eWorkers();

/** 워커별 독립 `e2e-server`가 바인딩할 검증 완료 연속 포트 목록(`base .. base + W - 1`). */
export const E2E_SERVER_PORTS: readonly number[] = resolveE2ePortBlock(E2E_BASE_PORT, E2E_WORKERS);

/** 현재 프로세스의 Playwright 워커 병렬 인덱스(`0..E2E_WORKERS-1`, 미지정 시 `0`). */
export const E2E_PARALLEL_INDEX: number = resolveTestParallelIndex(
  process.env.TEST_PARALLEL_INDEX,
  E2E_WORKERS,
);

/** 현재 워커 프로세스의 Playwright E2E 메인 서버 포트(`E2E_BASE_PORT + TEST_PARALLEL_INDEX`). */
export const E2E_PORT: number = E2E_BASE_PORT + E2E_PARALLEL_INDEX;

/** 현재 워커 프로세스의 Playwright E2E 메인 서버 기준 URL. */
export const E2E_BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

/**
 * 보조 fixture HTTP 서버를 `127.0.0.1`의 지정 포트(기본 `0` = OS 동적 할당)에 바인딩하고
 * 실제 할당된 포트 번호를 반환한다.
 *
 * `port === 0`을 사용할 때는 `makeServer(store, kis, [E2E_PORT, 0])` 또는 `makeServer(store, kis, [0])`으로
 * 생성해야 `server/http.ts`가 `listening` 시점에 실제 포트를 허용 Origin·Host 목록에 자동 추가한다.
 */
export async function listenFixtureServer(server: Server, port = 0): Promise<number> {
  if (!Number.isInteger(port) || port < 0 || port > MAX_USER_PORT) {
    throw new RangeError(`유효하지 않은 fixture 바인딩 포트입니다: ${port}`);
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  const address = server.address() as AddressInfo | string | null;
  if (!address || typeof address !== 'object' || address.port <= 0) {
    throw new Error('보조 fixture 서버의 실제 바인딩 포트를 확인할 수 없습니다.');
  }
  return address.port;
}

/**
 * 루프백(`127.0.0.1`·`localhost`) 요청 URL의 기준 포트(`sourcePort`, 기본 `E2E_PORT`)를
 * 보조 fixture 서버의 실제 포트(`targetPort`)로 안전하게 치환한다.
 */
export function rewriteUrlPort(
  rawUrl: string,
  targetPort: number,
  sourcePort: number = E2E_PORT,
): string {
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > MAX_USER_PORT) {
    throw new RangeError(`유효하지 않은 대상 포트입니다: ${targetPort}`);
  }
  const parsed = new URL(rawUrl);
  if (LOOPBACK_HOSTS.has(parsed.hostname) && parsed.port === String(sourcePort)) {
    parsed.port = String(targetPort);
  }
  return parsed.toString();
}
