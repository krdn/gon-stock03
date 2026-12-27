import { won } from '../../shared/model';
import type {
  ConnectionState,
  DataStatus,
  KisPerformanceSummary,
  PaperRiskSnapshot,
  State,
} from '../../shared/model';
import type { PaperAutopilotSnapshot } from '../../shared/paper-autopilot';
import type { RealtimeStatus } from '../../shared/realtime';
import { ONTOLOGY_NODES } from './graphData';
import type {
  AiAlphaSummary,
  ForwardPaperSummary,
  LedgerStatusCounts,
  LiveAuxiliaryData,
  LiveHealthTone,
  LiveNodeOverlay,
  LiveSatelliteItem,
  LiveTelemetrySummary,
  OntologyLens,
  TradingSettingsSummary,
} from './types';

/** WorkbenchContext에서 읽기 전용으로 소비하는 최소 슬라이스(중복 /api/state 폴링 금지). */
export interface OntologyWorkbenchSlice {
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  paperRisk?: PaperRiskSnapshot;
  realtime?: RealtimeStatus;
  autopilot?: PaperAutopilotSnapshot;
  performanceSummary?: KisPerformanceSummary;
  available: boolean;
  /** 서버 단조 기준 시각(epoch ms · 기기 시계 폴백 금지). */
  serverNow?: number;
  /** state에 확장 필드가 붙어 있는 경우 읽기 전용 상태 플래그만 추출(식별자 차단). */
  executionBuyHaltLocked?: boolean;
  foreignOrderBuyBlocked?: boolean;
  protectiveOnlyLatch?: boolean;
}

/** 민감정보 패턴 차단 필터(계좌번호·사설 IP·로컬 경로·토큰/키·내부 식별자). */
const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/g,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g,
  /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g,
  /\/home\/[^\s"'`]+/g,
  /\/Users\/[^\s"'`]+/g,
  /\b[a-f0-9]{64}\b/gi,
  /\bBearer\s+[A-Za-z0-9._-]+/gi,
  /\b\d{8}-\d{2}\b/g,
];

/** 텍스트에서 민감 패턴을 안전하게 제거한다. */
export function sanitizeOntologyText(raw: string | null | undefined, fallback = ''): string {
  if (!raw || typeof raw !== 'string') return fallback;
  let cleaned = raw;
  for (const pattern of FORBIDDEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[비공개]');
  }
  return cleaned.trim();
}

/** 프레젠테이션 모드 금액 포맷터(활성 시 '••••' 치환). */
export function formatOntologyWon(value: number | null | undefined, presentationMode: boolean): string {
  if (presentationMode) return '••••';
  if (value === null || value === undefined || !Number.isFinite(value)) return '미확인';
  return `${won(value)}원`;
}

/** 프레젠테이션 모드 수량 포맷터(활성 시 '••주' 치환). */
export function formatOntologyQty(value: number | null | undefined, presentationMode: boolean): string {
  if (presentationMode) return '••주';
  if (value === null || value === undefined || !Number.isFinite(value)) return '미확인';
  return `${Math.round(value).toLocaleString('ko-KR')}주`;
}

/** 프레젠테이션 모드 보유 종목명 마스킹(`보유 종목 #1`). */
export function formatOntologyHoldingLabel(
  name: string,
  index: number,
  presentationMode: boolean,
): string {
  if (presentationMode) return `보유 종목 #${index + 1}`;
  return sanitizeOntologyText(name, `종목 #${index + 1}`);
}

/** 프레젠테이션 모드 전략명 마스킹(`전략 #1`). */
export function formatOntologyStrategyLabel(
  name: string,
  index: number,
  presentationMode: boolean,
): string {
  if (presentationMode) return `전략 #${index + 1}`;
  return sanitizeOntologyText(name, `전략 #${index + 1}`);
}

/** 프레젠테이션 모드 집계 건수 포맷터(활성 시 '••<단위>' 치환). */
export function formatOntologyCount(
  value: number | null | undefined,
  unit: string,
  presentationMode: boolean,
): string {
  if (presentationMode) return `••${unit}`;
  if (value === null || value === undefined || !Number.isFinite(value)) return '미확인';
  return `${Math.round(value).toLocaleString('ko-KR')}${unit}`;
}

/** 프레젠테이션 모드 비율/슬롯 집계 포맷터(활성 시 '••/••' 치환). */
export function formatOntologyRatio(
  numerator: number,
  denominator: number,
  presentationMode: boolean,
  suffix = '',
): string {
  if (presentationMode) return `••/••${suffix}`;
  return `${numerator}/${denominator}${suffix}`;
}

/** 프레젠테이션 모드 실행 환경 라벨 포맷터(활성 시 '환경 비공개' 치환). */
export function formatOntologyEnvironment(
  env: 'demo' | 'kis-paper' | string | null | undefined,
  presentationMode: boolean,
  style: 'code' | 'korean' = 'korean',
): string {
  if (presentationMode) return '환경 비공개';
  const isKis = env === 'kis-paper';
  if (style === 'code') return isKis ? 'kis-paper' : 'demo';
  return isKis ? 'KIS 모의' : 'DEMO';
}

/** 전략 최근 시그널 표기를 일관된 한글 라벨로 정규화한다(프레젠테이션 모드 시 '••' 마스킹). */
export function formatOntologySignal(
  signal: string | null | undefined,
  presentationMode: boolean,
): string {
  if (presentationMode) return '••';
  if (signal === 'buy') return '매수';
  if (signal === 'sell') return '매도';
  if (signal === 'hold') return '관망';
  return '대기';
}

export function createEmptyAuxiliaryData(): LiveAuxiliaryData {
  return {
    fetchedAt: null,
    ledger: {
      available: false,
      status: 'idle',
      total: 0,
      sending: 0,
      accepted: 0,
      unknown: 0,
      rejected: 0,
      partial: 0,
      filled: 0,
      cancelled: 0,
      hasMinimumRun: false,
      minimumRunMaxQty: null,
      hasCancelCandidate: false,
    },
    aiAlpha: {
      available: false,
      shadowOnly: true,
      holdoutSealed: true,
      asOfDate: null,
      scoreCount: 0,
      regimeLabel: null,
    },
    forwardPaper: {
      available: false,
      initialized: false,
      hashChainValid: null,
      corpActionPendingCount: 0,
      observedDays: 0,
    },
    tradingSettings: {
      available: false,
      hasActiveStrategyContract: false,
      activeStrategyId: null,
      activeMaxOrderAmount: null,
      activeSellPolicy: null,
      hasDraftStrategyPlan: false,
      usageAttempts: null,
      usageAmount: null,
      hasActiveOnceContract: false,
      onceMaxQty: null,
      cancelProbeEnabled: false,
    },
  };
}

/**
 * `/api/kis/ledger` 응답에서 주문 상태별 건수 집계만 화이트리스트 추출한다.
 * `accountFingerprint`·`brokerId`·`originalBrokerId`·`requestId`·`organization`은 단 1건도 읽거나 저장하지 않는다.
 */
export function parseLedgerCountsSafely(payload: unknown): LedgerStatusCounts {
  const base: LedgerStatusCounts = {
    available: false,
    status: 'error',
    total: 0,
    sending: 0,
    accepted: 0,
    unknown: 0,
    rejected: 0,
    partial: 0,
    filled: 0,
    cancelled: 0,
    hasMinimumRun: false,
    minimumRunMaxQty: null,
    hasCancelCandidate: false,
  };
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { orders?: unknown }).orders)) {
    return base;
  }
  const obj = payload as {
    orders: unknown[];
    minimumRun?: { active?: unknown; maxQty?: unknown };
    cancellation?: { candidate?: unknown } | null;
  };
  const orders = obj.orders;
  base.available = true;
  base.status = 'ready';
  base.total = orders.length;
  base.hasMinimumRun = obj.minimumRun?.active === true;
  if (base.hasMinimumRun) {
    const rawMaxQty = obj.minimumRun?.maxQty;
    base.minimumRunMaxQty =
      typeof rawMaxQty === 'number' && Number.isInteger(rawMaxQty) && rawMaxQty > 0 ? rawMaxQty : 1;
  }
  base.hasCancelCandidate = Boolean(
    obj.cancellation && typeof obj.cancellation === 'object' && obj.cancellation.candidate != null,
  );
  for (const item of orders) {
    if (!item || typeof item !== 'object') continue;
    const st = (item as { status?: unknown }).status;
    if (st === 'sending') base.sending += 1;
    else if (st === 'accepted') base.accepted += 1;
    else if (st === 'unknown') base.unknown += 1;
    else if (st === 'rejected') base.rejected += 1;
    else if (st === 'partial') base.partial += 1;
    else if (st === 'filled') base.filled += 1;
    else if (st === 'cancelled') base.cancelled += 1;
  }
  return base;
}

/** `/api/research/ai-alpha/latest-scores` 응답에서 Shadow/Holdout 요약만 추출한다. */
export function parseAiAlphaSummarySafely(payload: unknown): AiAlphaSummary {
  const base: AiAlphaSummary = {
    available: false,
    shadowOnly: true,
    holdoutSealed: true,
    asOfDate: null,
    scoreCount: 0,
    regimeLabel: null,
  };
  if (!payload || typeof payload !== 'object') return base;
  const obj = payload as Record<string, unknown>;
  const available = obj.available === true;
  const shadowOnly = obj.shadowOnly !== false;
  const holdoutSealed = obj.holdoutSealed !== false;
  const asOfDate = typeof obj.asOfDate === 'string' ? sanitizeOntologyText(obj.asOfDate, '') || null : null;
  const scores = Array.isArray(obj.scores) ? obj.scores : [];
  let regimeLabel: string | null = null;
  if (obj.regimeProbs && typeof obj.regimeProbs === 'object' && !Array.isArray(obj.regimeProbs)) {
    let bestKey: string | null = null;
    let bestVal = -1;
    for (const [key, value] of Object.entries(obj.regimeProbs as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > bestVal) {
        bestVal = value;
        bestKey = key;
      }
    }
    if (bestKey) {
      regimeLabel = `${sanitizeOntologyText(bestKey)} (${Math.round(bestVal * 100)}%)`;
    }
  }
  return {
    available,
    shadowOnly,
    holdoutSealed,
    asOfDate,
    scoreCount: scores.length,
    regimeLabel,
  };
}

/** `/api/research/alpha-forward-paper` 응답에서 초기화·해시체인·기업행위 보류 요약만 추출한다. */
export function parseForwardPaperSummarySafely(payload: unknown): ForwardPaperSummary {
  const base: ForwardPaperSummary = {
    available: false,
    initialized: false,
    hashChainValid: null,
    corpActionPendingCount: 0,
    observedDays: 0,
  };
  if (!payload || typeof payload !== 'object') return base;
  const obj = payload as Record<string, unknown>;
  const initialized = obj.initialized === true;
  let hashChainValid: boolean | null = null;
  if (typeof obj.hashChainValid === 'boolean') {
    hashChainValid = obj.hashChainValid;
  } else if (obj.integrity && typeof obj.integrity === 'object') {
    const ok = (obj.integrity as { ok?: unknown; valid?: unknown }).ok ?? (obj.integrity as { valid?: unknown }).valid;
    if (typeof ok === 'boolean') hashChainValid = ok;
  }
  let corpActionPendingCount = 0;
  if (Array.isArray(obj.pendingCorpActions)) {
    corpActionPendingCount = obj.pendingCorpActions.length;
  } else if (Array.isArray(obj.entries)) {
    corpActionPendingCount = obj.entries.filter(
      e => e && typeof e === 'object' && (e as { status?: unknown }).status === 'CORP_ACTION_PENDING',
    ).length;
  } else if (typeof obj.corpActionPendingCount === 'number' && Number.isFinite(obj.corpActionPendingCount)) {
    corpActionPendingCount = Math.max(0, Math.floor(obj.corpActionPendingCount));
  }
  const observedDays = Array.isArray(obj.entries)
    ? obj.entries.length
    : typeof obj.observedDays === 'number' && Number.isFinite(obj.observedDays)
      ? Math.max(0, Math.floor(obj.observedDays))
      : 0;
  return {
    available: true,
    initialized,
    hashChainValid,
    corpActionPendingCount,
    observedDays,
  };
}

/**
 * `/api/trading-settings` 응답에서 `strategy_contract` 연결 여부·한도 요약만 화이트리스트 추출한다.
 * 경로·계좌 지문 등 민감 식별자는 읽지 않는다.
 */
export function parseTradingSettingsSafely(payload: unknown): TradingSettingsSummary {
  const base: TradingSettingsSummary = {
    available: false,
    hasActiveStrategyContract: false,
    activeStrategyId: null,
    activeMaxOrderAmount: null,
    activeSellPolicy: null,
    hasDraftStrategyPlan: false,
    usageAttempts: null,
    usageAmount: null,
    hasActiveOnceContract: false,
    onceMaxQty: null,
    cancelProbeEnabled: false,
  };
  if (!payload || typeof payload !== 'object') return base;
  const obj = payload as Record<string, unknown>;
  const active =
    obj.active && typeof obj.active === 'object'
      ? (obj.active as Record<string, unknown>)
      : null;
  const plans =
    obj.plans && typeof obj.plans === 'object'
      ? (obj.plans as Record<string, unknown>)
      : null;
  const usage =
    obj.usage && typeof obj.usage === 'object'
      ? (obj.usage as Record<string, unknown>)
      : null;

  const isStrategyActive = active?.kind === 'strategy';
  const hasActiveOnceContract = active?.kind === 'once';
  const rawOnceMaxQty = hasActiveOnceContract ? active?.maxQty : undefined;
  const onceMaxQty =
    typeof rawOnceMaxQty === 'number' && Number.isInteger(rawOnceMaxQty) && rawOnceMaxQty > 0
      ? rawOnceMaxQty
      : null;
  const cancelProbeEnabled = hasActiveOnceContract && active?.cancelProbe === true;
  const activeStrategyId =
    isStrategyActive && typeof active.strategyId === 'string'
      ? sanitizeOntologyText(active.strategyId)
      : null;
  const activeMaxOrderAmount =
    isStrategyActive &&
    typeof active.maxOrderAmount === 'number' &&
    Number.isFinite(active.maxOrderAmount)
      ? active.maxOrderAmount
      : null;
  const activeSellPolicy =
    isStrategyActive && typeof active.sellPolicy === 'string'
      ? sanitizeOntologyText(active.sellPolicy)
      : null;

  const strategyPlan =
    plans?.strategy && typeof plans.strategy === 'object'
      ? (plans.strategy as Record<string, unknown>)
      : null;
  const hasDraftStrategyPlan = Boolean(strategyPlan?.draft);

  const usageAttempts =
    typeof usage?.attempts === 'number' && Number.isFinite(usage.attempts)
      ? usage.attempts
      : null;
  const usageAmount =
    typeof usage?.amount === 'number' && Number.isFinite(usage.amount)
      ? usage.amount
      : null;

  return {
    available: true,
    hasActiveStrategyContract: isStrategyActive,
    activeStrategyId,
    activeMaxOrderAmount,
    activeSellPolicy,
    hasDraftStrategyPlan,
    usageAttempts,
    usageAmount,
    hasActiveOnceContract,
    onceMaxQty,
    cancelProbeEnabled,
  };
}

async function fetchJsonSafely(url: string, signal?: AbortSignal): Promise<unknown | null> {
  try {
    const response = await fetch(url, { method: 'GET', signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * `/ontology` 화면 마운트·가시 상태 한정 읽기 전용 보조 조회(100% GET 전용).
 * - `lens === 'paper' | 'dashboard'` 활성 시 허용 목록(`/api/kis/ledger`, `/api/trading-settings`) 2종만 조회해
 *   연구 엔드포인트(`/api/research/ai-alpha/latest-scores`, `/api/research/alpha-forward-paper`) 호출을 0건으로 차단한다.
 * - `lens === 'system' | 'strategy'` 전환 시에만 기존 4종 읽기 전용 GET을 모두 조회한다.
 * - 주의: `/api/research/genomes`·`/candidates`는 어떤 렌즈에서도 절대 호출하지 않는다.
 */
export async function fetchOntologyAuxiliaryData(
  signal?: AbortSignal,
  lens: OntologyLens = 'system',
): Promise<LiveAuxiliaryData> {
  if (lens === 'paper' || lens === 'dashboard') {
    const [ledgerRaw, tradingSettingsRaw] = await Promise.all([
      fetchJsonSafely('/api/kis/ledger', signal),
      fetchJsonSafely('/api/trading-settings', signal),
    ]);
    const empty = createEmptyAuxiliaryData();
    return {
      fetchedAt: new Date().toISOString(),
      ledger: parseLedgerCountsSafely(ledgerRaw),
      aiAlpha: empty.aiAlpha,
      forwardPaper: empty.forwardPaper,
      tradingSettings: parseTradingSettingsSafely(tradingSettingsRaw),
    };
  }

  const [ledgerRaw, aiAlphaRaw, forwardPaperRaw, tradingSettingsRaw] = await Promise.all([
    fetchJsonSafely('/api/kis/ledger', signal),
    fetchJsonSafely('/api/research/ai-alpha/latest-scores', signal),
    fetchJsonSafely('/api/research/alpha-forward-paper', signal),
    fetchJsonSafely('/api/trading-settings', signal),
  ]);

  return {
    fetchedAt: new Date().toISOString(),
    ledger: parseLedgerCountsSafely(ledgerRaw),
    aiAlpha: parseAiAlphaSummarySafely(aiAlphaRaw),
    forwardPaper: parseForwardPaperSummarySafely(forwardPaperRaw),
    tradingSettings: parseTradingSettingsSafely(tradingSettingsRaw),
  };
}

/** Workbench 실시간 스냅샷과 보조 집계를 결합해 3D 노드 오버레이·실시간 위성을 계산한다. */
export function deriveLiveTelemetry(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  presentationMode: boolean,
): LiveTelemetrySummary {
  const { state, connection, paperRisk, realtime, autopilot, performanceSummary } = slice;
  const stateExt = state as State & {
    executionBuyHalt?: { locked?: boolean };
    foreignOrderBuyBlocked?: boolean;
    protectiveOnlyLatch?: boolean;
  };

  const isLivePaper = connection.connected || autopilot?.armed === true;
  const activePlaneId: 'plane-a-demo' | 'plane-p-paper' = isLivePaper ? 'plane-p-paper' : 'plane-a-demo';
  const activePlaneLabel = presentationMode
    ? '활성 평면 비공개'
    : isLivePaper
      ? 'Plane P · KIS 모의 운영'
      : 'Plane A · DEMO 합성';

  const armed = autopilot?.armed === true;
  const halted = state.risk.halted === true;
  const unresolvedCount = paperRisk?.unresolvedCount ?? 0;
  const executionBuyHaltLocked =
    slice.executionBuyHaltLocked ?? stateExt.executionBuyHalt?.locked === true;
  const lossLatchLocked = autopilot?.lossLatch.locked === true;
  const protectiveOnlyLatch =
    slice.protectiveOnlyLatch ?? (stateExt.protectiveOnlyLatch === true || autopilot?.protectiveOnlyLatch === true);
  const foreignOrderBuyBlocked =
    slice.foreignOrderBuyBlocked ?? stateExt.foreignOrderBuyBlocked === true;
  const realtimePhase = realtime?.phase ?? 'stopped';

  const activeStrategies = state.strategies.filter(s => s.active);
  const kisBalance = connection.balance;
  const demoEquity =
    state.cash +
    state.positions.reduce(
      (sum, pos) => sum + pos.qty * (state.instruments.find(i => i.code === pos.code)?.price ?? pos.average),
      0,
    );
  // Major 1: KIS 모의 운영 평면(Plane P)에서는 KIS 잔고 미조회(balance 부재) 시 DEMO 현금·보유로 폴백 혼입하지 않는다.
  const rawCash = isLivePaper ? kisBalance?.cash : state.cash;
  const rawEquity = isLivePaper ? kisBalance?.totalEquity : demoEquity;
  const rawSettlement = isLivePaper && kisBalance ? kisBalance.settlementCash : undefined;
  const rawNextDay = isLivePaper && kisBalance ? kisBalance.nextDayCash : undefined;
  const rawPnl = isLivePaper
    ? kisBalance && performanceSummary?.totalPnlWon !== null && performanceSummary?.totalPnlWon !== undefined
      ? performanceSummary.totalPnlWon
      : undefined
    : demoEquity - state.startingEquity;

  const cashDisplay = formatOntologyWon(rawCash, presentationMode);
  const equityDisplay = formatOntologyWon(rawEquity, presentationMode);
  const settlementCashDisplay = formatOntologyWon(rawSettlement, presentationMode);
  const nextDayCashDisplay = formatOntologyWon(rawNextDay, presentationMode);
  const pnlDisplay = formatOntologyWon(rawPnl, presentationMode);

  const kisPositions = kisBalance?.positions ?? [];
  const holdings = isLivePaper
    ? kisPositions.map(p => ({ code: p.code, name: p.name, qty: p.qty, average: p.average, price: p.price }))
    : state.positions.map(p => {
        const inst = state.instruments.find(i => i.code === p.code);
        return { code: p.code, name: inst?.name ?? p.code, qty: p.qty, average: p.average, price: inst?.price ?? p.average };
      });

  const anyRiskAlert =
    halted || unresolvedCount > 0 || executionBuyHaltLocked || lossLatchLocked || foreignOrderBuyBlocked;

  const nodeOverlays: Record<string, LiveNodeOverlay> = {};
  for (const node of ONTOLOGY_NODES) {
    let tone: LiveHealthTone = node.isLockedPlane || node.isHardGate ? 'locked' : 'healthy';
    let statusBadge = node.isLockedPlane ? '영구 잠금' : node.isHardGate ? '게이트 활성' : '정상';
    let pulseIntensity = node.isHardGate ? 0.5 : 0.25;
    let shieldFlare = false;
    const metrics: LiveNodeOverlay['metrics'] = [];

    switch (node.id) {
      case 'easy-strategies':
      case 'strategy-studio': {
        tone = activeStrategies.length > 0 ? 'active' : 'healthy';
        statusBadge = `활성 ${formatOntologyRatio(activeStrategies.length, state.strategies.length, presentationMode)}`;
        pulseIntensity = activeStrategies.length > 0 ? 0.65 : 0.25;
        metrics.push(
          { label: '등록 전략', value: formatOntologyCount(state.strategies.length, '개', presentationMode) },
          { label: '활성 전략', value: formatOntologyCount(activeStrategies.length, '개', presentationMode), tone: activeStrategies.length > 0 ? 'active' : 'healthy' },
          { label: '실거래 승격', value: '영구 잠금 (Plane L)', tone: 'locked' },
        );
        break;
      }
      case 'ai-alpha-scores': {
        tone = aux.aiAlpha.available ? 'active' : 'healthy';
        statusBadge = aux.aiAlpha.available
          ? `Shadow · ${formatOntologyCount(aux.aiAlpha.scoreCount, '종목', presentationMode)}`
          : 'Shadow 대기';
        metrics.push(
          { label: '실행 경계', value: aux.aiAlpha.shadowOnly ? 'Shadow 전용 (주문 0건)' : 'Shadow', tone: 'locked' },
          { label: 'Holdout 상태', value: aux.aiAlpha.holdoutSealed ? '봉인 유지' : '미확인', tone: 'locked' },
          {
            label: '최신 스코어',
            value: aux.aiAlpha.asOfDate
              ? presentationMode
                ? '비공개 (••건)'
                : `${aux.aiAlpha.asOfDate} (${aux.aiAlpha.scoreCount}건)`
              : '미생성',
          },
          ...(aux.aiAlpha.regimeLabel ? [{ label: '우세 레짐', value: presentationMode ? '비공개' : aux.aiAlpha.regimeLabel }] : []),
        );
        break;
      }
      case 'alpha-forward-paper': {
        tone = aux.forwardPaper.corpActionPendingCount > 0 ? 'warning' : aux.forwardPaper.initialized ? 'active' : 'healthy';
        statusBadge = aux.forwardPaper.corpActionPendingCount > 0
          ? `기업행위 보류 ${formatOntologyCount(aux.forwardPaper.corpActionPendingCount, '건', presentationMode)}`
          : aux.forwardPaper.initialized
            ? '해시체인 정상'
            : '미초기화';
        metrics.push(
          {
            label: '원장 상태',
            value: aux.forwardPaper.initialized
              ? `가동 (${formatOntologyCount(aux.forwardPaper.observedDays, '일', presentationMode)})`
              : '미초기화 (읽기 0쓰기)',
          },
          { label: '해시체인', value: aux.forwardPaper.hashChainValid === false ? '검증 실패' : aux.forwardPaper.hashChainValid === true ? '무결성 정상' : '관측 대기' },
          {
            label: '기업행위 보류',
            value: formatOntologyCount(aux.forwardPaper.corpActionPendingCount, '건', presentationMode),
            tone: aux.forwardPaper.corpActionPendingCount > 0 ? 'warning' : 'healthy',
          },
        );
        break;
      }
      case 'portfolio-account': {
        tone = holdings.length > 0 ? 'active' : 'healthy';
        statusBadge = `보유 ${formatOntologyCount(holdings.length, '종목', presentationMode)}`;
        metrics.push(
          { label: '총 평가자산', value: equityDisplay },
          { label: '예수금', value: cashDisplay },
          { label: 'D+2 정산예정', value: settlementCashDisplay },
          { label: 'D+1 익일정산', value: nextDayCashDisplay },
          { label: '평가손익', value: pnlDisplay },
        );
        break;
      }
      case 'risk-guard-latch': {
        tone = anyRiskAlert ? 'alert' : protectiveOnlyLatch ? 'warning' : 'healthy';
        statusBadge = halted
          ? '긴급정지 ON'
          : lossLatchLocked
            ? '손실래치 잠금'
            : executionBuyHaltLocked
              ? '매수정지 잠금'
              : unresolvedCount > 0
                ? `불명 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`
                : '안전 가동';
        pulseIntensity = anyRiskAlert ? 1.0 : 0.35;
        shieldFlare = anyRiskAlert;
        metrics.push(
          { label: '긴급정지', value: halted ? '켜짐 (신규 차단)' : '꺼짐', tone: halted ? 'alert' : 'healthy' },
          { label: '일일 손실 한도', value: formatOntologyWon(state.risk.dailyLoss, presentationMode) },
          { label: '손실래치(lossLatch)', value: lossLatchLocked ? '잠금' : '정상', tone: lossLatchLocked ? 'alert' : 'healthy' },
          { label: '매수정지(buyHalt)', value: executionBuyHaltLocked ? '잠금' : '정상', tone: executionBuyHaltLocked ? 'alert' : 'healthy' },
          { label: '외부 주문 차단', value: foreignOrderBuyBlocked ? '차단 중' : '정상', tone: foreignOrderBuyBlocked ? 'warning' : 'healthy' },
        );
        break;
      }
      case 'protective-sell-watch': {
        tone = protectiveOnlyLatch || lossLatchLocked ? 'warning' : 'healthy';
        statusBadge = protectiveOnlyLatch ? '보호매도 전용' : 'P0 대기';
        metrics.push(
          { label: '보호매도 전용 래치', value: protectiveOnlyLatch ? '활성' : '비활성', tone: protectiveOnlyLatch ? 'warning' : 'healthy' },
          {
            label: '예비 슬롯 잔여',
            value: formatOntologyCount(
              autopilot?.effectiveLimits.ledgerProtectiveExitSlotsRemaining ?? 50,
              '건',
              presentationMode,
            ),
          },
          { label: '우선 레인', value: 'P0 최우선 보호청산', tone: 'locked' },
        );
        break;
      }
      case 'autopilot-engine': {
        tone = halted ? 'alert' : armed ? 'active' : 'healthy';
        statusBadge = presentationMode
          ? '자율 상태 비공개'
          : halted
            ? '긴급정지 차단'
            : armed
              ? '자율 무장(ARMED)'
              : '비무장(DISARMED)';
        pulseIntensity = armed ? 0.85 : 0.25;
        metrics.push(
          {
            label: '무장 상태',
            value: presentationMode ? '비공개' : armed ? '무장(ARMED)' : '비무장(DISARMED)',
            tone: armed ? 'active' : 'healthy',
          },
          { label: '실행 단계', value: presentationMode ? '비공개' : sanitizeOntologyText(autopilot?.phase ?? 'disarmed') },
          {
            label: '구독 종목',
            value: presentationMode
              ? '•• / ••'
              : `${autopilot?.session.subscribedCodes.length ?? 0} / 18`,
          },
        );
        break;
      }
      case 'order-state-machine': {
        tone = unresolvedCount > 0 || aux.ledger.unknown > 0 ? 'alert' : aux.ledger.sending > 0 ? 'warning' : 'healthy';
        statusBadge = unresolvedCount > 0
          ? `불명/전송 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`
          : `원장 ${formatOntologyCount(aux.ledger.total || state.orders.length, '건', presentationMode)}`;
        pulseIntensity = unresolvedCount > 0 ? 1.0 : 0.35;
        metrics.push(
          {
            label: '미해소(unknown+sending)',
            value: formatOntologyCount(unresolvedCount, '건', presentationMode),
            tone: unresolvedCount > 0 ? 'alert' : 'healthy',
          },
          {
            label: 'KIS 체결/접수',
            value: aux.ledger.available
              ? presentationMode
                ? '•• / ••건'
                : `${aux.ledger.filled} / ${aux.ledger.accepted}건`
              : '관측 대기',
          },
          {
            label: 'KIS 거부/취소',
            value: aux.ledger.available
              ? presentationMode
                ? '•• / ••건'
                : `${aux.ledger.rejected} / ${aux.ledger.cancelled}건`
              : '관측 대기',
          },
          { label: 'DEMO 주문', value: formatOntologyCount(state.orders.length, '건', presentationMode) },
        );
        break;
      }
      case 'realtime-ws-quote': {
        tone = realtimePhase === 'error' ? 'alert' : realtimePhase === 'disconnected' ? 'warning' : realtimePhase === 'ready' ? 'active' : 'healthy';
        statusBadge = presentationMode ? 'WS 상태 비공개' : `WS ${realtimePhase}`;
        pulseIntensity = realtimePhase === 'error' ? 1.0 : realtimePhase === 'ready' ? 0.7 : 0.25;
        metrics.push(
          { label: '실시간 단계', value: presentationMode ? '비공개' : realtimePhase, tone },
          { label: '주문 허용', value: presentationMode ? '비공개' : realtime?.ordersAllowed ? '허용' : '보류/미연결' },
          { label: '신선도', value: presentationMode ? '비공개' : realtime?.fresh ? '신선' : '대기/지연' },
        );
        break;
      }
      case 'kis-4lane-ipc': {
        tone = connection.status.phase === 'error' ? 'alert' : connection.connected ? 'active' : 'healthy';
        statusBadge = presentationMode
          ? '환경 비공개'
          : connection.connected
            ? 'KIS 모의 연결'
            : '모의 대기';
        metrics.push(
          { label: '우선순위 큐', value: 'P0 > P1 > P2 > P3 (1.1초 펌프)' },
          {
            label: 'KIS 연결',
            value: presentationMode
              ? '환경 비공개'
              : connection.connected
                ? '연결됨 (VTS)'
                : '미연결 / DEMO',
          },
          { label: '토큰 상태', value: presentationMode ? '비공개' : connection.authentication.phase },
        );
        break;
      }
      case 'alerts-journal': {
        const unread = state.events.filter(e => !e.read).length;
        tone = unread > 0 ? 'warning' : 'healthy';
        statusBadge = unread > 0
          ? `미읽음 ${formatOntologyCount(unread, '건', presentationMode)}`
          : `기록 ${formatOntologyCount(state.events.length, '건', presentationMode)}`;
        metrics.push(
          {
            label: '운영 이벤트',
            value: presentationMode
              ? '••건 (미읽음 ••건)'
              : `${state.events.length}건 (미읽음 ${unread}건)`,
          },
          { label: '매매일지', value: formatOntologyCount(state.journal.length, '건', presentationMode) },
        );
        break;
      }
      case 'plane-a-demo': {
        tone = activePlaneId === 'plane-a-demo' ? 'active' : 'healthy';
        statusBadge = presentationMode
          ? '환경 비공개'
          : activePlaneId === 'plane-a-demo'
            ? '현재 활성 평면'
            : '격리 대기';
        pulseIntensity = activePlaneId === 'plane-a-demo' ? 0.8 : 0.2;
        metrics.push({ label: '평면 역할', value: presentationMode ? '합성 연습 평면 (비공개)' : '합성 시세 · 로컬 DEMO 연습' });
        break;
      }
      case 'plane-p-paper': {
        tone = activePlaneId === 'plane-p-paper' ? 'active' : 'healthy';
        statusBadge = presentationMode
          ? '환경 비공개'
          : activePlaneId === 'plane-p-paper'
            ? '현재 활성 평면'
            : '모의 대기';
        pulseIntensity = activePlaneId === 'plane-p-paper' ? 0.85 : 0.25;
        metrics.push(
          { label: '평면 역할', value: presentationMode ? '모의 운영 평면 (비공개)' : 'KIS VTS 모의 운영 평면' },
          { label: '무장 상태', value: presentationMode ? '비공개' : armed ? 'ARMED' : 'DISARMED' },
        );
        break;
      }
      case 'plane-l-live-lock': {
        tone = 'locked';
        statusBadge = '영구 잠금 (0건)';
        pulseIntensity = 0.65;
        shieldFlare = true;
        metrics.push(
          { label: '실거래 주문 경로', value: '영구 차단 (코드 경로 부재)', tone: 'locked' },
          { label: '승격 허용', value: '불가 (Fail-Closed)', tone: 'locked' },
        );
        break;
      }
      case 'gate-plane-l-lock':
      case 'gate-kis-account-lease-lock':
      case 'gate-secret-redact-infisical':
      case 'gate-sqlite-live-isolation': {
        tone = anyRiskAlert && node.id === 'gate-kis-account-lease-lock' ? 'warning' : 'locked';
        statusBadge = 'Hard Gate 활성';
        shieldFlare = anyRiskAlert || node.id === 'gate-plane-l-lock';
        metrics.push(
          { label: '통제 유형', value: 'Hard Gate (Fail-Closed)', tone: 'locked' },
          { label: '프레젠테이션 보호', value: presentationMode ? '마스킹 활성' : '민감 ID 0건 차단' },
        );
        break;
      }
      default: {
        metrics.push(
          { label: '로컬 상태', value: slice.available ? '정상 (ready)' : slice.status.phase },
          { label: '활성 평면', value: activePlaneLabel },
        );
        break;
      }
    }

    nodeOverlays[node.id] = {
      nodeId: node.id,
      tone,
      statusBadge,
      pulseIntensity,
      shieldFlare,
      metrics,
    };
  }

  // 이중 3D 위성 중 '실시간 개체 위성' 데이터 구성 (최대 30개 저장 전략 표시 · 프레젠테이션 모드 마스킹 자동 적용)
  const strategySatellites: LiveSatelliteItem[] = state.strategies.slice(0, 30).map((strat, idx) => ({
    id: presentationMode ? `strat-${idx}-masked` : strat.id,
    label: formatOntologyStrategyLabel(strat.name, idx, presentationMode),
    sublabel: `${formatOntologyEnvironment(strat.environment, presentationMode, 'korean')} · ${strat.active ? '활성' : '대기'}`,
    detail: `최근 시그널: ${formatOntologySignal(strat.lastSignal, presentationMode)} · 기준 수량 ${formatOntologyQty(strat.qty, presentationMode)}`,
    tone: strat.active ? 'active' : 'healthy',
  }));

  const holdingSatellites: LiveSatelliteItem[] = holdings.slice(0, 8).map((pos, idx) => {
    const label = formatOntologyHoldingLabel(pos.name, idx, presentationMode);
    const val = pos.price !== null ? pos.qty * pos.price : null;
    return {
      id: `hold-${idx}-${presentationMode ? 'masked' : pos.code}`,
      label,
      sublabel: formatOntologyQty(pos.qty, presentationMode),
      detail: `평가액 ${formatOntologyWon(val, presentationMode)} · 평단 ${formatOntologyWon(pos.average, presentationMode)}`,
      tone: 'active',
    };
  });

  const orderBucketSatellites: LiveSatelliteItem[] = [
    { id: 'ord-sending', label: '전송 중 (sending)', sublabel: formatOntologyCount(aux.ledger.sending, '건', presentationMode), detail: '응답 대기 주문', tone: aux.ledger.sending > 0 ? 'warning' : 'healthy' },
    { id: 'ord-unknown', label: '응답 불명 (unknown)', sublabel: formatOntologyCount(aux.ledger.unknown, '건', presentationMode), detail: '미해소 시 매수 Fail-Closed', tone: aux.ledger.unknown > 0 ? 'alert' : 'healthy' },
    { id: 'ord-accepted', label: '접수 (accepted)', sublabel: formatOntologyCount(aux.ledger.accepted, '건', presentationMode), detail: '미체결 접수 상태', tone: aux.ledger.accepted > 0 ? 'active' : 'healthy' },
    { id: 'ord-filled', label: '체결 (filled)', sublabel: formatOntologyCount(aux.ledger.filled, '건', presentationMode), detail: '체결 확정 원장', tone: 'healthy' },
    { id: 'ord-rejected', label: '거부 (rejected)', sublabel: formatOntologyCount(aux.ledger.rejected, '건', presentationMode), detail: '브로커·가드 거부', tone: aux.ledger.rejected > 0 ? 'warning' : 'healthy' },
    { id: 'ord-cancelled', label: '취소 (cancelled)', sublabel: formatOntologyCount(aux.ledger.cancelled, '건', presentationMode), detail: '취소 완료 주문', tone: 'healthy' },
  ];

  const riskGuardSatellites: LiveSatelliteItem[] = [
    { id: 'rg-daily', label: '일일 손실 한도', sublabel: formatOntologyWon(state.risk.dailyLoss, presentationMode), detail: '공통 기준', tone: 'healthy' },
    { id: 'rg-loss', label: '손실래치(lossLatch)', sublabel: lossLatchLocked ? '잠금' : '정상', detail: '한도 도달 시 매수 차단', tone: lossLatchLocked ? 'alert' : 'healthy' },
    { id: 'rg-buyhalt', label: '매수정지(buyHalt)', sublabel: executionBuyHaltLocked ? '잠금' : '정상', detail: '체결 이상 감지 시 매수 잠금', tone: executionBuyHaltLocked ? 'alert' : 'healthy' },
    { id: 'rg-foreign', label: '외부 주문 차단', sublabel: foreignOrderBuyBlocked ? '차단 중' : '정상', detail: '미확인 외부 주문 시 매수 봉쇄', tone: foreignOrderBuyBlocked ? 'warning' : 'healthy' },
    { id: 'rg-prot', label: '보호매도 전용', sublabel: protectiveOnlyLatch ? '활성' : '비활성', detail: '신규 매수 금지·P0 청산만 허용', tone: protectiveOnlyLatch ? 'warning' : 'healthy' },
  ];

  const liveSatellitesByNodeId: Record<string, LiveSatelliteItem[]> = {
    'easy-strategies': strategySatellites,
    'strategy-studio': strategySatellites,
    'portfolio-account': holdingSatellites,
    'order-state-machine': orderBucketSatellites,
    'risk-guard-latch': riskGuardSatellites,
    'protective-sell-watch': riskGuardSatellites.slice(1),
    'autopilot-engine': [
      { id: 'ap-armed', label: presentationMode ? '자율 상태' : armed ? '자율 무장' : '비무장', sublabel: presentationMode ? '비공개' : sanitizeOntologyText(autopilot?.phase ?? 'disarmed'), detail: '자율 실행 상태', tone: armed ? 'active' : 'healthy' },
      { id: 'ap-ws', label: 'WS 구독', sublabel: formatOntologyCount(autopilot?.session.subscribedCodes.length ?? 0, '종목', presentationMode), detail: '최대 18종목 구독', tone: 'healthy' },
      { id: 'ap-slots', label: '보호매도 슬롯', sublabel: formatOntologyCount(autopilot?.effectiveLimits.ledgerProtectiveExitSlotsRemaining ?? 50, '건', presentationMode), detail: '950건 상한 이후 P0 예비', tone: 'locked' },
    ],
    'ai-alpha-scores': [
      { id: 'ai-shadow', label: 'Shadow 전용', sublabel: '주문 0건', detail: '연구 관측 전용 스코어', tone: 'locked' },
      { id: 'ai-holdout', label: 'Holdout 봉인', sublabel: aux.aiAlpha.holdoutSealed ? '봉인' : '확인', detail: '미래 누수 차단', tone: 'locked' },
      { id: 'ai-count', label: '일일 스코어', sublabel: formatOntologyCount(aux.aiAlpha.scoreCount, '종목', presentationMode), detail: presentationMode ? '생성일 비공개' : aux.aiAlpha.asOfDate ?? '생성 대기', tone: aux.aiAlpha.available ? 'active' : 'healthy' },
    ],
    'alpha-forward-paper': [
      { id: 'fp-init', label: '그림자 원장', sublabel: aux.forwardPaper.initialized ? formatOntologyCount(aux.forwardPaper.observedDays, '일', presentationMode) : '미초기화', detail: '실주문 0건 전진 기록', tone: aux.forwardPaper.initialized ? 'active' : 'healthy' },
      { id: 'fp-chain', label: '해시체인', sublabel: aux.forwardPaper.hashChainValid === false ? '경보' : '무결성', detail: '위변조 감지 체인', tone: aux.forwardPaper.hashChainValid === false ? 'alert' : 'healthy' },
      { id: 'fp-corp', label: '기업행위 보류', sublabel: formatOntologyCount(aux.forwardPaper.corpActionPendingCount, '건', presentationMode), detail: '권리락·분할 자동 보류', tone: aux.forwardPaper.corpActionPendingCount > 0 ? 'warning' : 'healthy' },
    ],
  };

  return {
    activePlaneId,
    activePlaneLabel,
    armed,
    halted,
    unresolvedCount,
    executionBuyHaltLocked,
    lossLatchLocked,
    protectiveOnlyLatch,
    foreignOrderBuyBlocked,
    realtimePhase,
    activeStrategyCount: activeStrategies.length,
    totalStrategyCount: state.strategies.length,
    holdingCount: holdings.length,
    cashDisplay,
    equityDisplay,
    settlementCashDisplay,
    nextDayCashDisplay,
    pnlDisplay,
    nodeOverlays,
    liveSatellitesByNodeId,
    aux,
  };
}
