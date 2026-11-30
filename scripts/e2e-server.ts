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

process.env.STOCK_PORT = String(resolveE2ePort());
process.env.STOCK_DB = ':memory:';
for (const key of KIS_APPROVAL_ENV_KEYS) delete process.env[key];
for (const key of KIS_CREDENTIAL_ENV_KEYS) process.env[key] = '';
await import('../server/index.ts');
export {};
