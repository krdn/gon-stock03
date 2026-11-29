import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 기본 Playwright 격리 E2E 서버 포트(GitHub Actions CI 하위 호환 기본값). */
export const DEFAULT_E2E_PORT = 4314;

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
 * `E2E_PORT` 환경변수를 검증해 유효한 포트 번호를 반환한다.
 * 미지정(`undefined` 또는 빈 문자열)이면 기본값 `4314`를 반환한다.
 */
export function resolveE2ePort(raw: string | undefined = process.env.E2E_PORT): number {
  if (raw === undefined || raw === '') return DEFAULT_E2E_PORT;
  return parseValidatedUserPort('E2E_PORT', raw);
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

/** 현재 프로세스의 Playwright E2E 메인 서버 포트(숫자, 기본 `4314`). */
export const E2E_PORT: number = resolveE2ePort();

/** 현재 프로세스의 Playwright E2E 메인 서버 기준 URL. */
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
