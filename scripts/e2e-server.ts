import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveE2ePort } from '../tests/browser/e2e-port.ts';

/** E2E 격리 서버에서 완전히 제거해야 하는 KIS 계약·승인 환경변수 목록. */
const KIS_APPROVAL_ENV_KEYS = [
  'KIS_STRATEGY_CONTRACT',
  'KIS_STRATEGY_CONTRACT_FILE',
  'KIS_PAPER_APPROVAL',
  'KIS_PAPER_APPROVAL_FILE',
] as const;

/** E2E 격리 서버에서 빈 문자열로 초기화할 KIS 자격증명·세션 환경변수 목록. */
const KIS_CREDENTIAL_ENV_KEYS = [
  'KIS_WS_SESSION',
  'KIS_WS_APPROVAL_KEY',
  'KIS_HTS_ID',
  'KIS_APP_KEY',
  'KIS_APP_SECRET',
  'KIS_CANO',
  'KIS_ACNT_PRDT_CD',
] as const;

/**
 * 대상 환경변수 객체를 E2E 데모 메모리 서버 격리 상태로 정규화한다.
 * KIS 계약·승인 변수 4종은 키 자체를 삭제(`delete`)하고, 자격증명·실시간 변수 7종은 빈 문자열로 초기화한다.
 */
export function sanitizeE2eEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  env.STOCK_PORT = String(resolveE2ePort(env.E2E_PORT));
  env.STOCK_DB = ':memory:';
  for (const key of KIS_APPROVAL_ENV_KEYS) delete env[key];
  for (const key of KIS_CREDENTIAL_ENV_KEYS) env[key] = '';
  return env;
}

/** 현재 모듈이 직접 실행 엔트리포인트로 호출되었는지 판별한다. */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return resolve(entry) === resolve(selfPath);
  }
}

if (isMainModule()) {
  sanitizeE2eEnv(process.env);
  await import('../server/index.ts');
}
