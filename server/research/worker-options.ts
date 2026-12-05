/**
 * 연구 워커 격리 옵션 및 실행 스크립트 URL 해석기(`server/research/worker-options.ts`).
 * - SQLite(`node:sqlite`), `datasets.ts`, `research-store.ts`에 일절 의존하지 않는 순수 DB 비의존 모듈이다.
 * - `compute-pool.ts`와 `research-runner.ts`가 공통으로 사용해 전이 의존성 오염을 원천 차단한다.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { WorkerOptions } from 'node:worker_threads';
import { ResearchHttpError } from './types.ts';

export const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 64,
} as const;

/**
 * 호스트 환경변수를 일절 상속하지 않는 격리 워커 생성 옵션을 구성한다.
 */
export function buildIsolatedWorkerOptions<T>(
  nodeEnv: string,
  initData: T,
): WorkerOptions {
  const safeNodeEnv =
    typeof nodeEnv === 'string' && nodeEnv.trim().length > 0 ? nodeEnv.trim() : 'production';
  return {
    env: { NODE_ENV: safeNodeEnv },
    execArgv: ['--no-warnings'],
    resourceLimits: {
      maxOldGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb,
    },
    workerData: initData,
  };
}

/**
 * 현재 모듈 위치 기준으로 컴파일 산출물(`<baseName>.js`) 우선,
 * 없으면 TypeScript 원본(`<baseName>.ts`) URL을 반환한다.
 */
export function resolveResearchWorkerScriptUrl(
  baseName: 'research-worker' | 'compute-worker',
): URL {
  const jsUrl = new URL(`./${baseName}.js`, import.meta.url);
  if (existsSync(fileURLToPath(jsUrl))) {
    return jsUrl;
  }
  const tsUrl = new URL(`./${baseName}.ts`, import.meta.url);
  if (existsSync(fileURLToPath(tsUrl))) {
    return tsUrl;
  }
  throw new ResearchHttpError(
    500,
    'WORKER_SCRIPT_MISSING',
    `${baseName} 실행 스크립트를 찾을 수 없습니다.`,
  );
}
