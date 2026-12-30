import {portfolioCodes,isPortfolioRule,portfolioRuleSchema} from '../shared/portfolio-rules.ts';
import { assertCloseOnly } from '../shared/strategy-rules.ts';
import { backtestRules } from './engine.ts';
import { MarketDataSync } from './market-sync.ts';
import { scopeNotice } from '../shared/market-data.ts';
import { analyzeCollectedDocuments, collectPublicDocuments } from './morning-analysis.ts';
import {
  AFTER_OPEN_BLOCK_REASON,
  APPROVAL_BLOCK_TEXT,
  MISSING_BALANCE_BLOCK_REASON,
  reportApprovalBlocked,
  type MorningApprovalState,
  type MorningReport,
} from '../shared/morning.ts';
import { researchDecision } from './morning-replay.ts';
import { isKstWeekend } from '../shared/trading-policy.ts';
import { checkCalendarFreshness, isKrxTradingDay } from '../shared/krx-calendar.ts';
import { closeMorning, morningCloseWarning, resolveMorningCloseTime } from './morning-close.ts';
import { applyExposure } from './morning-exposure.ts';
import { MorningScan } from './morning-scan.ts';
import { buildMorning, seoulDay } from './morning.ts';
import { collectNews,collectIndicators } from './morning-news.ts';
import { fixTradingDraft, planStem, saveTradingDraft, tradingSettings } from './trading-plans.ts';
import type { StrategyContract } from './strategy-contract.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, extname, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import { ruleBacktestInput, backtestInput, codeSchema, eventReadInput, haltInput, idInput, journalInput, kisIntradayInput, kisOrderbookInput, orderInput, orderReviseInput, configuredPaperOrderInput, paperOrderInput, paperQuantitySetting, paperRecoveryInput, resolveStrategyRevision, riskInput, storageErrorMessage, strategyDeleteInput, strategyInput, strategyUpdateInput } from '../shared/contracts.ts';
import { advanceTick, backtest, cancelOrder, DemoOrderError, halt, isDemoLossLimitReached, placeOrder, record, reviseOrderWithMeta, sanitizeDemoOrderForResponse, sanitizeDemoStateForResponse } from './engine.ts';
import { recordConnection, recordKisEvent } from './events.ts';
import { KisClient, KisFailure, KisNotSent } from './kis.ts';
import { redactSensitiveValue } from './redact.ts';
import { ForeignOrderAcknowledgeError, Store } from './store.ts';
import { PaperBroker, PaperLocalRejectedError, paperCapabilities, readPaperPreflightStage, type PaperApproval } from './paper.ts';
import type { Order, State, StateSnapshot, Strategy } from '../shared/model.ts';
import { emptyStatus } from '../shared/status.ts';
import { createExperiment, replayExperiment } from './backtest.ts';
import { Realtime, type RealtimeConfig, type SocketFactory } from './realtime.ts';
import { attachInstrumentNames, orderHistory, projectAuditTimeline } from './order-history.ts';
import { MarketData, MarketDataClosedError } from './market-data.ts';
import { addDays, DEFAULT_SYNC_UNIVERSE_CODES, DEFAULT_SYNC_UNIVERSE_NAMES, marketQuoteInput, masterCodeSchema } from '../shared/market-data.ts';
import { ALPHA_2024_2026_CANDIDATE_SPECS } from '../shared/research/alpha-2024-2026-universe.ts';

const STATIC_EXTENDED_SYMBOL_NAMES: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [code, name] of Object.entries(DEFAULT_SYNC_UNIVERSE_NAMES)) {
    const trimmed = name.trim();
    if (trimmed) map.set(code.toUpperCase(), trimmed);
  }
  for (const spec of ALPHA_2024_2026_CANDIDATE_SPECS) {
    const code = spec.code.trim().toUpperCase();
    const name = spec.expectedName.trim();
    if (code && name && !map.has(code)) map.set(code, name);
  }
  return map;
})();
import { createDegradedResearchMount, createResearchMount, isResearchSecurityError, type ResearchMountHandle, type ResearchMountOptions } from './research/routes.ts';
import { validateStrategyGenome } from '../shared/quant/genome.ts';
import { AccountLeaseConflictError, AccountLeaseLostError } from './account-lease.ts';
import { AutopilotHttpError, PaperAutopilot } from './autopilot/service.ts';
import {
  isAutopilotArmableStudioCandidate,
  type PromotedStudioCandidateInput,
} from './autopilot/signal-book.ts';
import { P0AlertNotifier } from './notifier.ts';
import { MacroQueryValidationError } from '../shared/macro-history.ts';
import { MacroHistoryService } from './macro-history.ts';
import { performanceModeSchema, performanceRangeSchema } from '../shared/performance.ts';
import { buildKisPerformanceSummary, buildPerformanceSnapshot } from './performance.ts';
import {
  evaluateEtfSnapshotFreshness,
  normalizeEtfAsOfDate,
} from '../shared/etf-pdf.ts';
import {
  EtfPdfSyncHttpError,
  EtfPdfSyncService,
  validateAndDeduplicateExplicitEtfCodes,
} from './etf-pdf-sync.ts';
import {
  ChartQueryValidationError,
  getChartSymbolPayload,
  getChartSymbolsPayload,
  parseChartSymbolQuery,
  parseChartSymbolsQuery,
  type ActiveChartAccountScope,
} from './chart-data.ts';

class StrategyMutationHttpError extends Error {
  readonly status: 404 | 409;
  readonly reasonCode: string;
  readonly extra?: Record<string, unknown>;
  constructor(
    status: 404 | 409,
    reasonCode: string,
    message: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'StrategyMutationHttpError';
    this.status = status;
    this.reasonCode = reasonCode;
    this.extra = extra;
  }
}

function isEligibleMasterStrategyInstrument(
  row:
    | { code: string; tradingHalted?: boolean; liquidation?: boolean; group: string }
    | undefined,
): boolean {
  return Boolean(
    row &&
      row.tradingHalted === false &&
      row.liquidation === false &&
      ['ST', 'EF'].includes(row.group),
  );
}

/**
 * 저장 전략의 환경·종목·규칙·오버레이 제약을 생성(`POST /api/strategies`)과 수정(`POST /api/strategies/update`)에서 동일 기준으로 검증한다.
 */
function validateStrategyEnvironmentAndCode(
  state: State,
  store: Store,
  strategy: {
    code: string;
    environment: 'demo' | 'kis-paper';
    rule?: Strategy['rule'];
    overlay?: Strategy['overlay'];
  },
): void {
  if (strategy.environment === 'demo') {
    assertCloseOnly(strategy.rule, strategy.overlay);
    if (
      !codeSchema.safeParse(strategy.code).success ||
      !state.instruments.some((s) => s.code === strategy.code)
    ) {
      throw new Error('지원하지 않는 종목입니다.');
    }
    return;
  }
  const masterData = store.masterData();
  const master = masterData.instruments;
  if (isPortfolioRule(strategy.rule)) {
    if (
      !portfolioCodes(strategy.rule).every((code) =>
        isEligibleMasterStrategyInstrument(master.find((s) => s.code === code)),
      )
    ) {
      throw new Error('지원하지 않는 종목입니다.');
    }
    return;
  }
  if (masterData.removed.some((r) => r.code === strategy.code)) {
    throw new Error('지원하지 않는 종목입니다.');
  }
  const masterRow = master.find((s) => s.code === strategy.code);
  if (masterRow) {
    if (!isEligibleMasterStrategyInstrument(masterRow)) {
      throw new Error('지원하지 않는 종목입니다.');
    }
    return;
  }
  if (master.length === 0) {
    const isCore28 = (DEFAULT_SYNC_UNIVERSE_CODES as readonly string[]).includes(strategy.code);
    if (!state.instruments.some((s) => s.code === strategy.code) && !isCore28) {
      throw new Error('지원하지 않는 종목입니다.');
    }
    return;
  }
  if (!state.instruments.some((s) => s.code === strategy.code)) {
    throw new Error('지원하지 않는 종목입니다.');
  }
}

/**
 * 대상 전략이 활성 `StrategyContract`, 전용 원장 `strategy_contract`, 또는 `trading-plans` 고정 계약에 연결되어 있는지 판정한다(Fail-Closed).
 */
function isStrategyBoundToFixedOrActiveContract(
  strategyId: string,
  store: Store,
  activeContract?: StrategyContract,
): boolean {
  if (activeContract?.strategyId === strategyId) return true;

  const boundRaw = store.strategyContract();
  if (typeof boundRaw === 'string' && boundRaw.trim().length > 0) {
    try {
      const parsed = JSON.parse(boundRaw) as { strategyId?: unknown };
      if (!parsed || typeof parsed !== 'object' || typeof parsed.strategyId !== 'string') {
        return true;
      }
      if (parsed.strategyId === strategyId) return true;
    } catch {
      return true;
    }
  }

  const plan = store.tradingPlan('strategy');
  if (
    plan?.draft?.fixed === true &&
    plan.draft.terms.kind === 'strategy' &&
    plan.draft.terms.strategyId === strategyId
  ) {
    return true;
  }
  if (
    plan?.previous?.fixed === true &&
    plan.previous.terms.kind === 'strategy' &&
    plan.previous.terms.strategyId === strategyId
  ) {
    return true;
  }

  const pins = store.pinnedRuns().filter((p) => p.kind === 'strategy');
  if (pins.length > 0 && store.path !== ':memory:') {
    let runsRoot: string | null = null;
    try {
      runsRoot = join(dirname(realpathSync(store.path)), 'trading-runs');
    } catch {
      return true;
    }
    for (const pin of pins) {
      if (plan?.draft?.id === pin.draftId || plan?.previous?.id === pin.draftId) continue;
      const manifestPath = join(
        runsRoot,
        planStem('strategy', pin.draftId),
        planStem('strategy', pin.runId) + '.json',
      );
      if (!existsSync(manifestPath)) continue;
      try {
        const bundle = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          config?: { strategyId?: unknown };
        };
        if (!bundle || typeof bundle !== 'object' || typeof bundle.config?.strategyId !== 'string') {
          return true;
        }
        if (bundle.config.strategyId === strategyId) return true;
      } catch {
        return true;
      }
    }
  }

  return false;
}

const KIS_FAILURE_KIND_LABELS: Record<KisFailure['kind'], string> = {
  missing: 'KIS 모의 설정 미주입',
  invalid: 'KIS 모의 설정 형식 오류',
  expired: 'KIS 인증 만료',
  permission: 'KIS 인증·권한 거부',
  'rate-limit': 'KIS 호출 한도 초과',
  network: 'KIS 통신 실패·시간 초과',
  upstream: 'KIS 외부 서버 오류',
  contract: 'KIS 응답 계약 불일치',
  rejected: 'KIS 조회 거부',
};

const UNSENT_ORDER_SUFFIX = '주문은 KIS로 전송되지 않았습니다.';
const UNKNOWN_DISPATCH_SUFFIX = '전송 여부 미확인 — 모의 매매 화면에서 원장을 대조하세요.';

const SAFE_RISK_HOOK_ERROR_KINDS: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'ReferenceError',
  'AggregateError',
  'AbortError',
  'SqliteError',
  'TimeoutError',
]);
const SAFE_RISK_HOOK_ERROR_CODE_RE = /^(ERR_[A-Z0-9_]{1,32}|SQLITE_[A-Z0-9_]{1,32})$/;
type RiskHookFailureMode = 'sync_throw' | 'then_getter_throw' | 'then_call_throw' | 'async_reject';

/**
 * `POST /api/kis/order` 차단 시 기록할 `KIS 주문 요청 차단` 이벤트 상세 사유를 생성한다.
 * - `"주문은 KIS로 전송되지 않았습니다."` 표기는 구조적으로 전송 이전임이 확실한 경우
 *   (`ZodError`, 본문 파싱 오류, `KisNotSent`, 명시적 사전 조회 `PaperPreflightStage` 태그 오류)에만 한정한다.
 * - 주문/정정취소 엔드포인트(`order-cash`, `order-rvsecncl`), 사전 조회 단계가 없는 `KisFailure`,
 *   일반 `Error` 폴백에서는 절대 미전송을 단정하지 않고 원장 대조 필요로 표기하며 내부 런타임 원문을 노출하지 않는다.
 */
export function formatKisOrderBlockDetail(error: unknown, kis: KisClient): string {
  const cleanText = (raw: string, maxLen = 120): string => {
    const normalized = kis.redactSensitive(raw).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
  };

  // 1) 구조적 전송 이전 확정: 입력/본문 스키마 검증 실패
  if (
    error instanceof ZodError ||
    (error instanceof Error && (error.message === '입력 크기 제한을 초과했습니다.' || error.message === '올바른 JSON 입력이 필요합니다.'))
  ) {
    return `입력 검증 실패로 주문이 차단되었습니다. 종목·수량·가격·요청 ID 형식을 확인하세요. ${UNSENT_ORDER_SUFFIX}`;
  }

  // 1-b) 구조적 전송 이전 확정: 단일 호스트 계좌 배타 Lease 충돌 또는 전송 직전 소유권 상실(409)
  if (error instanceof AccountLeaseLostError) {
    return `계좌 배타 점유 차단(전송 직전 계좌 점유 소유권 변경). ${UNSENT_ORDER_SUFFIX}`;
  }
  if (error instanceof AccountLeaseConflictError) {
    return `계좌 배타 점유 차단(다른 실행기가 동일 계좌를 점유 중). ${UNSENT_ORDER_SUFFIX}`;
  }
  // 2) 주문/정정취소 전송 엔드포인트 오류: 절대 미전송 단정 금지
  const isOrderDispatchEndpoint = (endpoint?: string): boolean =>
    Boolean(endpoint && (endpoint.endsWith('/order-cash') || endpoint.endsWith('/order-rvsecncl')));

  if (error instanceof KisFailure && !(error instanceof KisNotSent) && isOrderDispatchEndpoint(error.endpoint)) {
    const parts = [KIS_FAILURE_KIND_LABELS[error.kind]];
    if (error.httpStatus !== undefined) parts.push(`HTTP ${error.httpStatus}`);
    if (error.code) parts.push(error.code);
    return kis.redactSensitive(`KIS 주문 요청 처리 중 오류(${parts.join(', ')})가 발생했습니다. ${UNKNOWN_DISPATCH_SUFFIX}`);
  }

  // 3) 구조적 전송 이전 확정: 명시적 사전 조회(preflight) 단계 태그가 붙은 오류
  const stage = readPaperPreflightStage(error);
  const preflightEndpointLabel = (endpoint?: string): string | undefined => {
    if (!endpoint) return undefined;
    if (endpoint.endsWith('/inquire-balance')) return '사전 잔고 조회';
    if (endpoint.endsWith('/inquire-daily-ccld')) return '사전 계좌·주문 조회';
    if (endpoint.endsWith('/inquire-price')) return '사전 시세 조회';
    if (endpoint.endsWith('/inquire-psbl-order')) return '사전 주문가능금액 조회';
    if (endpoint.endsWith('/inquire-asking-price-exp-ccn')) return '사전 호가 조회';
    if (endpoint.endsWith('/tokenP')) return '사전 인증 토큰 발급';
    return undefined;
  };
  const stageLabel =
    stage === 'balance'
      ? ((error instanceof KisFailure ? preflightEndpointLabel(error.endpoint) : undefined) ?? '사전 잔고·계좌 조회')
      : stage === 'quote'
        ? '사전 시세 조회'
        : stage === 'buying-power'
          ? '사전 주문가능금액 조회'
          : stage === 'orderbook'
            ? '사전 호가 조회'
            : undefined;

  if (stageLabel) {
    if (error instanceof KisFailure) {
      const parts = [KIS_FAILURE_KIND_LABELS[error.kind]];
      if (error.httpStatus !== undefined) parts.push(`HTTP ${error.httpStatus}`);
      if (error.code) parts.push(error.code);
      return kis.redactSensitive(`${stageLabel} 실패(${parts.join(', ')})로 주문이 차단되었습니다. ${UNSENT_ORDER_SUFFIX}`);
    }
    return `${stageLabel} 실패로 주문이 차단되었습니다. ${UNSENT_ORDER_SUFFIX}`;
  }

  // 4) 구조적 전송 이전 확정: PaperLocalRejectedError(reason='local-validation') 및 KisNotSent
  //    내부 경로·원시 예외 문자열이 클라이언트로 노출되지 않도록 정적 공개 분류 문구만 반환한다(m2).
  if (error instanceof PaperLocalRejectedError || error instanceof KisNotSent) {
    const rawReason = cleanText(error.message);
    if (!rawReason) {
      return `사전 검증 차단으로 주문이 거부되었습니다. ${UNSENT_ORDER_SUFFIX}`;
    }
    if (!(error instanceof PaperLocalRejectedError) && error.kind === 'rate-limit') {
      return `호출 대기열 차단(KIS 요청 대기 상한 초과). ${UNSENT_ORDER_SUFFIX}`;
    }
    if (/수동 주문 한도/.test(rawReason)) {
      return `위험 한도 차단(KIS 수동 주문 한도 초과). ${UNSENT_ORDER_SUFFIX}`;
    }
    if (/긴급정지|신규 주문 정지|손실 한도|주문 한도|투자 한도|수량.*한도|위험 설정/.test(rawReason)) {
      return `위험 한도 차단(긴급정지 또는 주문·투자·손실 한도 조건 미충족). ${UNSENT_ORDER_SUFFIX}`;
    }
    if (/승인|계약|시간창|특별 개장일|달력 스냅샷/.test(rawReason)) {
      return `승인·실행 조건 차단(승인 범위·전략 계약 또는 거래 시간창 불일치). ${UNSENT_ORDER_SUFFIX}`;
    }
    if (/시세|거래정지|가격 제한|호가|지연|신선도|상한가/.test(rawReason)) {
      return `시세·종목 검증 차단(시세 신선도·호가·가격 제한 또는 거래 상태 미충족). ${UNSENT_ORDER_SUFFIX}`;
    }
    if (/응답 불명|원장|기록 한도|미체결|중복|동일 요청 ID|보유 수량|매수 가능|매도 가능|현금 여유|모순|아카이브/.test(rawReason)) {
      return `원장·잔고 검증 차단(미해결 원장·중복 요청 또는 주문 가능 잔고·수량 부족). ${UNSENT_ORDER_SUFFIX}`;
    }
    return `사전 검증 차단(주문 전 안전 검증 조건 미충족). ${UNSENT_ORDER_SUFFIX}`;
  }

  // 5) 사전 조회 단계 태그 없는 KisFailure (!KisNotSent): 전송 여부 미확인
  if (error instanceof KisFailure) {
    const parts = [KIS_FAILURE_KIND_LABELS[error.kind]];
    if (error.httpStatus !== undefined) parts.push(`HTTP ${error.httpStatus}`);
    if (error.code) parts.push(error.code);
    return kis.redactSensitive(`KIS 요청 처리 중 오류(${parts.join(', ')})로 주문 처리가 중단되었습니다. ${UNKNOWN_DISPATCH_SUFFIX}`);
  }

  // 6) 일반 Error / 비-KIS 내부 런타임 오류 폴백: 미전송 단정 금지 + 내부 원문 비노출
  return `주문 처리 중 확인이 필요한 오류가 발생했습니다. ${UNKNOWN_DISPATCH_SUFFIX}`;
}

async function body(req: IncomingMessage, limit = 16384) {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new Error('입력 크기 제한을 초과했습니다.'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown; } catch { throw new Error('올바른 JSON 입력이 필요합니다.'); }
}
const API_CSP_HEADER = "default-src 'none'; frame-ancestors 'none'";
const STATIC_CSP_SCRIPT_PREFIX = "default-src 'self'; script-src 'self'";
const STATIC_CSP_SUFFIX =
  "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
const STATIC_CSP_HEADER = `${STATIC_CSP_SCRIPT_PREFIX}${STATIC_CSP_SUFFIX}`;

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

/**
 * 정적 파일 응답용 `Content-Security-Policy` 헤더를 생성한다.
 * - 기본 SPA 및 정적 자산은 `script-src 'self'`만 허용한다(`'unsafe-inline'`·`'unsafe-eval'` 금지).
 * - 단일 오프라인 뷰어 `/project-map.html`은 WHATWG HTML 입력 스트림 개행 정규화(`\r\n`·`\r` → `\n`)를
 *   동일하게 적용한 정적 인라인 `<script>` 블록의 SHA-256 해시를 계산해 CRLF/LF 환경 차이에 따른 해시 불일치를 방지한다.
 */
export function buildStaticCspHeader(path: string, bytes: Buffer): string {
  if (path !== '/project-map.html') return STATIC_CSP_HEADER;
  const html = bytes.toString('utf8');
  const scriptHashes: string[] = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    const attrs = match[1] ?? '';
    const scriptBody = match[2] ?? '';
    if (/\bsrc\s*=/i.test(attrs) || scriptBody.length === 0) continue;
    const normalizedScriptBody = scriptBody.replace(/\r\n?/g, '\n');
    const digest = createHash('sha256').update(normalizedScriptBody, 'utf8').digest('base64');
    scriptHashes.push(`'sha256-${digest}'`);
  }
  if (scriptHashes.length === 0) return STATIC_CSP_HEADER;
  return `${STATIC_CSP_SCRIPT_PREFIX} ${scriptHashes.join(' ')}${STATIC_CSP_SUFFIX}`;
}

function json(res: ServerResponse, status: number, data: unknown, method?: string) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': API_CSP_HEADER,
  });
  res.end(method === 'HEAD' ? undefined : JSON.stringify(data));
}
/**
 * 격리 연구 DB(`research.sqlite`)에서 Plane P 자율 모의매매에 편입 가능한 승격 후보만 읽기 전용·Fail-Closed로 조회한다.
 * - `server/autopilot/signal-book.ts`의 단일 공용 진입 가드(`isAutopilotArmableStudioCandidate`)를 그대로 적용하여
 *   Stage 1 전용 `candidate`, `armingEligible !== true`(명시 시), `stage2RequiredForArming === true`,
 *   `forwardExecutionVerification.passed !== true`, `backtestDataIntegrity.passed !== true` 및 손상된 `evidence_json`을 차단한다.
 */
export function readPromotedStudioCandidatesFromResearchDb(
  workspaceDbPath: string,
  explicitResearchDbPath?: string,
): PromotedStudioCandidateInput[] {
  try {
    let targetResearchPath: string | null = null;
    if (explicitResearchDbPath !== undefined) {
      if (explicitResearchDbPath === ':memory:') return [];
      targetResearchPath = resolve(explicitResearchDbPath);
    } else {
      if (workspaceDbPath === ':memory:' || !existsSync(workspaceDbPath)) return [];
      targetResearchPath = join(dirname(realpathSync(workspaceDbPath)), 'research.sqlite');
    }
    if (!targetResearchPath || !existsSync(targetResearchPath)) return [];
    if (
      workspaceDbPath !== ':memory:' &&
      existsSync(workspaceDbPath) &&
      realpathSync(targetResearchPath) === realpathSync(workspaceDbPath)
    ) {
      return [];
    }
    const roDb = new DatabaseSync(targetResearchPath, { open: true, readOnly: true });
    try {
      const rows = roDb
        .prepare(
          `SELECT c.id AS id,
                  c.run_id AS run_id,
                  c.genome_id AS genome_id,
                  c.artifact_hash AS artifact_hash,
                  c.eligible AS eligible,
                  c.recommended_stage AS recommended_stage,
                  c.evidence_json AS evidence_json,
                  g.stage AS genome_stage,
                  g.genome_json AS genome_json,
                  r.dataset_sha AS run_dataset_sha
           FROM research_candidates c
           JOIN research_genomes g ON g.genome_id = c.genome_id
           LEFT JOIN research_runs r ON r.id = c.run_id
           WHERE c.eligible = 1
             AND c.recommended_stage = 'paper_probation'
           ORDER BY c.created_at DESC, c.rowid DESC
           LIMIT 50`,
        )
        .all() as Array<Record<string, unknown>>;
      const out: PromotedStudioCandidateInput[] = [];
      for (const row of rows) {
        const recStage = String(row.recommended_stage ?? '');

        if (typeof row.evidence_json !== 'string' || row.evidence_json.trim().length === 0) {
          // 빈/누락 evidence_json(parsedEvidence === null 유발)은 Fail-Closed로 오토파일럿 편입 차단
          continue;
        }
        let parsedEvidence: Record<string, unknown>;
        try {
          const rawEv = JSON.parse(row.evidence_json) as unknown;
          if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) {
            continue;
          }
          parsedEvidence = rawEv as Record<string, unknown>;
        } catch {
          // 손상된 evidence_json은 Fail-Closed로 오토파일럿 편입 차단
          continue;
        }

        const isEligible = Number(row.eligible) === 1;
        if (
          !isAutopilotArmableStudioCandidate({
            eligible: isEligible,
            stage: recStage,
            evidence: parsedEvidence,
          })
        ) {
          continue;
        }

        let rawGenome: unknown;
        try {
          rawGenome = JSON.parse(String(row.genome_json ?? '{}'));
        } catch {
          // 단일 행의 손상된 genome_json이 나머지 유효 paper_probation 후보 전체를 0건으로 붕괴시키지 않도록 행 단위 격리
          continue;
        }
        const parsedGenome = validateStrategyGenome(rawGenome);
        if (!parsedGenome.ok) continue;
        const evidenceDatasetSha =
          parsedEvidence &&
          typeof parsedEvidence.datasetSha === 'string' &&
          parsedEvidence.datasetSha.length > 0
            ? parsedEvidence.datasetSha
            : null;
        const datasetSha =
          typeof row.run_dataset_sha === 'string' && row.run_dataset_sha.length > 0
            ? row.run_dataset_sha
            : evidenceDatasetSha;
        out.push({
          candidateId: String(row.id),
          genomeId: String(row.genome_id),
          stage: 'paper_probation',
          eligible: Number(row.eligible) === 1,
          armingEligible: true,
          artifactHash: String(row.artifact_hash),
          datasetSha,
          genome: parsedGenome.genome,
        });
      }
      return out;
    } finally {
      roDb.close();
    }
  } catch {
    return [];
  }
}

export interface HttpServerSecurityOptions {
  /** `true`이면 외부 네트워크 수집·전송을 유발할 수 있는 HTTP 엔드포인트와 스케줄러를 오프라인 차단(503)한다. */
  demoOfflineOnly?: boolean;
  /** `true`이면 `morning-analysis` 등 외부 CLI 자식 프로세스 실행 경로를 비활성화한다. */
  disableExternalCliSubprocess?: boolean;
  /** 단위 테스트 격리 기동 시 `process.env` 대신 참조할 환경변수 객체. */
  runtimeEnv?: NodeJS.ProcessEnv;
  /** 부팅 마커 확정 전 조기 HTTP 트래픽 유입을 차단하기 위한 준비 완료 게이트 콜백. */
  isTrafficGateOpen?: () => boolean;
}

const DEMO_OFFLINE_BLOCKED_POST_PATHS: ReadonlySet<string> = new Set([
  '/api/morning/generate',
  '/api/morning/scan',
  '/api/morning/carry/start',
  '/api/morning/close',
  '/api/morning/approve',
  '/api/data/sync',
  '/api/data/etf-pdf/sync',
  '/api/data/master/refresh',
  '/api/data/daily',
  '/api/data/daily/step',
  '/api/market/quote',
  '/api/autopilot/arm',
  '/api/kis/check',
  '/api/kis/market',
  '/api/kis/orderbook',
  '/api/kis/intraday',
  '/api/kis/orders',
  '/api/kis/order',
  '/api/kis/cancel',
  '/api/kis/revise',
  '/api/kis/cancel-probe',
  '/api/kis/recovery/inspect',
  '/api/kis/recovery/confirm',
  '/api/kis/realtime/start',
  '/api/kis/realtime/reconcile',
  '/api/kis/strategies/run',
]);

export function makeServer(
  store: Store,
  kis = KisClient.fromEnvironment(),
  ports = [4303, 4304],
  approval?: PaperApproval,
  realtimeOptions?: { config?: RealtimeConfig; connect?: SocketFactory; now?: () => number },
  contract?: StrategyContract,
  checkInstrument?: () => void,
  researchOptions?: ResearchMountOptions,
  alertNotifier?: P0AlertNotifier,
  macroHistoryService?: MacroHistoryService,
  etfPdfSyncService?: EtfPdfSyncService,
  securityOptions?: HttpServerSecurityOptions,
) {
  const demoOfflineOnly = securityOptions?.demoOfflineOnly === true;
  const runtimeEnv = securityOptions?.runtimeEnv ?? process.env;
  const disableExternalCliSubprocess =
    securityOptions?.disableExternalCliSubprocess === true ||
    runtimeEnv.GON_STOCK_CONTAINER_MODE === 'live_paper' ||
    runtimeEnv.GON_STOCK_CONTAINER_MODE === 'demo';
  const paper = new PaperBroker(store, kis, approval, contract, checkInstrument);
  let research: ResearchMountHandle;
  try {
    const envForwardPaperDir = process.env.GON_ALPHA_FORWARD_PAPER_DIR?.trim();
    research = createResearchMount(
      { getRiskHalted: () => store.read().risk.halted, getWorkspaceDbPath: () => store.path },
      {
        rsiDir: process.env.GON_ORCA_RSI_DIR,
        forwardPaperDir:
          envForwardPaperDir && envForwardPaperDir.length > 0 ? envForwardPaperDir : undefined,
        aiAlphaDir: process.env.GON_AI_ALPHA_DIR,
        resolveSymbolNames: (codes) => {
          const resolved = new Map<string, string>(store.lookupMasterNamesReadOnly(codes));
          for (const raw of codes) {
            const code = raw.trim().toUpperCase();
            if (!code || resolved.has(code)) continue;
            const fallback = STATIC_EXTENDED_SYMBOL_NAMES.get(code);
            if (fallback) resolved.set(code, fallback);
          }
          return resolved;
        },
        nodeEnv: process.env.NODE_ENV,
        projectRoot: process.cwd(),
        ...researchOptions,
      },
    );
  } catch (err) {
    if (isResearchSecurityError(err)) throw err;
    research = createDegradedResearchMount(err);
  }
  const market: MarketData = new MarketData(
    store,
    kis,
    fetch,
    (): boolean => sync.running,
    () => paper.timingPolicy?.exchangeNotice,
  );
  paper.setEnvExchangeNotice(market.envNotice);
  const morningNow = realtimeOptions?.now ?? (() => Date.now());
  const macroHistory =
    macroHistoryService ??
    new MacroHistoryService({
      now: morningNow,
      fredApiKey: runtimeEnv.FRED_API_KEY,
    });
  const etfPdfSync =
    etfPdfSyncService ??
    new EtfPdfSyncService({
      store,
      now: morningNow,
      getHeldCodes: () =>
        kis
          .connection()
          .balance?.positions.filter((p) => p.qty > 0)
          .map((p) => p.code) ?? [],
      getAccountFingerprint: () => (kis.configured() ? kis.accountFingerprint() : 'unconfigured'),
    });
  const startupDay = seoulDay(morningNow());
  const startupNotice = paper.isDedicatedRun()
    ? (paper.effectiveNoticeFor(startupDay) ?? paper.pinnedRunNotice())
    : (market.noticeFor(startupDay) ?? paper.timingPolicy?.exchangeNotice ?? market.envNotice);
  const realtime = new Realtime(
    store,
    paper,
    realtimeOptions?.config ?? Realtime.configuration(startupNotice, runtimeEnv),
    realtimeOptions?.connect,
    realtimeOptions?.now,
    undefined,
    market.envNotice,
  );
  const account = () => (kis.configured() ? kis.accountFingerprint() : 'unconfigured');
  const notifier =
    alertNotifier ??
    new P0AlertNotifier({
      env: runtimeEnv,
      now: realtimeOptions?.now,
      extraSecretsProvider: () => [realtime.configuredHtsId(), realtime.configuredApprovalKey()],
    });
  paper.setNotifier(notifier);
  kis.setCircuitBreakerObserver((info) => {
    notifier.notifyP0({
      eventType: 'circuit_breaker',
      entityKey: account(),
      title: 'KIS API 연속 치명 오류 서킷브레이커 발동',
      detail: `${info.endpoint} 연속 ${info.consecutiveFailures}회 실패(${info.kind}) · ${info.message}`,
      severity: 'critical',
    });
  });
  const scan = new MorningScan(store, kis, market);
  const sync = new MarketDataSync(
    store,
    kis,
    market,
    () => scan.state.running,
    async (ctx) => {
      await etfPdfSync.sync(
        {
          targetDate: ctx.targetDate,
          trigger: ctx.trigger === 'post_close' ? 'post_close' : 'manual',
        },
        {
          syncRunId: ctx.runId,
          onConcurrent: 'join',
        },
      );
    },
  );
  const readPromotedStudioCandidates = (): PromotedStudioCandidateInput[] =>
    readPromotedStudioCandidatesFromResearchDb(store.path, researchOptions?.researchDbPath);
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: Boolean(approval || contract),
    now: realtimeOptions?.now,
    notice: market.envNotice,
    readPromotedStudioCandidates,
    notifier,
  });
  if (!demoOfflineOnly && !approval && !contract) {
    autopilot.startIdlePreOpenBackfillTimer();
    autopilot.startProlongedHaltWatchdogTimer();
  }
  const emitSafeRiskHookWarningLine = (line: string): void => {
    try {
      console.warn(line);
    } catch {
      // 로깅 어댑터(console.warn)가 지속 예외를 던져도 커밋된 HTTP 200 응답으로 전파하지 않고 stderr 단일 보조 기록만 시도한다.
      try {
        process.stderr.write(`${line}\n`);
      } catch {
        // 표준오류 스트림까지 닫힌 경우 커밋 완료된 위험 한도 응답 보존을 최우선으로 무시한다.
        void 0;
      }
    }
  };
  const logRiskUpdatedHookWarning = (
    committedRevision: number,
    failureMode: RiskHookFailureMode,
    hookError: unknown,
  ): void => {
    try {
      let errorKind = 'NonError';
      let errorCode: string | undefined;
      if (hookError instanceof Error) {
        errorKind = 'UnknownError';
        try {
          const rawName = hookError.name;
          if (typeof rawName === 'string' && SAFE_RISK_HOOK_ERROR_KINDS.has(rawName)) {
            errorKind = rawName;
          }
        } catch {
          // 비정상 name getter 예외는 고정 'UnknownError'로 귀결한다.
          errorKind = 'UnknownError';
        }
        try {
          const rawCode = (hookError as { code?: unknown }).code;
          if (typeof rawCode === 'string' && SAFE_RISK_HOOK_ERROR_CODE_RE.test(rawCode)) {
            errorCode = rawCode;
          }
        } catch {
          // 비정상 code getter 예외 시 선택 필드를 생략한다.
          errorCode = undefined;
        }
      }
      emitSafeRiskHookWarningLine(
        JSON.stringify({
          level: 'warn',
          event: 'risk_updated_hook_isolated',
          path: '/api/risk',
          revision: committedRevision,
          failureMode,
          errorKind,
          ...(errorCode !== undefined ? { errorCode } : {}),
        }),
      );
    } catch {
      // 직렬화 등 예기치 않은 내부 오류 시에도 임의 문자열 없는 최소 고정 레코드만 best-effort로 남긴다.
      emitSafeRiskHookWarningLine(
        '{"level":"warn","event":"risk_updated_hook_isolated","path":"/api/risk","errorKind":"UnknownError"}',
      );
    }
  };
  /**
   * `PaperAutopilot.onRiskUpdated(): void`는 외부 네트워크 호출이 없는 로컬 SQLite 동기 `void` 계약이다.
   * 저장소 커밋 직후 동일 동기 턴에서 즉시 호출하며, 비정상 스텁이 thenable을 반환하더라도 `await`로
   * HTTP 응답·후속 `POST /api/risk` 커밋·종료 드레인을 블로킹하지 않는다.
   * 완료를 기다리지 않고 이행 시 고정 경고(`risk_updated_hook_async_ignored`)를,
   * 거부 시 격리 경고(`risk_updated_hook_isolated`)를 남기도록 핸들러만 비차단 부착해 격리한다.
   */
  const invokeRiskUpdatedHookSafely = (committedRevision: number): void => {
    let hookOutcome: unknown;
    try {
      hookOutcome = autopilot.onRiskUpdated();
    } catch (syncError) {
      logRiskUpdatedHookWarning(committedRevision, 'sync_throw', syncError);
      return;
    }
    if (
      hookOutcome === null ||
      (typeof hookOutcome !== 'object' && typeof hookOutcome !== 'function')
    ) {
      return;
    }
    let thenFn: unknown;
    try {
      thenFn = (hookOutcome as { then?: unknown }).then;
    } catch (getterError) {
      logRiskUpdatedHookWarning(committedRevision, 'then_getter_throw', getterError);
      return;
    }
    if (typeof thenFn !== 'function') {
      return;
    }
    try {
      const chained = (
        thenFn as (
          onFulfilled: () => void,
          onRejected: (reason: unknown) => void,
        ) => unknown
      ).call(
        hookOutcome,
        () => {
          emitSafeRiskHookWarningLine(
            JSON.stringify({
              level: 'warn',
              event: 'risk_updated_hook_async_ignored',
              path: '/api/risk',
              revision: committedRevision,
            }),
          );
        },
        (asyncReason: unknown) => {
          logRiskUpdatedHookWarning(committedRevision, 'async_reject', asyncReason);
        },
      );
      if (chained instanceof Promise) {
        chained.catch((secondaryReason: unknown) => {
          logRiskUpdatedHookWarning(committedRevision, 'async_reject', secondaryReason);
        });
      }
    } catch (callError) {
      logRiskUpdatedHookWarning(committedRevision, 'then_call_throw', callError);
    }
  };
  let generating = false;
  async function resolveCarryPrevious(day: string) {
    if (!store.pendingCarry(account()) || !realtime.canApproveMorning(day)) return null;
    const end = addDays(day.replaceAll('-', ''), -1),
      from = addDays(end, -21);
    const bars = await kis.dailyPage(
      { id: randomUUID(), code: '069500', from, to: end, adjustment: 'raw' },
      from,
      end,
    );
    const previous = bars
      .filter((b) => b.volume > 0)
      .map((b) => b.date)
      .sort()
      .at(-1);
    return previous ? previous.replace(/^(....)(..)(..)$/, '$1-$2-$3') : null;
  }
  async function bindCarry(day: string) {
    const previousDay = await resolveCarryPrevious(day);
    if (previousDay) store.bindNextSession(account(), previousDay, day);
  }
  function checkIfAbsentMorningConflict(day: string, key: string, opening: number) {
    if (!checkCalendarFreshness(day).fresh || !isKrxTradingDay(day)) {
      return { reasonCode: 'NON_TRADING_DAY', error: 'KRX 비거래일 또는 달력 만료 상태에서는 조건부 장전 보고서를 생성하지 않습니다.' };
    }
    if (morningNow() >= opening) {
      return { reasonCode: 'OUTSIDE_PRE_OPEN_WINDOW', error: '개장 시각 이후에는 조건부 장전 보고서를 생성하지 않습니다.' };
    }
    if (store.morning(key, day)) {
      return { reasonCode: 'REPORT_ALREADY_EXISTS', error: '당일 장전 보고서가 이미 존재하여 덮어쓰지 않습니다.' };
    }
    if (store.pendingCarry(key)) {
      return { reasonCode: 'PENDING_CARRY_PRESENT', error: '미결 이월 포지션이 존재하여 조건부 자동 생성을 건너뜁니다.' };
    }
    return null;
  }
  const IF_ABSENT_ABORT = Symbol('IF_ABSENT_ABORT');
  async function generateMorning(opts?: { ifAbsentOnly?: boolean }): Promise<MorningReport> {
    const day = seoulDay(morningNow());
    const key = account();
    const opening = Date.parse(day + 'T' + realtime.morningOpenTime(day) + ':00+09:00');
    if (isKstWeekend(day)) throw new Error('주말에는 장전 보고서를 생성하지 않습니다. 평일 공휴일은 현재 차단 대상이 아닙니다.');
    if (generating) throw new Error('보고서를 작성 중입니다.');
    const prior = store.morning(key, day);
    if (prior && morningNow() >= opening) return prior;
    if (prior?.approvedAt) throw new Error('이미 승인한 오늘 계획입니다.');
    generating = true;
    try {
      const observedNow = morningNow();
      const cutoff = Math.min(observedNow, opening);
      const [{ news, gaps }, indicators] = await Promise.all([
        collectNews(cutoff, undefined, undefined, observedNow),
        observedNow <= opening
          ? collectIndicators(observedNow)
          : Promise.resolve([]),
      ]);
      const connection =
        kis.configured() &&
        !approval &&
        !contract &&
        morningNow() < opening
          ? await kis.balance(true)
          : kis.connection();
      const report = buildMorning(
        store,
        connection,
        morningNow(),
        news,
        gaps,
        indicators,
        realtime.morningOpenTime(day),
      );
      if (
        report.cash !== null &&
        morningNow() < opening
      ) {
        if (!opts?.ifAbsentOnly || !store.pendingCarry(key)) {
          try{await bindCarry(day);}catch{report.gaps.push('직전 거래일 미확인 · 이월 매도 감시 보류');}
        }
        const monitored = new Set(store.carry(key, day).map((p) => p.code));
        report.candidates = report.candidates.filter((p) => {
          if (!/^\d{6}$/.test(p.code) || (!monitored.has(p.code) && monitored.size >= 18)) {
            report.gaps.push(p.name + ' · 실시간 구독 범위 밖, 자동매매 제외');
            return false;
          }
          monitored.add(p.code);
          return true;
        });
        await applyExposure(report, store, kis, morningNow());
        report.createdAt = new Date(morningNow()).toISOString();
      }
      if (
        !disableExternalCliSubprocess &&
        runtimeEnv.STOCK_MORNING_ANALYST_MODEL &&
        morningNow() < opening
      ) {
        try {
          const { docs, coverage } = await collectPublicDocuments(report.news);
          if (coverage.attempted > 0) report.analysisCoverage = coverage;
          report.analysis = await analyzeCollectedDocuments(
            docs,
            runtimeEnv.STOCK_MORNING_ANALYST_MODEL,
            coverage,
            report.candidates,
          );
        } catch {
          report.gaps.push('전문가 원문 분석 미확인');
        }
        report.createdAt = new Date(morningNow()).toISOString();
      }
      if(process.env.STOCK_MORNING_COST_BPS){
        try{report.costBps=z.object({buy:z.number().min(0).lt(1000),sell:z.number().min(0).lt(1000)}).strict().parse(JSON.parse(process.env.STOCK_MORNING_COST_BPS));}
        catch{report.gaps.push('편도 비용률 미확인 · 장후 순기여 미측정');}
      }
      if (process.env.STOCK_MORNING_REPLAY) {
        try {
          const raw = await readFile(process.env.STOCK_MORNING_REPLAY, 'utf8');
          report.research = researchDecision(JSON.parse(raw), day);
          if (report.equity && report.research.fraction)
            report.dailyLoss = Math.min(
              report.dailyLoss,
              Math.max(1, Math.floor(report.equity * report.research.fraction)),
            );
        } catch {
          report.gaps.push('과거 검증 자료 부족 또는 형식 오류 · 손실 기준 미측정');
        }
      }
      if (opts?.ifAbsentOnly) {
        const postConflict = checkIfAbsentMorningConflict(day, key, opening);
        if (postConflict) throw { [IF_ABSENT_ABORT]: postConflict };
      }
      if (morningNow() >= opening && prior) return prior;
      if (morningNow() >= opening) {
        report.createdAt = new Date(morningNow()).toISOString();
        report.approvalBlocked = true;
        report.approvalBlockReasons = [...new Set([...(report.approvalBlockReasons ?? []), AFTER_OPEN_BLOCK_REASON])];
        if (!report.gaps.some((g) => g.includes(APPROVAL_BLOCK_TEXT))) {
          report.gaps.push(AFTER_OPEN_BLOCK_REASON);
        }
      }
      if (report.day !== day) throw new Error('거래일이 바뀌었습니다. 다시 작성하세요.');
      store.saveMorning(key, report);
      return store.morning(key,day)??report;
    } finally {
      generating = false;
    }
  }
  function evaluateMorningApproval(report: MorningReport | null, day: string, now: number): MorningApprovalState {
    if (!report) return { allowed: false, reasons: [] };
    const reasons: string[] = [];
    const addReason = (reason: string) => {
      if (reason && !reasons.includes(reason)) reasons.push(reason);
    };
    const today = seoulDay(now);
    if (day !== today) addReason('과거 거래일 보고서는 열람 전용입니다.');
    if (approval || contract) addReason('전용 실행 중에는 일반 장전 계획을 승인할 수 없습니다.');
    if (!kis.configured()) addReason('KIS 모의 계좌 설정이 필요합니다.');
    const reportBlock = reportApprovalBlocked(report);
    for (const reason of reportBlock.reasons) addReason(reason);
    if (reportBlock.blocked && reportBlock.reasons.length === 0) addReason(APPROVAL_BLOCK_TEXT);
    if (report.equity === null || report.equity <= 0) addReason(MISSING_BALANCE_BLOCK_REASON);
    if (Date.parse(report.createdAt) >= Date.parse(day + 'T' + realtime.morningOpenTime(day) + ':00+09:00')) {
      addReason(AFTER_OPEN_BLOCK_REASON);
    }
    if (!realtime.canApproveMorning(day)) {
      addReason('당일 공식 거래일·실시간 설정 확인이 필요합니다.');
    } else {
      const prepare = realtime.checkPrepareMorning(report);
      if (!prepare.ok) addReason(prepare.reason);
    }
    if (store.read().risk.halted) addReason('긴급정지가 켜져 있어 당일 승인을 차단했습니다.');
    if (autopilot.isArmed()) addReason('자율 모의매매가 가동 중입니다. 먼저 자율 운용을 해제하세요.');
    return { allowed: reasons.length === 0, reasons };
  }
  const instanceId = randomUUID();
  const startedAt = new Date().toISOString();
  const origins = new Set(ports.filter(port => port > 0).flatMap(port => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]));
  const hosts = new Set([...origins].map(origin => new URL(origin).host));
  let shuttingDown = false;
  let inFlightHttpHandlers = 0;
  const httpIdleWaiters = new Set<() => void>();
  const waitForHttpHandlersIdle = async (waitMs: number): Promise<boolean> => {
    if (inFlightHttpHandlers === 0) return true;
    const bounded = Math.max(1, Math.floor(waitMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        new Promise<true>((resolveIdle) => {
          if (inFlightHttpHandlers === 0) {
            resolveIdle(true);
            return;
          }
          const onIdle = () => {
            if (inFlightHttpHandlers === 0) {
              httpIdleWaiters.delete(onIdle);
              resolveIdle(true);
            }
          };
          httpIdleWaiters.add(onIdle);
        }),
        new Promise<false>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), bounded);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const server = createServer(async (req, res) => {
    inFlightHttpHandlers += 1;
    try {
      if (!hosts.has(req.headers.host ?? '') || (req.headers.origin && !origins.has(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') { json(res, 403, { error: '로컬 워크스페이스에서만 접근할 수 있습니다.' }); return; }
      if (securityOptions?.isTrafficGateOpen && !securityOptions.isTrafficGateOpen()) {
        json(
          res,
          503,
          {
            ok: false,
            status: 'booting',
            error: '서버 기동 최종 단계(부팅 마커 확정)가 완료되기 전에는 요청을 처리하지 않습니다.',
          },
          req.method,
        );
        return;
      }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/api' || path.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', API_CSP_HEADER);
    }
    let eventRequestId: string | undefined;
    try {
      if (path === '/api/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        if (shuttingDown) {
          json(res, 503, { ok: false, status: 'shutting_down' }, req.method);
          return;
        }
        json(res, 200, { ok: true, status: 'alive' }, req.method);
        return;
      }
      if (path === '/api/readyz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        if (shuttingDown) {
          json(res, 503, { ok: false, status: 'not_ready', reason: 'shutting_down' }, req.method);
          return;
        }
        let readiness: { ok: true } | { ok: false; reason: 'store_closed' | 'store_unreadable' };
        try {
          readiness = store.checkReady();
        } catch {
          readiness = { ok: false, reason: 'store_unreadable' };
        }
        if (!readiness.ok) {
          json(res, 503, { ok: false, status: 'not_ready', reason: readiness.reason }, req.method);
          return;
        }
        json(res, 200, { ok: true, status: 'ready' }, req.method);
        return;
      }
      if (path === '/api/research' || path.startsWith('/api/research/')) {
        await research.handle(req, res, path); return;
      }
      if (path === '/api/state' && req.method === 'GET') {
        const now = new Date().toISOString();
        const redactFn = (text: string) => kis.redactSensitive(text);
        const rawAutopilotSnap = autopilot.snapshot();
        const autopilotSnap = {
          ...rawAutopilotSnap,
          message: redactFn(rawAutopilotSnap.message),
          events: rawAutopilotSnap.events.map((ev) => ({
            ...ev,
            title: redactFn(ev.title),
            detail: redactFn(ev.detail),
          })),
          lastProtectiveResumeEvaluation: rawAutopilotSnap.lastProtectiveResumeEvaluation
            ? {
                ...rawAutopilotSnap.lastProtectiveResumeEvaluation,
                blockReasons: rawAutopilotSnap.lastProtectiveResumeEvaluation.blockReasons.map(redactFn),
              }
            : null,
        };
        const rawProtectiveStatus = autopilot.protectiveResumeStatus();
        const protectiveStatus = {
          ...rawProtectiveStatus,
          lastProtectiveResumeEvaluation: rawProtectiveStatus.lastProtectiveResumeEvaluation
            ? {
                ...rawProtectiveStatus.lastProtectiveResumeEvaluation,
                blockReasons: rawProtectiveStatus.lastProtectiveResumeEvaluation.blockReasons.map(redactFn),
              }
            : null,
        };
        const rawBuyHalt = paper.executionBuyHaltSnapshot();
        const safeBuyHalt = rawBuyHalt
          ? {
              ...rawBuyHalt,
              reason: rawBuyHalt.reason ? redactFn(rawBuyHalt.reason) : rawBuyHalt.reason,
            }
          : rawBuyHalt;
        const safeEvents = redactSensitiveValue(store.events(), [], process.env, redactFn);
        const safeForeignOrdersSnap = redactSensitiveValue(
          paper.foreignOrdersSnapshot(),
          [],
          process.env,
          redactFn,
        );
        const perfDeps = {
          store,
          getAccountFingerprint: account,
          getConnection: () => kis.connection(),
          getAutopilotSnapshot: () => rawAutopilotSnap,
          getPaperRiskSnapshot: () => paper.riskSnapshot(),
        };
        let performanceSummary: StateSnapshot['performanceSummary'];
        try {
          performanceSummary = buildKisPerformanceSummary(perfDeps) ?? undefined;
        } catch {
          performanceSummary = undefined;
        }
        const isolatedDev = process.env.STOCK_DEV_DEMO_ONLY?.trim() === '1';
        const snapshot: StateSnapshot = {
          ...sanitizeDemoStateForResponse(store.read()),
          events: safeEvents,
          instanceId,
          startedAt,
          ...(isolatedDev ? { isolated: true } : {}),
          status: { ...emptyStatus('demo'), phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now },
          connection: redactSensitiveValue(kis.connection(), [], process.env, redactFn),
          paperRisk: redactSensitiveValue(paper.riskSnapshot(), [], process.env, redactFn),
          executionBuyHalt: safeBuyHalt,
          ...safeForeignOrdersSnap,
          alerting: redactSensitiveValue(notifier.snapshot(), [], process.env, redactFn),
          ...protectiveStatus,
          realtime: redactSensitiveValue(realtime.status(), [], process.env, redactFn),
          autopilot: autopilotSnap,
          ...(performanceSummary ? { performanceSummary } : {}),
        };
        json(res, 200, snapshot); return;
      }
      if (path === '/api/performance' && req.method === 'GET') {
        const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
        const params = parsedUrl.searchParams;
        const allowedKeys = new Set(['mode', 'range']);
        const keysValid = [...params.keys()].every((key) => allowedKeys.has(key));
        const modes = params.getAll('mode');
        const ranges = params.getAll('range');
        if (!keysValid || modes.length > 1 || ranges.length > 1) {
          json(res, 400, { error: '조회 쿼리(mode, range)를 확인하세요.' });
          return;
        }
        const modeParsed = performanceModeSchema.safeParse(modes[0] ?? 'kis');
        const rangeParsed = performanceRangeSchema.safeParse(ranges[0] ?? 'all');
        if (!modeParsed.success || !rangeParsed.success) {
          json(res, 400, { error: '지원하지 않는 성과 조회 모드 또는 기간입니다(mode=kis|demo, range=all|5d|20d|mtd).' });
          return;
        }
        try {
          const payload = buildPerformanceSnapshot(
            {
              store,
              getAccountFingerprint: account,
              getConnection: () => kis.connection(),
              getAutopilotSnapshot: () => autopilot.snapshot({ skipPendingFlush: true }),
              getPaperRiskSnapshot: () => paper.riskSnapshot(),
            },
            { mode: modeParsed.data, range: rangeParsed.data },
          );
          json(res, 200, payload);
        } catch {
          json(res, 500, { error: '계좌 성과 스냅샷을 계산하지 못했습니다.' });
        }
        return;
      }
      if (path === '/api/autopilot' && req.method === 'GET') {
        json(res, 200, autopilot.snapshot()); return;
      }
      if (path === '/api/morning' && req.method === 'GET') {
        const now = morningNow();
        const day = z.iso.date().parse(new URL(req.url!, 'http://127.0.0.1').searchParams.get('day') ?? seoulDay(now));
        const report = store.morning(account(), day);
        const close = report && store.morningClose(report.id);
        const verifiedClose = resolveMorningCloseTime(day, realtime.morningCloseTime(day), market.noticeFor(day));
        json(res, 200, {
          run: realtime.morningRun(),
          pendingCarry: store.pendingCarry(account()),
          carry: store.carry(account(), seoulDay(now)).map((p) => ({ code: p.code, remaining: p.remaining })),
          days: store.morningDays(account()),
          close,
          closeWarning: morningCloseWarning(report, close, now, verifiedClose, !!(approval || contract), kis.configured()),
          scan: scan.state,
          approval: report ? evaluateMorningApproval(report, day, now) : { allowed: false, reasons: [] },
          report: report && { ...report, watch: [] },
          additions: report ? store.additions(report.id) : [],
          signals: report ? store.morningSignals(report.id) : [],
        });
        return;
      }
      if (path === '/api/trading-settings' && req.method === 'GET') { json(res,200,tradingSettings(store,approval,contract)); return; }
      if (path === '/api/kis/history' && req.method === 'GET') {
        try { json(res, 200, orderHistory(store)); }
        catch { json(res, 500, { error: '지난 실행 목록을 읽지 못했습니다.' }); }
        return;
      }
      if (path === '/api/kis/ledger' && req.method === 'GET') {
        try {
          const cancellation = paper.cancellation(store.paperOrders());
          const orders = attachInstrumentNames(store, store.displayPaperOrders());
          json(res, 200, { orders, cancellation, minimumRun: paper.approvalStatus(), strategyBudget: paper.strategyBudget() });
        } catch {
          json(res, 500, { error: '주문 원장을 읽지 못했습니다.' });
        }
        return;
      }
      if (path === '/api/kis/capabilities' && req.method === 'GET') { json(res, 200, paperCapabilities); return; }
      if (path === '/api/kis/audit' && req.method === 'GET') {
        const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
        const rawSearch = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '';
        const segments = rawSearch.length > 0 ? rawSearch.split('&') : [];
        const params = parsedUrl.searchParams;
        const keysValid =
          segments.length > 0 &&
          segments.every(seg => seg.length > 0) &&
          [...params.keys()].every(key => key === 'requestId' || key === 'view');
        const requestIds = params.getAll('requestId');
        const views = params.getAll('view');
        if (
          !keysValid ||
          requestIds.length !== 1 ||
          requestIds[0].trim().length === 0 ||
          views.length > 1 ||
          (views.length === 1 && views[0] !== 'timeline')
        ) {
          json(res, 400, { error: '입력값을 확인하세요. 범위·필수 항목 또는 단기/장기 기간이 올바르지 않습니다.' });
          return;
        }
        const id = z.string().min(1).max(160).parse(requestIds[0].trim());
        try {
          const rawAudit = store.paperAudit(id);
          if (views.length === 0) {
            json(res, 200, { audit: rawAudit });
            return;
          }
          json(res, 200, projectAuditTimeline(rawAudit, id));
        } catch {
          json(res, 500, { error: '감사 이력을 읽지 못했습니다.' });
        }
        return;
      }
      if (path === '/api/data/master' && req.method === 'GET') { json(res, 200, store.masterData()); return; }
      if (path === '/api/data/sync' && req.method === 'GET') {
        const limit = z.coerce.number().int().min(1).max(100).parse(new URL(req.url!, 'http://localhost').searchParams.get('limit') ?? 10);
        json(res,200,sync.inventory(limit)); return;
      }
      if (path === '/api/data/daily' && req.method === 'GET') {
        const rawLimit = new URL(req.url!, 'http://127.0.0.1').searchParams.get('limit');
        const limit = rawLimit === null ? undefined : z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(500)).parse(rawLimit);
        json(res, 200, { runs: store.dailyRuns(limit) });
        return;
      }
      if (path.startsWith('/api/data/daily/') && req.method === 'GET') {
        const id = idInput.parse({ id: path.slice('/api/data/daily/'.length) }).id;
        const run = store.dailyRun(id); json(res, run ? 200 : 404, run ? { run, bars: store.dailyBars(id) } : { error: '수집 ID를 찾지 못했습니다.' }); return;
      }
      if (path === '/api/data/macro-series') {
        if (req.method !== 'GET') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        if (demoOfflineOnly) {
          json(res, 503, {
            code: 'DEMO_OFFLINE_ONLY',
            reasonCode: 'DEMO_OFFLINE_ONLY',
            error: '1단계 DEMO 오프라인 컨테이너에서는 외부 네트워크 수집·전송 기능을 사용할 수 없습니다.',
          });
          return;
        }
        try {
          const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
          const rawSearch = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '';
          if (rawSearch.length === 0 || rawSearch.split('&').some(seg => seg.length === 0)) {
            throw new MacroQueryValidationError(
              '조회 시작일(from)과 종료일(to)을 YYYYMMDD 형식으로 정확히 지정하세요.',
            );
          }
          const macroPayload = await macroHistory.queryFromSearchParams(parsedUrl.searchParams);
          json(res, 200, macroPayload);
        } catch (macroErr) {
          if (macroErr instanceof MacroQueryValidationError) {
            json(res, 400, { error: macroErr.message, code: macroErr.code });
            return;
          }
          json(res, 500, { error: '외부 매크로 시리즈 조회 처리 중 내부 오류가 발생했습니다.' });
        }
        return;
      }
      if (path === '/api/data/etf-pdf') {
        if (req.method !== 'GET') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        try {
          const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
          const rawSearch = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '';
          if (rawSearch.length > 0 && rawSearch.split('&').some((seg) => seg.length === 0)) {
            throw new EtfPdfSyncHttpError(400, 'INVALID_QUERY', '조회 쿼리 형식을 확인하세요.');
          }
          const allowedKeys = new Set(['codes', 'code', 'refDay', 'includeConstituents']);
          for (const key of parsedUrl.searchParams.keys()) {
            if (!allowedKeys.has(key)) {
              throw new EtfPdfSyncHttpError(
                400,
                'UNKNOWN_QUERY_PARAM',
                '허용되지 않는 조회 쿼리 항목입니다.',
              );
            }
          }
          const rawCodeInputs: string[] = [];
          for (const c of parsedUrl.searchParams.getAll('code')) rawCodeInputs.push(c);
          for (const csv of parsedUrl.searchParams.getAll('codes')) {
            for (const part of csv.split(',')) {
              if (part.trim() === '') {
                throw new EtfPdfSyncHttpError(
                  400,
                  'INVALID_ETF_CODE',
                  '종목코드 목록에 빈 항목이 포함되어 있습니다.',
                );
              }
              rawCodeInputs.push(part);
            }
          }
          const explicitCodes =
            rawCodeInputs.length > 0
              ? validateAndDeduplicateExplicitEtfCodes(rawCodeInputs)
              : undefined;

          const nowMs = morningNow();
          const rawRefDay = parsedUrl.searchParams.get('refDay');
          const refDay =
            rawRefDay !== null
              ? normalizeEtfAsOfDate(rawRefDay)
              : seoulDay(nowMs).replaceAll('-', '');
          if (!refDay) {
            throw new EtfPdfSyncHttpError(
              400,
              'INVALID_REF_DAY',
              'refDay는 실존하는 YYYYMMDD 날짜여야 합니다.',
            );
          }

          const rawInclude = parsedUrl.searchParams.get('includeConstituents');
          let includeConstituents = false;
          if (rawInclude !== null) {
            if (rawInclude === '1' || rawInclude === 'true') includeConstituents = true;
            else if (rawInclude === '0' || rawInclude === 'false') includeConstituents = false;
            else {
              throw new EtfPdfSyncHttpError(
                400,
                'INVALID_INCLUDE_CONSTITUENTS',
                'includeConstituents는 true/false 또는 1/0이어야 합니다.',
              );
            }
          }

          if (includeConstituents && explicitCodes === undefined) {
            throw new EtfPdfSyncHttpError(
              400,
              'CODES_REQUIRED_FOR_CONSTITUENTS',
              'includeConstituents=true 조회 시 codes(또는 code) 파라미터로 대상 종목(최대 50개)을 명시하세요.',
            );
          }

          const summaries = store.listEtfSnapshotSummaries(explicitCodes);
          const snapshots = summaries.map((item) => {
            const freshness = item.latestVerified
              ? evaluateEtfSnapshotFreshness(
                  {
                    asOfDate: item.latestVerified.asOfDate,
                    fetchedAt: item.latestVerified.fetchedAt,
                  },
                  { refDay, nowMs },
                )
              : null;
            const constituents =
              includeConstituents && item.latestVerified
                ? store.getEtfConstituents(item.latestVerified.id)
                : undefined;
            return {
              etfCode: item.etfCode,
              latestVerified: item.latestVerified,
              freshness,
              ...(constituents !== undefined ? { constituents } : {}),
              latestRejected: item.latestRejected,
            };
          });

          const redactFn = (text: string) => kis.redactSensitive(text);
          const safePayload = redactSensitiveValue(
            {
              ok: true,
              refDay,
              sync: etfPdfSync.status(),
              snapshots,
              serverNow: new Date(nowMs).toISOString(),
            },
            [],
            process.env,
            redactFn,
          );
          json(res, 200, safePayload);
        } catch (etfErr) {
          if (etfErr instanceof EtfPdfSyncHttpError) {
            json(res, etfErr.status, {
              code: etfErr.reasonCode,
              reasonCode: etfErr.reasonCode,
              error: kis.redactSensitive(etfErr.message),
            });
            return;
          }
          json(res, 500, {
            code: 'ETF_PDF_QUERY_FAILED',
            error: 'ETF 구성종목 스냅샷을 조회하지 못했습니다.',
          });
        }
        return;
      }
      if (path === '/api/chart/symbol') {
        if (req.method !== 'GET') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        try {
          const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
          const { code, limit } = parseChartSymbolQuery(parsedUrl);
          const apSnap = autopilot.snapshot({ skipPendingFlush: true });
          const activeAccount: ActiveChartAccountScope = {
            configured: kis.configured(),
            mode: kis.connection().mode,
            accountFingerprint: kis.configured() ? kis.accountFingerprint() : null,
          };
          const chartPayload = getChartSymbolPayload({
            store,
            code,
            limit,
            activeAccount,
            signalBook: apSnap.signalBook,
            positions: apSnap.positions,
            nowMs: morningNow(),
            exchangeNotice: paper.timingPolicy?.exchangeNotice,
          });
          json(res, 200, chartPayload);
        } catch (chartErr) {
          if (chartErr instanceof ChartQueryValidationError) {
            json(res, 400, { error: chartErr.message, code: chartErr.code });
            return;
          }
          if (chartErr instanceof Error && 'code' in chartErr && chartErr.code === 'ERR_SQLITE_ERROR') {
            json(res, 500, { error: storageErrorMessage });
            return;
          }
          json(res, 500, { error: '차트 일봉 데이터를 조회하지 못했습니다.' });
        }
        return;
      }
      if (path === '/api/chart/symbols') {
        if (req.method !== 'GET') {
          json(res, 405, { error: '허용하지 않는 요청 방식입니다.' });
          return;
        }
        try {
          const parsedUrl = new URL(req.url!, 'http://127.0.0.1');
          parseChartSymbolsQuery(parsedUrl);
          const apSnap = autopilot.snapshot({ skipPendingFlush: true });
          const symbolsPayload = getChartSymbolsPayload({
            store,
            signalBook: apSnap.signalBook,
            positions: apSnap.positions,
            nowMs: morningNow(),
            exchangeNotice: paper.timingPolicy?.exchangeNotice,
          });
          json(res, 200, symbolsPayload);
        } catch (chartErr) {
          if (chartErr instanceof ChartQueryValidationError) {
            json(res, 400, { error: chartErr.message, code: chartErr.code });
            return;
          }
          if (chartErr instanceof Error && 'code' in chartErr && chartErr.code === 'ERR_SQLITE_ERROR') {
            json(res, 500, { error: storageErrorMessage });
            return;
          }
          json(res, 500, { error: '차트 종목 목록을 조회하지 못했습니다.' });
        }
        return;
      }
      if (path === '/api/backtest/experiments' && req.method === 'GET') { json(res, 200, { experiments: store.experiments() }); return; }
      if (path.startsWith('/api/backtest/experiments/') && req.method === 'GET') {
        const experiment = store.experiment(idInput.parse({ id: path.slice('/api/backtest/experiments/'.length) }).id);
        json(res, experiment ? 200 : 404, experiment ? { experiment } : { error: '저장 실험을 찾지 못했습니다.' }); return;
      }
      if (path.startsWith('/api/')) {
        if (req.method !== 'POST') { json(res, 405, { error: '허용하지 않는 요청 방식입니다.' }); return; }
        if (req.headers['x-workbench'] !== 'local' || !req.headers['content-type']?.startsWith('application/json')) { json(res, 403, { error: '워크스페이스 요청 검증에 실패했습니다.' }); return; }
        if (demoOfflineOnly && DEMO_OFFLINE_BLOCKED_POST_PATHS.has(path)) {
          json(res, 503, {
            code: 'DEMO_OFFLINE_ONLY',
            reasonCode: 'DEMO_OFFLINE_ONLY',
            error: '1단계 DEMO 오프라인 컨테이너에서는 외부 네트워크 수집·전송 기능을 사용할 수 없습니다.',
          });
          return;
        }
        const input = await body(req, path === '/api/events/read' ? 128000 : path === '/api/data/daily' ? 65536 : 16384);
        if (path === '/api/data/sync') {
          if (approval || contract) { json(res,409,{reasonCode:'DEDICATED_RUN_ACTIVE',error:'전용 실행 중에는 동기화할 수 없습니다.',scopeNotice}); return; }
          const result = sync.start(input);
          json(res,result.code,result.body); return;
        }
        if (path === '/api/data/etf-pdf/sync') {
          if (shuttingDown) {
            json(res, 503, {
              code: 'SERVER_SHUTTING_DOWN',
              reasonCode: 'SERVER_SHUTTING_DOWN',
              error: '서버가 종료 중이라 ETF 구성종목 동기화를 시작할 수 없습니다.',
            });
            return;
          }
          const summary = await etfPdfSync.sync(input, { onConcurrent: 'reject_409' });
          const safeSummary = redactSensitiveValue(
            summary,
            [],
            process.env,
            (text) => kis.redactSensitive(text),
          );
          json(res, 200, safeSummary);
          return;
        }
        if (sync.running && ['/api/morning/scan','/api/data/master/refresh','/api/data/daily/step'].includes(path)) {
          json(res,409,{reasonCode:'COLLECTION_ACTIVE',error:'장후 시세 동기화가 진행 중입니다.',scopeNotice}); return;
        }
        if (['/api/data/master/refresh', '/api/morning/scan'].includes(path) && market.masterSyncRunning) {
          json(res,409,{reasonCode:'COLLECTION_ACTIVE',error:'마스터 동기화가 진행 중입니다.',scopeNotice}); return;
        }
        const eventId = z.uuid().safeParse((input as { requestId?: unknown; id?: unknown } | null)?.requestId ?? (input as { id?: unknown } | null)?.id);
        if (eventId.success) eventRequestId = eventId.data;
        if ((approval || contract) && (path === '/api/risk' || path === '/api/kis/quantity-setting')) {
          json(res,409,{error:'전용 실행의 고정 한도입니다. 일반 앱에서 다음 실행을 준비하세요.'}); return;
        }
        if (path === '/api/autopilot/policy') {
          const snapshot = autopilot.updatePolicy(input);
          json(res, 200, { autopilot: snapshot, message: '자율 모의매매 정책을 저장했습니다.' });
          return;
        }
        if (path === '/api/autopilot/arm') {
          const snapshot = await autopilot.arm(input);
          json(res, 200, {
            autopilot: snapshot,
            message: snapshot.armed
              ? '자율 모의매매 감시를 가동했습니다.'
              : '가동 준비 중 해제되어 비활성 상태를 유지합니다.',
          });
          return;
        }
        if (path === '/api/autopilot/disarm') {
          const snapshot = autopilot.disarm(input);
          json(res, 200, { autopilot: snapshot, message: '자율 모의매매를 즉시 해제했습니다.' });
          return;
        }
        if (path === '/api/morning/carry/start' && autopilot.isArmed()) {
          json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 가동 중입니다. 먼저 자율 운용을 해제하세요.' });
          return;
        }
        if (path === '/api/morning/approve' && autopilot.isArmed()) {
          json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 가동 중입니다. 먼저 자율 운용을 해제하세요.' });
          return;
        }
        if (path === '/api/kis/realtime/start' && autopilot.isArmed()) {
          json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 실시간 세션을 사용 중입니다. 먼저 자율 운용을 해제하세요.' });
          return;
        }
        if (path === '/api/kis/realtime/stop' && autopilot.isArmed()) {
          json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 사용 중인 실시간 수신은 자율 운용 해제로 정지하세요.' });
          return;
        }
        if (path === '/api/kis/strategies/run' && autopilot.isArmed() && (input as { active?: unknown })?.active === true) {
          json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 가동 중일 때는 개별 KIS 전략을 시작할 수 없습니다.' });
          return;
        }
        if (path === '/api/morning/carry') {
          const { id } = idInput.parse(input);
          const day = seoulDay(Date.now()),
            report = store.morning(account(), day),
            close = store.morningClose(id);
          if (approval || contract || !report?.approvedAt || report.id !== id || !close)
            throw new Error('오늘의 승인·장후 결과와 이월 매도 날짜를 확인하세요.');
          const positions = close.positions.filter(
            (p) => p.qty > 0 && report.candidates.some((c) => c.code === p.code && c.exit > 0),
          );
          if (!positions.length) throw new Error('매도 조건이 정해진 이월 보유분이 없습니다.');
          store.saveCarry(account(), 'next:' + day, id, positions);
          json(res, 200, { message: '다음 거래일에 기존 매도 조건과 보유 수량을 적용합니다.' });
          return;
        }
        if (path === '/api/morning/carry/start') {
          const day = seoulDay(Date.now());
          if (approval || contract || !realtime.canApproveMorning(day) || store.read().risk.halted)
            throw new Error('일반 모의 운용 세션이 필요합니다.');
          if (!realtime.canMonitorCarry(day))
            throw new Error('이월 승인과 실시간 거래일 설정을 확인하세요.');
          const previousDay = await resolveCarryPrevious(day);
          if (autopilot.isArmed()) {
            json(res, 409, { code: 'MODE_CONFLICT', error: '자율 모의매매가 가동 중입니다. 먼저 자율 운용을 해제하세요.' });
            return;
          }
          store.morning(account(), day);
          const codes = previousDay
            ? store.carryPreviewCodes(account(), day, 'next:' + previousDay)
            : store.carry(account(), day).map((p) => p.code);
          if (!codes.length || !realtime.canMonitorCarry(day, codes))
            throw new Error('이월 승인과 실시간 거래일 설정을 확인하세요.');
          if (previousDay) store.bindNextSession(account(), previousDay, day);
          realtime.armMorning(codes);
          json(res, 200, { message: '이월 매도 감시를 시작합니다.' });
          return;
        }
        if (path === '/api/morning/close') {
          const { id } = idInput.parse(input),
            day = seoulDay(morningNow());
          const report = store.morning(account(), day),
            close = resolveMorningCloseTime(day, realtime.morningCloseTime(day), market.noticeFor(day));
          if (!report || report.id !== id || !close || approval || contract)
            throw new Error('당일 계획과 공식 거래시간을 확인하세요.');
          if (store.morningClose(id)?.hold == null) store.saveMorningClose(id, await closeMorning(report, kis, close, store.morningOrders(account(), day), morningNow));
          json(res, 200, { message: '장후 계좌와 보유 유지 결과를 기록했습니다.' });
          return;
        }
        if (path === '/api/morning/scan') {
          if (approval || contract) throw new Error('일반 앱에서 장전 목록을 수집하세요.');
          json(res, 200, {
            scan: scan.start(realtime.morningOpenTime(seoulDay(Date.now()))),
            message: '장전 시세 수집을 시작했습니다.',
          });
          return;
        }
        if (path === '/api/morning/generate') {
          const { ifAbsentOnly = false } = z.object({ ifAbsentOnly: z.boolean().optional() }).strict().parse(input ?? {});
          if (ifAbsentOnly) {
            const day = seoulDay(morningNow());
            const opening = Date.parse(day + 'T' + realtime.morningOpenTime(day) + ':00+09:00');
            const pre = checkIfAbsentMorningConflict(day, account(), opening);
            if (pre) { json(res, 409, pre); return; }
            if (generating) { json(res, 409, { reasonCode: 'GENERATION_IN_PROGRESS', error: '보고서를 작성 중입니다.' }); return; }
          }
          try {
            const report = await generateMorning({ ifAbsentOnly });
            json(res, 200, { report: { ...report, watch: [] }, message: '분석 시점과 근거를 저장했습니다.' });
          } catch (genErr) {
            if (genErr && typeof genErr === 'object' && IF_ABSENT_ABORT in genErr) {
              json(res, 409, (genErr as Record<symbol, { reasonCode: string; error: string }>)[IF_ABSENT_ABORT]);
              return;
            }
            throw genErr;
          }
          return;
        }
        if (path === '/api/morning/add') {
          const { id, code, expires } = z
            .object({ id: z.uuid(), code: masterCodeSchema, expires: z.int() })
            .strict()
            .parse(input);
          const report = store.morning(account(), seoulDay(Date.now()));
          const candidate = report && store.additions(report.id).find((a) => a.candidate.code === code)?.candidate;
          if (
            contract ||
            approval ||
            !report ||
            report.id !== id ||
            !candidate ||
            !report.exposureComplete ||
            (realtime.morningPrice(code) ?? 0) <= candidate.reference ||
            store.morningStopped(account(), report.day)
          )
            throw new Error('편입 조건이 만료됐습니다.');
          store.approveAddition(report, code, expires, Date.now());
          json(res, 200, { message: '새 종목을 승인했습니다. 다음 유효 신호에서 평가합니다.' });
          return;
        }
        if (path === '/api/morning/approve') {
          const { id } = idInput.parse(input),
            now = Date.now(),
            day = seoulDay(now),
            key = account();
          const report = store.morning(key, day);
          const approvalState = evaluateMorningApproval(report, day, now);
          if (!report || report.id !== id || !approvalState.allowed) {
            throw new Error('당일 장전 보고서, 모의 잔고, 거래일 설정과 위험 상태를 확인하세요.');
          }
          const codes = realtime.prepareMorning(report);
          store.approveMorning(key, day, id, new Date(now).toISOString());
          realtime.armMorning(codes, id);
          json(res, 200, { report: store.morning(key, day), message: '당일 계획의 종목과 금액을 승인했습니다.' });
          return;
        }
        if (path === '/api/trading-settings/draft' || path === '/api/trading-settings/fix') {
          if (approval || contract) { json(res,409,{error:'실행 중 계약은 읽기 전용입니다. 일반 앱에서 다음 설정을 준비하세요.'}); return; }
          const fixing = path.endsWith('/fix');
          const plan = fixing ? fixTradingDraft(store,kis,input) : saveTradingDraft(store,input);
          json(res,200,{plan,message:fixing?'전용 원장과 고정 파일을 준비했습니다.':'다음 실행 초안을 저장했습니다.'}); return;
        }
        if (path === '/api/data/master/refresh') { json(res, 200, await market.refreshMaster()); return; }
        if (path === '/api/data/daily') { json(res, 200, { run: market.start(input) }); return; }
        if (path === '/api/data/daily/step') { json(res, 200, { run: await market.step(idInput.parse(input).id) }); return; }
        if (path === '/api/market/quote') {
          const { code } = marketQuoteInput.parse(input);
          if (!store.masterData().instruments.some(row => row.code === code)) throw new Error('현재 마스터에 없는 종목입니다. 상장폐지·거래 가능 여부를 확인하세요.');
          json(res, 200, { quote: await kis.quote(code) }); return;
        }
        if (path === '/api/kis/strategies/run') { const config = z.object({ id: z.string().min(1).max(80), active: z.boolean() }).strict().parse(input); realtime.setStrategyActive(config.id, config.active); json(res, 200, { message: config.active ? 'KIS 전략 평가를 시작했습니다. 전송은 공통 승인·위험 조건을 따릅니다.' : 'KIS 전략을 정지했습니다. 접수 주문은 별도 대조하세요.' }); return; }
        if (path === '/api/kis/realtime/start') { realtime.start(codeSchema.parse((input as { code?: unknown })?.code)); json(res, 200, { message: '실시간 구독을 요청했습니다. 구독 확인 후 REST 대조가 필요합니다.' }); return; }
        if (path === '/api/kis/realtime/stop') { realtime.stop(); json(res, 200, { message: '실시간 수신을 정지했습니다. 자동 거래 재개 없음.' }); return; }
        if (path === '/api/kis/realtime/reconcile') { await realtime.reconcile(); json(res, 200, { message: '실시간 REST 대조를 확인했습니다.' }); return; }
        if (path === '/api/kis/check') { const connection = await kis.balance(); paper.observeMorningLoss(connection);store.update(state => recordConnection(state, connection)); json(res, 200, { connection, message: 'KIS 모의 잔고 조회를 확인했습니다.' }); return; }
        if (path === '/api/kis/market') {
          const code = codeSchema.parse((input as { code?: unknown })?.code);
          const quote = await kis.quote(code); const bars = await kis.bars(code);
          json(res, 200, { quote, bars, message: 'KIS 현재가와 최근 일봉을 조회했습니다. 수신 시각과 거래일을 구분하세요.' }); return;
        }
        if (path === '/api/kis/orderbook') {
          const { code } = kisOrderbookInput.parse(input);
          const orderbook = await kis.orderbook(code);
          json(res, 200, {
            ...orderbook,
            message: orderbook.asks.length || orderbook.bids.length
              ? 'KIS 10단계 호가·잔량을 조회했습니다.'
              : '유효한 실시간 호가 잔량이 없습니다. 장외·호가 공백 시간인지 확인하세요.',
          });
          return;
        }
        if (path === '/api/kis/intraday') {
          const { code } = kisIntradayInput.parse(input);
          const intraday = await kis.intraday(code, paper.timingPolicy?.exchangeNotice);
          json(res, 200, {
            ...intraday,
            message: intraday.bars.length
              ? 'KIS 당일 체결 분봉을 조회했습니다.'
              : '당일 정규장 체결 분봉이 아직 없습니다.',
          });
          return;
        }
        if (path === '/api/kis/orders') { const result = await paper.refresh(); store.update(state => recordKisEvent(state, 'KIS 주문 대조 확인', 'REST 계좌·주문 대조를 확인했습니다.', 'paper', undefined, 'info')); json(res, 200, { ...result, cancellation: paper.cancellation(result.orders), message: 'KIS 모의 계좌와 당일 주문을 조회했습니다.' }); return; }
        if (path === '/api/kis/cancel-probe') {
          const { id, reconcileFirst } = idInput.extend({ reconcileFirst: z.boolean().optional() }).parse(input);
          if (!paper.cancelProbeEnabled()) { store.update(state => recordKisEvent(state, 'KIS 한정 취소 요청 차단', '전량취소 검증 승인이 없습니다.', 'paper', eventRequestId)); json(res, 409, { error: '전량취소 검증 승인이 없습니다.' }); return; }
          const order = await paper.cancelProbe(id, reconcileFirst); json(res, 200, { order, warning: true }); return;
        }
        if (path === '/api/kis/cancel' || path === '/api/kis/revise') { idInput.parse(input); store.update(state => recordKisEvent(state, 'KIS 정정·취소 요청 차단', paperCapabilities.changeOrders.reason, 'paper', eventRequestId)); json(res, 409, { error: paperCapabilities.changeOrders.reason, code: 'vts-change-blocked' }); return; }
        if (path === '/api/kis/recovery/inspect') { json(res, 200, await paper.inspectRecovery(idInput.parse(input).id)); return; }
        if (path === '/api/kis/recovery/confirm') {
          const order = await paper.confirmRecovery(paperRecoveryInput.parse(input)); json(res, 200, { order, message: order.message }); return;
        }
        if (path === '/api/kis/execution-buy-halt/clear') {
          const cleared = await paper.clearExecutionBuyHalt(input);
          json(res, 200, {
            ...cleared,
            message: cleared.cleared
              ? '체결 원장 모순 신규 매수 차단을 해제하고 감사 이력에 기록했습니다.'
              : '현재 활성화된 체결 원장 모순 신규 매수 차단이 없습니다.',
          });
          return;
        }
        if (path === '/api/kis/foreign-orders/acknowledge') {
          const ackResult = await paper.acknowledgeForeignOrders(input);
          json(res, 200, {
            ...ackResult,
            message: ackResult.acknowledged
              ? `외부 주문 ${ackResult.acknowledgedIds.length}건을 개별 확인 해제하고 감사 이력에 영구 기록했습니다.`
              : '요청한 외부 주문은 이미 확인 해제된 상태입니다.',
          });
          return;
        }
        if (path === '/api/kis/order') {
          const order = await paper.submit((approval?.policy ? configuredPaperOrderInput : paperOrderInput).parse(input)); json(res, 200, { order, message: order.message, warning: order.status === 'unknown' || order.status === 'rejected' }); return;
        }
        if (path === '/api/backtest/daily') { json(res, 200, { experiment: createExperiment(store, input), message: '저장 일봉의 입력과 결과를 보존했습니다.' }); return; }
        if (path === '/api/backtest/replay') { const replay = replayExperiment(store, idInput.parse(input).id); json(res, 200, { ...replay, message: replay.matches ? '고정 입력 재현 결과가 일치합니다.' : '재현 불일치: 엔진·저장 결과를 점검하세요.', warning: !replay.matches }); return; }
        if (path === '/api/backtest') {
          if (input && typeof input === 'object' && 'rule' in input) {
            const portfolio = portfolioRuleSchema.safeParse(input.rule);
            if (portfolio.success) assertCloseOnly(portfolio.data);
          }
          const config = (input && typeof input === 'object' && 'rule' in input ? ruleBacktestInput : backtestInput).parse(input); const instrument = store.read().instruments.find(s => s.code === config.code);
          if (!instrument) throw new Error('지원하지 않는 종목입니다.');
          json(res, 200, { result: 'rule' in config ? backtestRules(instrument.history.map(close => ({close})), instrument.history, config, 'demo') : backtest(instrument.history, config), message: '합성 데이터 백테스트를 계산했습니다.' }); return;
        }
        if (path === '/api/risk/halt' && haltInput.parse(input).halted) {
          realtime.stop(true);
          autopilot.onRiskHalt();
          notifier.notifyP0({
            eventType: 'halted',
            entityKey: `${account()}:risk_halted`,
            title: '전역 긴급정지(risk.halted) 발동',
            detail: '운영자 요청으로 전역 신규 주문과 자율 운용이 즉시 정지되었습니다.',
            severity: 'critical',
          });
        }
        if (path === '/api/risk') {
          const parsedRisk = riskInput.parse(input);
          const committedRevision = store.update((state) => {
            Object.assign(state.risk, parsedRisk);
            record(state, '위험 한도 변경', '새 주문부터 변경한 한도를 적용합니다.');
            return state.revision + 1;
          });
          invokeRiskUpdatedHookSafely(committedRevision);
          json(res, 200, {});
          return;
        }
        if (path === '/api/orders/revise') {
          const parsedRevise = orderReviseInput.parse(input);
          const idempotentReplaySentinel = Symbol('demo-revise-idempotent-replay');
          let replayedOrder: Order | null = null;
          let reviseResponse: { order: Order; message: string };
          try {
            reviseResponse = store.update(state => {
              const outcome = reviseOrderWithMeta(state, parsedRevise);
              const sanitizedOrder = sanitizeDemoOrderForResponse(outcome.order);
              // 멱등 재응답은 SQLite 쓰기와 revision 증가 없이 즉시 트랜잭션을 롤백해 무변이를 보장한다.
              if (outcome.idempotent) {
                replayedOrder = sanitizedOrder;
                throw idempotentReplaySentinel;
              }
              return { order: sanitizedOrder, message: '미체결 데모 주문을 정정했습니다.' };
            });
          } catch (reviseErr) {
            if (reviseErr === idempotentReplaySentinel && replayedOrder !== null) {
              reviseResponse = { order: replayedOrder, message: '미체결 데모 주문을 정정했습니다.' };
            } else {
              throw reviseErr;
            }
          }
          json(res, 200, reviseResponse);
          return;
        }
        const result = store.update(state => {
          switch (path) {
            case '/api/orders': {
              const order = sanitizeDemoOrderForResponse(placeOrder(state, orderInput.parse(input)));
              return {
                order,
                message: (order.orderType ?? 'LIMIT') === 'MARKET'
                  ? '데모 시장가 주문을 현재 합성 시세로 즉시 체결했습니다.'
                  : '데모 주문을 접수했습니다. 체결은 다음 봉에서 평가합니다.',
              };
            }
            case '/api/orders/cancel': cancelOrder(state, idInput.parse(input).id); return { message: '미체결 주문을 취소했습니다.' };
            case '/api/tick': advanceTick(state); return { message: `데모 봉 #${state.tick}에서 체결과 전략 신호를 평가했습니다.` };
            case '/api/playback': {
              if (!state.playing) {
                if (state.risk.halted) throw new Error('신규 주문 정지 상태입니다.');
                if (isDemoLossLimitReached(state)) throw new Error('손실 한도를 초과했습니다.');
              }
              state.playing = !state.playing; record(state, state.playing ? '자동 데모 재생 시작' : '자동 데모 재생 정지', '3초마다 합성 봉을 생성합니다. KIS 주문을 실행하지 않습니다.'); return {};
            }
            case '/api/watchlist': {
              const code = masterCodeSchema.parse((input as { code?: unknown })?.code);
              if (!state.watchlist.includes(code) && !state.instruments.some(s => s.code === code) && !store.masterData().instruments.some(s => s.code === code)) throw new Error('지원하지 않는 종목입니다.');
              state.watchlist = state.watchlist.includes(code) ? state.watchlist.filter(s => s !== code) : [...state.watchlist, code]; return {};
            }
            case '/api/strategies': {
              const strategy = strategyInput.parse(input);
              validateStrategyEnvironmentAndCode(state, store, strategy);
              if (state.strategies.length >= 30) throw new Error('전략은 최대 30개까지 저장할 수 있습니다.');
              const id = randomUUID();
              state.strategies.push({ ...strategy, id, active: false, lastSignal: 'hold', lastTick: -1, revision: 1, run: 0, evaluations: [] });
              record(state, '전략 저장', strategy.name, 'info', { environment: strategy.environment, target: 'strategies' });
              return {id, revision:1};
            }
            case '/api/strategies/update': {
              const parsed = strategyUpdateInput.parse(input);
              const idx = state.strategies.findIndex(s => s.id === parsed.id);
              if (idx < 0) {
                throw new StrategyMutationHttpError(404, 'STRATEGY_NOT_FOUND', '전략을 찾지 못했습니다.');
              }
              const existing = state.strategies[idx]!;
              const currentRevision = resolveStrategyRevision(existing);
              if (parsed.expectedRevision !== currentRevision) {
                throw new StrategyMutationHttpError(
                  409,
                  'REVISION_CONFLICT',
                  `전략 리비전이 일치하지 않습니다(REVISION_CONFLICT: expected ${parsed.expectedRevision}, current ${currentRevision}). 최신 상태를 다시 확인하세요.`,
                  { expectedRevision: parsed.expectedRevision, currentRevision },
                );
              }
              if (existing.active) {
                throw new StrategyMutationHttpError(
                  409,
                  'STRATEGY_ACTIVE',
                  '실행 중인 전략은 수정할 수 없습니다. 먼저 전략을 정지하세요.',
                );
              }
              if (isStrategyBoundToFixedOrActiveContract(existing.id, store, contract)) {
                throw new StrategyMutationHttpError(
                  409,
                  'STRATEGY_CONTRACT_BOUND',
                  '고정 또는 활성 전략 계약에 연결된 전략은 수정할 수 없습니다.',
                );
              }
              const targetEnvironment: 'demo' | 'kis-paper' =
                parsed.environment ?? existing.environment ?? 'demo';
              validateStrategyEnvironmentAndCode(state, store, {
                code: parsed.code,
                environment: targetEnvironment,
                rule: parsed.rule,
                overlay: parsed.overlay,
              });
              const nextRevision = currentRevision + 1;
              const hasOverlay =
                !isPortfolioRule(parsed.rule) &&
                Boolean(parsed.overlay?.chandelier || parsed.overlay?.volatilityParity);
              const updated: Strategy = {
                id: existing.id,
                name: parsed.name,
                code: parsed.code,
                fast: parsed.fast,
                slow: parsed.slow,
                qty: parsed.qty,
                environment: targetEnvironment,
                ...(parsed.rule !== undefined ? { rule: parsed.rule } : {}),
                ...(hasOverlay && parsed.overlay ? { overlay: parsed.overlay } : {}),
                ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
                active: false,
                lastSignal: 'hold',
                lastTick: -1,
                revision: nextRevision,
                run: existing.run ?? 0,
                ...(existing.lastEvent &&
                existing.code === parsed.code &&
                (existing.environment ?? 'demo') === targetEnvironment
                  ? { lastEvent: existing.lastEvent }
                  : {}),
                evaluations: existing.evaluations ?? [],
              };
              state.strategies[idx] = updated;
              record(state, '전략 수정', `${updated.name} (rev.${nextRevision})`, 'info', {
                environment: targetEnvironment,
                target: 'strategies',
              });
              return {
                ok: true,
                id: updated.id,
                revision: nextRevision,
                strategy: updated,
                message: '전략 변경 사항을 저장했습니다.',
              };
            }
            case '/api/strategies/delete': {
              const parsed = strategyDeleteInput.parse(input);
              const idx = state.strategies.findIndex(s => s.id === parsed.id);
              if (idx < 0) {
                throw new StrategyMutationHttpError(404, 'STRATEGY_NOT_FOUND', '전략을 찾지 못했습니다.');
              }
              const existing = state.strategies[idx]!;
              const currentRevision = resolveStrategyRevision(existing);
              if (parsed.expectedRevision !== currentRevision) {
                throw new StrategyMutationHttpError(
                  409,
                  'REVISION_CONFLICT',
                  `전략 리비전이 일치하지 않습니다(REVISION_CONFLICT: expected ${parsed.expectedRevision}, current ${currentRevision}). 최신 상태를 다시 확인하세요.`,
                  { expectedRevision: parsed.expectedRevision, currentRevision },
                );
              }
              if (existing.active) {
                throw new StrategyMutationHttpError(
                  409,
                  'STRATEGY_ACTIVE',
                  '실행 중인 전략은 삭제할 수 없습니다. 먼저 전략을 정지하세요.',
                );
              }
              if (isStrategyBoundToFixedOrActiveContract(existing.id, store, contract)) {
                throw new StrategyMutationHttpError(
                  409,
                  'STRATEGY_CONTRACT_BOUND',
                  '고정 또는 활성 전략 계약에 연결된 전략은 삭제할 수 없습니다.',
                );
              }
              state.strategies.splice(idx, 1);
              record(state, '전략 삭제', existing.name, 'info', {
                environment: existing.environment ?? 'demo',
                target: 'strategies',
              });
              return {
                ok: true,
                id: existing.id,
                remainingCount: state.strategies.length,
                message: '전략을 삭제했습니다.',
              };
            }
            case '/api/strategies/toggle': {
              const strategy = state.strategies.find(s => s.id === idInput.parse(input).id);
              if (!strategy) throw new Error('전략을 찾지 못했습니다.');
              if (strategy.environment === 'kis-paper') throw new Error('KIS 전략 시작·정지 경로를 사용하세요.');
              if (!strategy.active && state.risk.halted) throw new Error('신규 주문 정지 상태입니다.');
              strategy.active = !strategy.active; record(state, strategy.active ? '전략 시작' : '전략 정지', strategy.name); return {};
            }
            case '/api/kis/quantity-setting': {
              state.paperManualMaxQty = paperQuantitySetting.parse(input).maxQty;
              record(state, 'KIS 수동 주문 수량 한도 변경', `1회 최대 ${state.paperManualMaxQty}주`);
              return { maxQty: state.paperManualMaxQty, message: 'KIS 수동 주문 수량 한도를 저장했습니다.' };
            }
            case '/api/risk/halt': {
              const { halted } = haltInput.parse(input);
              if (!halted && store.paperOrders().some(o => o.status === 'unknown' || o.status === 'sending')) throw new Error('KIS 불명·전송 중 주문을 대조하기 전에는 재개할 수 없습니다.');
              halt(state, halted); return {};
            }
            case '/api/journal': {
              const entry = journalInput.parse(input);
              if (!state.instruments.some(s => s.code === entry.code)) throw new Error('지원하지 않는 종목입니다.');
              if (state.journal.length >= 2000) throw new Error('일지 보관 한도에 도달했습니다.');
              state.journal.unshift({ ...entry, id: randomUUID(), date: new Date().toISOString() }); return {};
            }
            case '/api/events/read': {
              const { ids } = eventReadInput.parse(input); const seen = new Set(ids);
              state.events.forEach(e => { if (seen.has(e.id)) e.read = true; }); store.markPaperEventsRead(ids); return {};
            }
            default: throw new Error('지원하지 않는 API입니다.');
          }
        });
        json(res, 200, result); return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: '지원하지 않는 요청 방식입니다.' }); return; }
      const root = resolve('dist'); const file = path.startsWith('/assets/') || path === '/project-map.html' ? resolve(root, '.' + path) : resolve(root, 'index.html');
      const ext = extname(file).toLowerCase();
      const baseNameLower = basename(file).toLowerCase();
      let decodedPathEndsWithMap = false;
      try {
        decodedPathEndsWithMap = decodeURIComponent(path).toLowerCase().endsWith('.map');
      } catch {
        // 잘못된 퍼센트 인코딩 경로는 아래 404/ENOENT 분기로 안전하게 처리한다.
      }
      if (
        !file.startsWith(root + sep) ||
        ext === '.map' ||
        baseNameLower === '.map' ||
        baseNameLower.endsWith('.map') ||
        decodedPathEndsWithMap
      ) {
        json(res, 404, { error: '파일이 없습니다.' }, req.method);
        return;
      }
      let bytes: Buffer;
      try { bytes = await readFile(file); }
      catch (error) {
        const missing = error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
        json(res, missing ? 404 : 500, { error: missing ? '파일이 없습니다.' : '파일을 읽지 못했습니다.' }, req.method); return;
      }
      const type = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
      const csp = buildStaticCspHeader(path, bytes);
      res.writeHead(200, {
        'Content-Type': type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': csp,
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (error instanceof MarketDataClosedError) {
        json(res, 503, {
          code: error.code,
          error: '서버가 종료 중이라 시세 수집 요청을 처리할 수 없습니다.',
        });
        return;
      }
      if (error instanceof AccountLeaseConflictError || error instanceof AccountLeaseLostError) {
        if (path === '/api/kis/order') {
          try {
            store.update(state => {
              recordKisEvent(state, 'KIS 주문 요청 차단', formatKisOrderBlockDetail(error, kis), 'paper', eventRequestId);
            });
          } catch {
            json(res, 500, { error: storageErrorMessage });
            return;
          }
        }
        json(res, 409, {
          code: error.reasonCode,
          error: error.message,
        });
        return;
      }
      if (error instanceof AutopilotHttpError) {
        json(res, error.status, {
          code: error.reasonCode,
          error: error.message,
          ...(error.extra ?? {}),
        });
        return;
      }
      if (error instanceof StrategyMutationHttpError) {
        json(res, error.status, {
          code: error.reasonCode,
          reasonCode: error.reasonCode,
          error: error.message,
          ...(error.extra ?? {}),
        });
        return;
      }
      if (error instanceof ForeignOrderAcknowledgeError) {
        json(res, error.status, {
          code: error.reasonCode,
          error: error.message,
          ...(error.extra ?? {}),
        });
        return;
      }
      if (error instanceof EtfPdfSyncHttpError) {
        json(res, error.status, {
          code: error.reasonCode,
          reasonCode: error.reasonCode,
          error: kis.redactSensitive(error.message),
        });
        return;
      }
      if (path.startsWith('/api/data/etf-pdf')) {
        const isBodyParseErr =
          error instanceof Error &&
          (error.message === '입력 크기 제한을 초과했습니다.' ||
            error.message === '올바른 JSON 입력이 필요합니다.');
        if (isBodyParseErr) {
          json(res, 400, {
            code: 'INVALID_JSON_BODY',
            reasonCode: 'INVALID_JSON_BODY',
            error: error.message,
          });
          return;
        }
        json(res, 500, {
          code: 'ETF_PDF_SYNC_INTERNAL_ERROR',
          reasonCode: 'ETF_PDF_SYNC_INTERNAL_ERROR',
          error: 'ETF 구성종목 동기화 처리 중 내부 오류가 발생했습니다.',
        });
        return;
      }
      if (path.startsWith('/api/autopilot') && error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR') {
        json(res, 500, { error: storageErrorMessage });
        return;
      }
      if (path === '/api/data/sync' && error instanceof Error && 'code' in error && !(error instanceof ZodError)) {
        json(res,503,{error:'동기화 저장소를 확인하세요.'}); return;
      }
      if (path.startsWith('/api/trading-settings') && error instanceof Error && 'code' in error && !(error instanceof ZodError)) {
        json(res, 500, { error: '매매 설정 원장이나 고정 파일을 처리하지 못했습니다. 저장 상태를 다시 확인하세요.' }); return;
      }
      if (path.startsWith('/api/morning') && error instanceof Error && 'code' in error && !(error instanceof ZodError)) {
        json(res, 500, { error: '장전 포트폴리오 자료나 저장소를 처리하지 못했습니다. 저장 상태를 다시 확인하세요.' }); return;
      }
      if ((path === '/api/watchlist' || path === '/api/journal' || path.startsWith('/api/strategies') || path.startsWith('/api/risk') || path.startsWith('/api/backtest/') || path.startsWith('/api/kis/') || path === '/api/events/read') && error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR') { json(res, 500, { error: storageErrorMessage }); return; }
      if (path === '/api/kis/check' || ['/api/kis/order', '/api/kis/orders', '/api/kis/recovery/inspect', '/api/kis/recovery/confirm', '/api/kis/cancel', '/api/kis/revise', '/api/kis/cancel-probe'].includes(path)) {
        try { store.update(state => {
          if (path === '/api/kis/check') recordConnection(state, kis.connection(), error instanceof KisFailure ? error.kind : null);
          else {
            const title = path.endsWith('/cancel-probe')
              ? 'KIS 한정 취소 요청 차단'
              : path.endsWith('/cancel') || path.endsWith('/revise')
                ? 'KIS 정정·취소 요청 차단'
                : path.endsWith('/inspect')
                  ? 'KIS 불명 복구 조회 차단'
                  : path.endsWith('/confirm')
                    ? 'KIS 불명 복구 확인 차단'
                    : path.endsWith('/orders')
                      ? 'KIS 주문 대조 실패'
                      : 'KIS 주문 요청 차단';
            const detail = path === '/api/kis/order'
              ? formatKisOrderBlockDetail(error, kis)
              : '입력·승인·위험 한도 또는 조회 검증을 통과하지 못했습니다. 모의 매매 화면에서 원장과 제한을 확인하세요.';
            recordKisEvent(state, title, detail, 'paper', eventRequestId);
          }
        }); } catch { json(res, 500, { error: storageErrorMessage }); return; }
      }
      const message = error instanceof ZodError ? '입력값을 확인하세요. 범위·필수 항목 또는 단기/장기 기간이 올바르지 않습니다.' : error instanceof Error ? error.message : '요청 처리에 실패했습니다.';
      if (path === '/api/kis/orderbook' || path === '/api/kis/intraday') {
        if (error instanceof ZodError) {
          json(res, 400, { error: '입력값을 확인하세요. 6자리 종목 코드가 필요합니다.', code: 'invalid-input' });
          return;
        }
        if (error instanceof KisFailure) {
          const status = error.kind === 'rate-limit'
            ? (error instanceof KisNotSent ? 503 : 429)
            : error.kind === 'contract'
              ? 502
              : error.kind === 'network' || error.kind === 'upstream'
                ? 503
                : 400;
          json(res, status, { error: error.message, code: `kis-${error.kind}` });
          return;
        }
        const bodyError = error instanceof Error && (error.message === '입력 크기 제한을 초과했습니다.' || error.message === '올바른 JSON 입력이 필요합니다.');
        json(res, bodyError ? 400 : 503, {
          error: bodyError ? error.message : 'KIS 시세 보조 조회를 완료하지 못했습니다. 잠시 후 다시 확인하세요.',
          code: bodyError ? 'invalid-input' : 'kis-upstream',
        });
        return;
      }
      if (path === '/api/orders/revise') {
        if (error instanceof DemoOrderError && (error.status === 404 || error.status === 409)) {
          json(res, error.status, { error: error.message, code: error.code });
          return;
        }
        try {
          store.update(state => record(state, '주문 정정 차단', message, 'warning', {
            environment: 'demo',
            target: 'orders',
            ...(eventRequestId ? { requestId: eventRequestId } : {}),
          }));
        } catch {
          json(res, 500, { error: storageErrorMessage });
          return;
        }
        json(res, 400, {
          error: message,
          code: error instanceof DemoOrderError ? error.code : 'demo-order-invalid',
        });
        return;
      }
      if (path === '/api/orders') {
        try { store.update(state => record(state, '주문 요청 차단', message, 'warning')); }
        catch { json(res, 500, { error: storageErrorMessage }); return; }
      }
      if (path === '/api/risk' || path === '/api/risk/halt') {
        try { store.update(state => record(state, '위험관리 요청 차단', message, 'warning')); }
        catch { json(res, 500, { error: storageErrorMessage }); return; }
      }
      json(res, 400, { error: message });
      }
    } finally {
      inFlightHttpHandlers = Math.max(0, inFlightHttpHandlers - 1);
      if (inFlightHttpHandlers === 0) {
        for (const notify of [...httpIdleWaiters]) {
          notify();
        }
      }
    }
  });
  // An explicitly launched morning service collects read-only data before its verified session.
  let scanDay = '',
    reportDay = '';
  const scheduler =
    !demoOfflineOnly && process.env.STOCK_MORNING_REPORT === '1' && !approval && !contract
      ? setInterval(() => {
          const now = morningNow(),
            day = seoulDay(now);
          if (!kis.configured() || autopilot.isArmed() || !realtime.canApproveMorning(day)) return;
          const minutes = (Date.parse(day + 'T' + realtime.morningOpenTime(day) + ':00+09:00') - now) / 60000;
          if (minutes <= 240 && minutes > 10 && scanDay !== day && !sync.running && !market.busy) {
            scan.start(realtime.morningOpenTime(day));
            scanDay = day;
          }
          if (
            minutes <= 10 &&
            minutes > 0 &&
            reportDay !== day &&
            !generating &&
            !store.morning(account(), day)?.approvedAt
          ) {
            reportDay = day;
            void generateMorning()
              .then((report) => {
                // Observation only for today's candidates. No buy authority is armed here.
                if (autopilot.isArmed() || !realtime.canMonitorCarry(day)) return;
                try {
                  const codes = realtime.prepareMorning(report);
                  realtime.armMorning(codes, null);
                } catch {
                  /* Saved report stays available for explicit review and activation. */
                }
              })
              .catch(() => {
                if (minutes > 1) reportDay = '';
              });
          }
        }, 60000)
      : undefined;
  scheduler?.unref();
  /**
   * 연결 소켓별 현재 처리 중인 HTTP 요청 수(`0` = 유휴 keep-alive, `>= 1` = 활성 요청 진행 중).
   * 종료 시 유휴 keep-alive 소켓은 즉시 정리해 `server.close` 지연을 막고,
   * 진행 중인 활성 요청 소켓은 응답 `close` 직후까지 보호한다.
   * 클라이언트 조기 종료 시 `socket` `'close'` → `res` `'close'` 역순 발화에서도 이미 제거·파괴된 소켓은 재삽입하지 않는다.
   */
  const sockets = new Map<import('node:net').Socket, number>();
  server.on('connection', socket => {
    if (socket.destroyed) return;
    sockets.set(socket, 0);
    socket.once('close', () => { sockets.delete(socket); });
  });
  server.on('request', (req, res) => {
    const socket = req.socket;
    if (!socket || socket.destroyed) {
      if (socket) sockets.delete(socket);
      return;
    }
    const active = sockets.get(socket);
    // `connection`을 거치지 않은 수동 `emit('request')`나 이미 `socket` `'close'`로 제거된 소켓은 재삽입하지 않는다.
    if (active === undefined) return;
    // 선행 `request` 리스너(`createServer`)에서 동기 종료되었거나 소켓 조기 종료 직후 이미 닫힌 응답은
    // `res` `'close'`가 재발화하지 않으므로 활성 카운트를 증가시키지 않는다.
    if (res.closed) {
      if (active <= 0 && !server.listening) socket.destroy();
      return;
    }
    sockets.set(socket, active + 1);
    res.once('close', () => {
      const current = sockets.get(socket);
      if (current === undefined || socket.destroyed) {
        sockets.delete(socket);
        return;
      }
      const remaining = current - 1;
      if (remaining <= 0) {
        sockets.set(socket, 0);
        // 수신 중단(`server.close`) 이후 마지막 활성 응답을 마친 소켓만 즉시 닫아 드레인을 마무리한다.
        if (!server.listening) socket.destroy();
      } else {
        sockets.set(socket, remaining);
      }
    });
  });
  let shutdownPromise: Promise<{
    ok: boolean;
    drained: boolean;
    errors: string[];
    steps: string[];
  }> | null = null;
  const shutdownGracefully = (
    timeoutMs = 2_500,
    options?: { httpDrainedCleanly?: boolean; httpCloseError?: string },
  ): Promise<{ ok: boolean; drained: boolean; errors: string[]; steps: string[] }> => {
    shuttingDown = true;
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      const errors: string[] = [];
      const steps: string[] = [];
      const boundedMs = Math.max(25, Math.floor(timeoutMs));
      const deadlineMs = Date.now() + boundedMs;
      const remainingBudgetMs = () => Math.max(10, deadlineMs - Date.now());

      // 1단계: 신규 스케줄러·스캔·장후 시세 동기화·자율 운용·실시간 작업 즉시 중단 (계좌 Lease 해제는 전 경로 drain 완료 뒤까지 유예)
      steps.push('stop_accepting_and_workers');
      clearInterval(scheduler);
      try {
        scan.close();
      } catch (err) {
        errors.push(`scan.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        sync.close();
      } catch (err) {
        errors.push(`sync.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        market.close();
      } catch (err) {
        errors.push(`market.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        macroHistory.close();
      } catch (err) {
        errors.push(
          `macroHistory.close failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        etfPdfSync.close();
      } catch (err) {
        errors.push(
          `etfPdfSync.close failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        autopilot.close({ deferLeaseRelease: true });
      } catch (err) {
        errors.push(`autopilot.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        realtime.stop(true);
      } catch (err) {
        errors.push(`realtime.stop failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      // 2단계(R4-3): ① HTTP 인플라이트 핸들러 종료 · ② Autopilot 직렬 큐 · ③ PaperBroker 직렬 큐/대조 drain 완료 전수 확인
      steps.push('drain_inflight');
      let httpDrainedCleanly = options?.httpDrainedCleanly !== false;
      if (!httpDrainedCleanly && options?.httpCloseError) {
        errors.push(options.httpCloseError);
      }
      if (inFlightHttpHandlers > 0) {
        const handlersIdle = await waitForHttpHandlersIdle(remainingBudgetMs());
        if (!handlersIdle) {
          httpDrainedCleanly = false;
          errors.push(
            `in-flight HTTP request handlers (${inFlightHttpHandlers}) timed out after ${boundedMs}ms`,
          );
        }
      }

      let autopilotDrainedCleanly = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const apBudget = remainingBudgetMs();
        const drainOutcome = await Promise.race([
          autopilot
            .flushQueue()
            .then(() => 'drained' as const)
            .catch((err) => {
              errors.push(
                `autopilot.flushQueue failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              return 'error' as const;
            }),
          new Promise<'timeout'>((resolveTimeout) => {
            drainTimer = setTimeout(() => resolveTimeout('timeout'), apBudget);
            drainTimer.unref?.();
          }),
        ]);
        if (drainOutcome === 'drained') {
          autopilotDrainedCleanly = true;
        } else if (drainOutcome === 'timeout') {
          errors.push(`autopilot.flushQueue timed out after ${apBudget}ms`);
        }
      } finally {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
      }

      let paperDrainedCleanly = false;
      try {
        const paperBudget = remainingBudgetMs();
        const paperRes = await paper.drain(paperBudget);
        paperDrainedCleanly = paperRes.drained;
        if (!paperDrainedCleanly) {
          errors.push(`paper.drain timed out after ${paperBudget}ms`);
        }
      } catch (err) {
        errors.push(`paper.drain failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const notifierDrained = await notifier.close(Math.min(2_000, remainingBudgetMs()));
        if (!notifierDrained || notifier.hasPendingWork()) {
          errors.push('notifier drain incomplete before timeout');
        }
      } catch (err) {
        errors.push(`notifier.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        await research.close();
      } catch (err) {
        errors.push(`research.close failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      const allDrainedCleanly =
        httpDrainedCleanly && autopilotDrainedCleanly && paperDrainedCleanly;

      // 3단계(R4-3): HTTP · Autopilot · PaperBroker 전 경로 drain 완료가 확정된 경우에만 계좌 배타 Lease를 능동 해제한다.
      // 하나라도 미완료/타임아웃이면 release_account_lease를 절대 실행하지 않고 소유권을 유지한 채 ok=false로 종료한다.
      if (allDrainedCleanly) {
        steps.push('release_account_lease');
        try {
          autopilot.releaseOwnedAccountLease();
          if (kis.configured()) {
            const fp = kis.accountFingerprint();
            if (contract || approval || store.accountLease.hasDirectAcquire(fp)) {
              store.accountLease.release(fp);
            }
          }
        } catch (err) {
          errors.push(
            `accountLease.release failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        steps.push('retain_account_lease_on_unconfirmed_drain');
      }

      return {
        ok: errors.length === 0 && allDrainedCleanly,
        drained: allDrainedCleanly,
        errors,
        steps,
      };
    })();
    return shutdownPromise;
  };

  let httpListenerClosePromise: Promise<{
    ok: boolean;
    timedOut: boolean;
    error?: string;
  }> | null = null;

  /**
   * 주 HTTP 서버의 신규 연결 수락(`listen`)을 즉시 닫고 유휴 소켓을 파괴한 뒤,
   * 주어진 예산(`budgetMs`) 동안 인플라이트 HTTP 연결의 드레인을 멱등 대기한다.
   */
  const closeHttpListener = (
    budgetMs: number,
  ): Promise<{ ok: boolean; timedOut: boolean; error?: string }> => {
    shuttingDown = true;
    if (httpListenerClosePromise !== null) {
      return httpListenerClosePromise;
    }
    httpListenerClosePromise = (async () => {
      server.closeIdleConnections?.();
      for (const [socket, active] of sockets) {
        if (active <= 0) socket.destroy();
      }
      if (!server.listening) {
        return { ok: true, timedOut: false };
      }
      const httpWaitMs = Math.max(25, Math.floor(budgetMs));
      return await new Promise<{ ok: boolean; timedOut: boolean; error?: string }>(
        (resolveClose) => {
          let settled = false;
          const finish = (outcome: { ok: boolean; timedOut: boolean; error?: string }) => {
            if (settled) return;
            settled = true;
            resolveClose(outcome);
          };
          const fallbackTimer = setTimeout(() => {
            server.closeAllConnections?.();
            finish({
              ok: false,
              timedOut: true,
              error: `HTTP server close timed out after ${httpWaitMs}ms`,
            });
          }, httpWaitMs);
          fallbackTimer.unref?.();
          rawClose((closeErr?: Error) => {
            clearTimeout(fallbackTimer);
            if (closeErr) {
              finish({
                ok: false,
                timedOut: false,
                error: `HTTP server close failed: ${closeErr.message}`,
              });
              return;
            }
            finish({ ok: true, timedOut: false });
          });
        },
      );
    })();
    return httpListenerClosePromise;
  };

  /**
   * 프로덕션 엔트리(`server/index.ts`) 종료 오케스트레이션:
   * HTTP 수신 닫기 → `shutdownGracefully(remainingMs)` → 드레인 미완료/실패 시 `store.close({ preserveHeldLeases: true })`로
   * 디스크 배타 Lease(`preserve_until_exit = 1`)를 유지한 채 실패 코드(`ok: false`)를 반환한다(`m1` + `R4-3` + `R4-5`).
   */
  const stopAndCloseStore = async (
    timeoutMs = 2_500,
    externalHttp?: { httpDrainedCleanly?: boolean; httpCloseError?: string },
  ): Promise<{
    ok: boolean;
    drained: boolean;
    leasePreserved: boolean;
    errors: string[];
    steps: string[];
  }> => {
    shuttingDown = true;
    const boundedMs = Math.max(50, Math.floor(timeoutMs));
    const startedMs = Date.now();
    let shutdownFailed = externalHttp?.httpDrainedCleanly === false;
    let httpCloseTimedOut = externalHttp?.httpDrainedCleanly === false;
    let httpCloseError: string | undefined = externalHttp?.httpCloseError;

    const httpWaitMs = Math.min(3_000, Math.max(25, Math.floor(boundedMs / 2)));
    const primaryHttpOutcome = await closeHttpListener(httpWaitMs);
    if (!primaryHttpOutcome.ok) {
      shutdownFailed = true;
      if (primaryHttpOutcome.timedOut) {
        httpCloseTimedOut = true;
      }
      if (
        primaryHttpOutcome.error &&
        (!httpCloseError || !httpCloseError.includes(primaryHttpOutcome.error))
      ) {
        httpCloseError = httpCloseError
          ? `${httpCloseError} | ${primaryHttpOutcome.error}`
          : primaryHttpOutcome.error;
      }
    }

    if (httpCloseTimedOut) {
      shutdownFailed = true;
    }

    let drained = false;
    let errors: string[] = [];
    let steps: string[] = [];
    const remainingMs = Math.max(25, boundedMs - (Date.now() - startedMs));
    try {
      const result = await shutdownGracefully(remainingMs, {
        httpDrainedCleanly: !httpCloseTimedOut && !shutdownFailed,
        httpCloseError,
      });
      drained = result.drained;
      errors = [...result.errors];
      steps = [...result.steps];
      if (!result.ok || !result.drained) {
        shutdownFailed = true;
      }
    } catch (err) {
      shutdownFailed = true;
      errors.push(err instanceof Error ? err.message : '알 수 없는 종료 코디네이터 오류');
    }

    const shouldPreserveLeases = shutdownFailed || !drained;
    let preservedOnDiskCount = 0;
    let preserveFailedCount = 0;
    let preserveError: string | null = null;
    try {
      store.close({ preserveHeldLeases: shouldPreserveLeases });
      preservedOnDiskCount = store.accountLease.lastPreservedLeaseCount();
      preserveFailedCount = store.accountLease.lastPreserveFailedLeaseCount();
      preserveError = store.accountLease.lastPreserveLeaseError();
      if (shouldPreserveLeases && (preserveFailedCount > 0 || preserveError !== null)) {
        shutdownFailed = true;
        errors.push(
          preserveError ??
            `ACCOUNT_LEASE_PRESERVE_MARK_FAILED: failed to confirm preserve_until_exit=1 (${preserveFailedCount} unconfirmed)`,
        );
      }
    } catch (err) {
      shutdownFailed = true;
      errors.push(err instanceof Error ? err.message : 'store.close 실패');
    }

    return {
      ok: !shutdownFailed && drained && errors.length === 0,
      drained,
      leasePreserved:
        shouldPreserveLeases &&
        preserveFailedCount === 0 &&
        preserveError === null &&
        preservedOnDiskCount > 0,
      errors,
      steps,
    };
  };

  /**
   * `server.close` 유휴 keep-alive 소켓 정리 패치:
   * - `active <= 0`인 유휴 소켓만 즉시 파괴하고, 활성 요청이 진행 중인 소켓(`active > 0`)은 보존한다.
   * - `rawClose`로 수신을 중단한 뒤 `shutdownGracefully`를 실행해 인플라이트 작업·배타 Lease를 안전하게 정리한다.
   */
  const rawClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    shuttingDown = true;
    const wasListening = server.listening;
    server.closeIdleConnections?.();
    for (const [socket, active] of sockets) {
      if (active <= 0) socket.destroy();
    }
    if (!wasListening) {
      void shutdownGracefully(1_500).finally(() => {
        callback?.();
      });
      return server;
    }
    rawClose((closeErr?: Error) => {
      void shutdownGracefully(1_500).finally(() => {
        callback?.(closeErr);
      });
    });
    return server;
  }) as typeof server.close;

  if (ports.includes(0)) {
    server.once('listening', () => {
      const address = server.address();
      if (address && typeof address === 'object' && address.port > 0) {
        origins.add(`http://127.0.0.1:${address.port}`);
        origins.add(`http://localhost:${address.port}`);
        hosts.add(`127.0.0.1:${address.port}`);
        hosts.add(`localhost:${address.port}`);
      }
    });
  }
  return Object.assign(server, {
    autopilot,
    notifier,
    closeHttpListener,
    shutdownGracefully,
    stopAndCloseStore,
  });
}
