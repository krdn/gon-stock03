/**
 * `/ontology?lens=paper` 실시간 막힘 진단 엔진 (100% 프론트엔드 읽기 전용 · `/paper` SSOT 직접 재사용).
 *
 * - `src/components/paper-autopilot-helpers.ts`의 `evaluateArmBlocks`, `AUTOPILOT_PHASE_META`,
 *   `AUTOPILOT_WS_MODE_META`, `AUTOPILOT_HALT_GUIDANCE`, `AUTOPILOT_SOCKET_OWNER_LABELS`,
 *   `AUTOPILOT_EXECUTION_MODE_LABELS`, `summarizeAutopilotLimits`, `readAutopilotSnapshot`을 직접 재사용한다.
 * - `src/pages/paper-helpers.ts`의 `describeBlockingGates`, `describeAccountBalanceFreshness`,
 *   `summarizePaperRiskTodayOrders`, `buildSymbolNameMap`을 직접 재사용한다.
 * - Major 1: KIS 계좌 미조회/실패 상태에서 DEMO 자산·보유 종목을 절대 혼입하지 않는다.
 * - Major 2: `autopilot` 스냅샷 부재 시 `'미연결 · 확인 대기'`로 정직하게 표기하고 모든 `armBlocks` 사유를 일관 반영한다.
 * - Major 3: `socketOwner === 'morning'`과 `'manual'`을 엄격히 분리해 장전 보호 소켓에 수동 중지를 지시하지 않는다.
 * - Major 4: `DEFAULT_PAPER_MAX_QTY(5)`와 `minimumRun.maxQty` 최소값, `realtime.required` 차단을 `/paper`와 일치시킨다.
 * - PM-04 / Minor 5: 발표 모드에서 0건·보유 수·게이트 수까지 전수 마스킹한다.
 */
import { DEFAULT_PAPER_MAX_QTY } from '../../../shared/contracts';
import type { KisQuote, State } from '../../../shared/model';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  type PaperAutopilotSnapshot,
} from '../../../shared/paper-autopilot';
import {
  AUTOPILOT_EXECUTION_MODE_LABELS,
  AUTOPILOT_HALT_GUIDANCE,
  AUTOPILOT_PHASE_META,
  AUTOPILOT_SOCKET_OWNER_LABELS,
  AUTOPILOT_WS_MODE_META,
  evaluateArmBlocks,
  readAutopilotSnapshot,
  summarizeAutopilotLimits,
  type CockpitTone,
} from '../../components/paper-autopilot-helpers';
import {
  buildSymbolNameMap,
  describeAccountBalanceFreshness,
  describeBlockingGates,
  summarizePaperRiskTodayOrders,
} from '../../pages/paper-helpers';
import {
  formatOntologyCount,
  formatOntologyHoldingLabel,
  formatOntologyQty,
  formatOntologyRatio,
  formatOntologyStrategyLabel,
  formatOntologyWon,
  sanitizeOntologyText,
  type OntologyWorkbenchSlice,
} from '../liveAdapter';
import type {
  LiveAuxiliaryData,
  LiveHealthTone,
  PaperLiveDiagnosis,
  PaperSocketConflictView,
  PaperStepDiagnosis,
  PaperTripleSafetyLimits,
} from '../types';

/** 서버 독립 게이트만 `describeBlockingGates` SSOT로 추출하기 위한 중립 플레이스홀더 시세(실제 주문 폼 시세 대체 아님). */
const SERVER_GATE_PLACEHOLDER_QUOTE: KisQuote = {
  code: '005930',
  price: 1,
  change: 0,
  upper: 2,
  lower: 1,
  tickSize: 1,
  stopped: false,
  liquidation: false,
  volume: 0,
  sector: '',
  receivedAt: '',
};

const MANUAL_FORM_CHECK_NOTE =
  '시세·일봉 조회, 호가단위·입력 수량 한도 및 브라우저 전송 미확인(pending) 상태는 /paper 주문 폼에서 최종 확인됩니다.';

interface ResolvedNewBuyState {
  label: string;
  tone: LiveHealthTone;
  allowedNow: boolean;
}

/**
 * `PaperAutopilotPhase × PaperAutopilotWsMode` 전 상태를 완전 분기(Exhaustive Partition)해
 * 신규 자동 매수 가능 여부 라벨·톤·허용 플래그를 단일 진실 원천으로 계산한다.
 */
function resolvePaperNewBuyState(params: {
  available: boolean;
  autopilot: PaperAutopilotSnapshot | undefined;
  halted: boolean;
  unresolvedCount: number;
  executionBuyHaltLocked: boolean;
  foreignOrderBuyBlocked: boolean;
  lossLatchLocked: boolean;
  isPhaseHalted: boolean;
  baselineUnverified: boolean;
  protectiveOnlyLatch: boolean;
  phaseProtectiveOnly: boolean;
  isDefenseOnlyRest: boolean;
  ledgerBuySlotFull: boolean;
  ledgerBuyServerGate: boolean;
}): ResolvedNewBuyState {
  const {
    available,
    autopilot,
    halted,
    unresolvedCount,
    executionBuyHaltLocked,
    foreignOrderBuyBlocked,
    lossLatchLocked,
    isPhaseHalted,
    baselineUnverified,
    protectiveOnlyLatch,
    phaseProtectiveOnly,
    isDefenseOnlyRest,
    ledgerBuySlotFull,
    ledgerBuyServerGate,
  } = params;

  if (!available || !autopilot) {
    return { label: '신규 매수 확인 대기', tone: 'warning', allowedNow: false };
  }
  if (
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    isPhaseHalted
  ) {
    return { label: '신규 매수 차단 중', tone: 'alert', allowedNow: false };
  }
  if (baselineUnverified) {
    return { label: '신규 매수 보류 (기준 자산 미확인)', tone: 'warning', allowedNow: false };
  }
  if (protectiveOnlyLatch || phaseProtectiveOnly) {
    return { label: '신규 매수 보류 · 보호 전용', tone: 'warning', allowedNow: false };
  }
  if (isDefenseOnlyRest) {
    return { label: '신규 매수 보류 · 방어 전용 REST', tone: 'warning', allowedNow: false };
  }
  if (ledgerBuySlotFull) {
    return { label: '원장 매수 슬롯 상한 도달', tone: 'alert', allowedNow: false };
  }
  if (ledgerBuyServerGate) {
    return {
      label: '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)',
      tone: 'warning',
      allowedNow: false,
    };
  }
  if (autopilot.phase === 'restricted_disabled') {
    return { label: '전용 계약 우선 (자율 매수 비활성)', tone: 'healthy', allowedNow: false };
  }
  if (!autopilot.armed || autopilot.phase === 'disarmed') {
    return { label: '자율 비가동 대기 (매수 차단 없음)', tone: 'healthy', allowedNow: false };
  }
  if (autopilot.policy.executionMode === 'shadow') {
    if (autopilot.phase === 'post_close_done') {
      return { label: '장후 마감 완료 (가상 관찰 종료)', tone: 'healthy', allowedNow: false };
    }
    return { label: '가상 관찰 전용 (모의 발주 안 함)', tone: 'healthy', allowedNow: false };
  }

  // `executionMode === 'live_paper'` && `armed === true`: 잔여 `PaperAutopilotPhase` 7종 완전 분기
  const phase = autopilot.phase;
  switch (phase) {
    case 'live_ws':
      if (autopilot.wsMode === 'live_ws') {
        return { label: '신규 자동 매수 허용 (한도 내)', tone: 'active', allowedNow: true };
      }
      if (autopilot.wsMode === 'connecting') {
        return {
          label: '실시간 구독·초기 대조 중 (연결 완료 후 매수)',
          tone: 'warning',
          allowedNow: false,
        };
      }
      return {
        label: '신규 매수 대기 (장중 실시간 WS 활성 필요)',
        tone: 'warning',
        allowedNow: false,
      };
    case 'pre_open_ready':
      return {
        label: '개장 전 대기 (장중 실시간 WS 진입 후 매수)',
        tone: 'warning',
        allowedNow: false,
      };
    case 'arming':
      return {
        label: '실시간 구독·초기 대조 중 (연결 완료 후 매수)',
        tone: 'warning',
        allowedNow: false,
      };
    case 'post_close_done':
      return {
        label: '장후 마감 완료 (금일 신규 매수 종료)',
        tone: 'healthy',
        allowedNow: false,
      };
    case 'defense_only_rest':
    case 'protective_only':
    case 'halted':
      return {
        label: '신규 매수 대기 (장중 실시간 WS 활성 필요)',
        tone: 'warning',
        allowedNow: false,
      };
    default: {
      const _exhaustive: never = phase;
      void _exhaustive;
      return {
        label: '신규 매수 대기 (장중 실시간 WS 활성 필요)',
        tone: 'warning',
        allowedNow: false,
      };
    }
  }
}

function mapCockpitTone(tone: CockpitTone): LiveHealthTone {
  if (tone === 'ok') return 'active';
  if (tone === 'warn') return 'warning';
  if (tone === 'danger') return 'alert';
  return 'healthy';
}

function normalizeAnchorHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  if (href.startsWith('#')) return `/paper${href}`;
  return href;
}

/** `/paper` SSOT 순수 헬퍼를 조합해 초보자용 실시간 막힘 진단 모델을 파생한다. */
export function derivePaperLiveDiagnosis(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  presentationMode: boolean,
): PaperLiveDiagnosis {
  const { state, connection, available } = slice;
  const rawAutopilot = slice.autopilot ?? readAutopilotSnapshot(state);
  // Minor 1: 오프라인(!available) 최상단 가드 — 직전 캐시 스냅샷(lossLatch/halted 등)이 오프라인 화면에 잔존하지 않도록 차단
  const autopilot = available ? rawAutopilot : undefined;
  const hasAutopilotSnapshot = Boolean(autopilot);
  const paperRisk = available ? slice.paperRisk : undefined;
  const realtime = available ? slice.realtime : undefined;
  const stateExt = state as State & {
    executionBuyHalt?: { locked?: boolean };
    foreignOrderBuyBlocked?: boolean;
    protectiveOnlyLatch?: boolean;
  };

  const ledgerStatus: 'idle' | 'ready' | 'error' =
    aux.ledger.status ?? (aux.ledger.available ? 'ready' : aux.fetchedAt ? 'error' : 'idle');

  const unresolvedCount = available
    ? (paperRisk?.unresolvedCount ??
      (ledgerStatus === 'ready' ? aux.ledger.sending + aux.ledger.unknown : 0))
    : 0;
  const executionBuyHaltLocked =
    available && (slice.executionBuyHaltLocked ?? stateExt.executionBuyHalt?.locked === true);
  const foreignOrderBuyBlocked =
    available && (slice.foreignOrderBuyBlocked ?? stateExt.foreignOrderBuyBlocked === true);
  const protectiveOnlyLatch =
    available &&
    (slice.protectiveOnlyLatch ?? (stateExt.protectiveOnlyLatch === true || autopilot?.protectiveOnlyLatch === true));
  const lossLatchLocked = available && autopilot?.lossLatch.locked === true;
  const halted = available && state.risk.halted === true;
  const baselineUnverified = available && autopilot?.baselineUnverified === true;
  const phaseProtectiveOnly = available && autopilot?.phase === 'protective_only';
  const wsModeRaw = autopilot?.wsMode as string | undefined;
  const isDefenseRestWsMode =
    available && (wsModeRaw === 'defense_only_rest' || wsModeRaw === 'rest_fallback');
  const phaseDefenseOnlyRest = available && (autopilot?.phase === 'defense_only_rest' || isDefenseRestWsMode);
  const lastHaltReason = available ? (autopilot?.haltReason ?? null) : null;
  const isPhaseHalted = available && autopilot?.phase === 'halted';
  const activeAuthOrReconcileHalt =
    isPhaseHalted && (lastHaltReason === 'auth_failed' || lastHaltReason === 'reconcile_failed');

  // 서버 effectiveLimits.ledgerBuyAllowed는 당일 전송 완료 전체 원장 주문(!notSent) 950건 상한(보호청산 예비 슬롯 보존)과
  // 기타 차단·보류 플래그가 AND 결합되므로 구체 원인을 먼저 판정하고, 원장 슬롯 상한은 ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP일 때만 분류한다.
  const ledgerOrderCount = autopilot?.effectiveLimits.ledgerOrderCount ?? 0;
  const ledgerBuyFlagFalse = available && autopilot?.effectiveLimits.ledgerBuyAllowed === false;
  const hasSpecificBuyBlockOrDefer =
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    isPhaseHalted ||
    baselineUnverified ||
    protectiveOnlyLatch ||
    phaseProtectiveOnly ||
    phaseDefenseOnlyRest;
  const ledgerBuySlotFull = ledgerBuyFlagFalse && ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP;
  const ledgerBuyServerGate = ledgerBuyFlagFalse && !ledgerBuySlotFull && !hasSpecificBuyBlockOrDefer;

  const newBuyBlocked =
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    isPhaseHalted ||
    ledgerBuySlotFull;
  const newBuyDeferred =
    !newBuyBlocked &&
    (baselineUnverified || protectiveOnlyLatch || phaseProtectiveOnly || phaseDefenseOnlyRest || ledgerBuyServerGate);

  const newBuyState = resolvePaperNewBuyState({
    available,
    autopilot,
    halted,
    unresolvedCount,
    executionBuyHaltLocked,
    foreignOrderBuyBlocked,
    lossLatchLocked,
    isPhaseHalted,
    baselineUnverified,
    protectiveOnlyLatch,
    phaseProtectiveOnly,
    isDefenseOnlyRest: phaseDefenseOnlyRest,
    ledgerBuySlotFull,
    ledgerBuyServerGate,
  });

  // ── 1단계 SSOT: KIS 전용 잔고 상태 (DEMO 자산·보유 혼입 0건) ──
  const accountFreshness = describeAccountBalanceFreshness(available, connection, autopilot);
  const accountState: PaperLiveDiagnosis['accountState'] = !available
    ? 'offline'
    : connection.balance
      ? 'queried'
      : connection.failure || connection.status.phase === 'error'
        ? 'failed'
        : 'unqueried';
  const accountBalanceUnqueried = accountState === 'unqueried';
  const paperOrdersUnqueried = !paperRisk || paperRisk.orders == null;
  const hasKisCredentials = autopilot ? autopilot.session.hasKisCredentials : connection.configured;
  const accountFreshnessTone: LiveHealthTone =
    accountState === 'failed'
      ? 'alert'
      : accountState === 'offline'
        ? 'warning'
        : mapCockpitTone(accountFreshness.hudTone);
  const accountFreshnessLabel =
    accountState === 'offline'
      ? '서버 확인 대기'
      : accountState === 'failed'
        ? '조회 실패'
        : accountState === 'unqueried'
          ? '수동 조회 전'
          : sanitizeOntologyText(accountFreshness.hudFreshLabel, '전체 성공값');

  const hudEquityDisplay = presentationMode
    ? '••••'
    : accountState === 'queried'
      ? formatOntologyWon(connection.balance?.totalEquity, false)
      : accountState === 'failed'
        ? '조회 실패'
        : accountState === 'offline'
          ? '확인 대기'
          : '수동 조회 전';
  const hudCashDisplay = presentationMode
    ? '••••'
    : accountState === 'queried'
      ? formatOntologyWon(connection.balance?.cash, false)
      : accountState === 'failed'
        ? '조회 실패'
        : accountState === 'offline'
          ? '확인 대기'
          : '수동 조회 전';

  // ── 2단계 SSOT: 전역 · 자율 실효(스냅샷 없으면 미연결·확인 대기) · 수동 수량 한도(원장 실패/1회 승인 미확인 구분) ──
  const apLimits = summarizeAutopilotLimits(autopilot);
  const manualLimit = state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY;
  const hasMinimumRun = Boolean(aux.ledger.hasMinimumRun || aux.tradingSettings.hasActiveOnceContract);
  const resolvedApprovalMaxQty = aux.ledger.minimumRunMaxQty ?? aux.tradingSettings.onceMaxQty ?? null;
  const manualLimitConfirmed =
    ledgerStatus === 'ready' && (!hasMinimumRun || resolvedApprovalMaxQty !== null);
  const fallbackEffectiveLimit =
    hasMinimumRun && resolvedApprovalMaxQty !== null
      ? Math.min(manualLimit, resolvedApprovalMaxQty)
      : manualLimit;
  const manualMaxQtyRaw = manualLimitConfirmed
    ? fallbackEffectiveLimit
    : hasMinimumRun && resolvedApprovalMaxQty !== null
      ? fallbackEffectiveLimit
      : null;
  const manualMaxQty = manualLimitConfirmed
    ? formatOntologyQty(fallbackEffectiveLimit, presentationMode)
    : hasMinimumRun && resolvedApprovalMaxQty !== null
      ? `확인 대기 (원장 조회 필요 · 계약 상한 ${formatOntologyQty(resolvedApprovalMaxQty, presentationMode)} · 수동 설정 ${formatOntologyQty(manualLimit, presentationMode)})`
      : `확인 대기 (원장 조회 필요 · 수동 설정 ${formatOntologyQty(manualLimit, presentationMode)})`;

  const executionModeLabel = autopilot
    ? AUTOPILOT_EXECUTION_MODE_LABELS[autopilot.policy.executionMode]
    : '미연결 · 확인 대기';

  const tripleLimits: PaperTripleSafetyLimits = {
    globalMaxOrder: formatOntologyWon(state.risk.maxOrder, presentationMode),
    globalMaxPosition: formatOntologyWon(state.risk.maxPosition, presentationMode),
    globalDailyLoss: formatOntologyWon(state.risk.dailyLoss, presentationMode),
    autopilotMaxOrder: presentationMode
      ? '••••'
      : apLimits
        ? formatOntologyWon(apLimits.effectiveMaxOrderAmount, false)
        : '미연결 · 확인 대기',
    autopilotMaxPosition: presentationMode
      ? '••••'
      : apLimits
        ? formatOntologyWon(apLimits.effectiveMaxPositionAmount, false)
        : '미연결 · 확인 대기',
    autopilotDailyLoss: presentationMode
      ? '••••'
      : apLimits
        ? formatOntologyWon(apLimits.effectiveDailyLossLimit, false)
        : '미연결 · 확인 대기',
    autopilotExecutionModeLabel: presentationMode ? '운용 모드 비공개' : executionModeLabel,
    manualMaxQty,
    manualMaxQtyRaw,
    manualLimitConfirmed,
    hasMinimumRun,
    cancelProbeEnabled: Boolean(aux.tradingSettings.cancelProbeEnabled),
    hasCancelCandidate: Boolean(aux.ledger.hasCancelCandidate),
  };

  // ── 3단계 SSOT: 자율 가동 차단 사유(evaluateArmBlocks) + 소켓 충돌 + 수동 서버 독립 게이트 ──
  const phaseMeta = !available
    ? { label: '확인 대기', tone: 'neutral' as CockpitTone }
    : autopilot
      ? AUTOPILOT_PHASE_META[autopilot.phase]
      : { label: '미연결 · 확인 대기', tone: 'neutral' as CockpitTone };
  const wsModeMeta = !available
    ? { label: '확인 대기', tone: 'neutral' as CockpitTone }
    : autopilot
      ? (AUTOPILOT_WS_MODE_META[autopilot.wsMode] ?? {
          label: '방어 전용 REST 폴백',
          tone: 'warn' as CockpitTone,
        })
      : { label: '미연결 · 확인 대기', tone: 'neutral' as CockpitTone };

  const rawArmBlocks = !available
    ? [{ id: 'offline', reason: '로컬 서버 최신 상태가 확인되지 않아 가동할 수 없습니다.' }]
    : autopilot
      ? evaluateArmBlocks({
          available,
          state,
          autopilot,
          paperRisk,
          localUnresolvedCount: ledgerStatus === 'ready' ? aux.ledger.sending + aux.ledger.unknown : 0,
        })
      : [
          {
            id: 'autopilot-unavailable',
            reason: '자율 모의매매 스냅샷이 수신되지 않아(미연결 · 확인 대기) 가동 가능 여부를 확인할 수 없습니다.',
            actionLabel: '자율 모의매매(#paper-autopilot) 확인',
            actionHref: '/paper#paper-autopilot',
          },
          ...(halted
            ? [
                {
                  id: 'risk-halted',
                  reason: '전역 긴급정지가 활성화되어 자율 모의매매 가동이 차단되었습니다.',
                  actionLabel: '위험 관리(/risk)에서 해제',
                  actionHref: '/risk',
                },
              ]
            : []),
          ...(unresolvedCount > 0
            ? [
                {
                  id: 'unresolved-orders',
                  reason: `미확정(응답 불명·전송 중) 주문 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}이 남아 있어 가동할 수 없습니다. 재주문하지 말고 원장에서 행 상태별 복구를 확인하세요.`,
                  actionLabel: '앱 주문 원장(#paper-ledger) 확인',
                  actionHref: '/paper#paper-ledger',
                },
              ]
            : []),
          ...(!hasKisCredentials
            ? [
                {
                  id: 'no-credentials',
                  reason: 'KIS 모의 계좌 자격증명이 설정되지 않아 가동할 수 없습니다.',
                  actionLabel: '연결·설정으로 이동',
                  actionHref: '/settings',
                },
              ]
            : []),
        ];

  const armBlocks = rawArmBlocks.map(block => ({
    id: block.id,
    reason:
      block.id === 'unresolved-orders'
        ? presentationMode
          ? '미확정(응답 불명·전송 중) 주문 ••건이 남아 있어 가동할 수 없습니다. 재주문하지 말고 원장에서 행 상태별 복구를 확인하세요.'
          : `미확정(응답 불명·전송 중) 주문 ${unresolvedCount}건이 남아 있어 가동할 수 없습니다. 재주문하지 말고 #paper-ledger에서 행 상태별 복구(전송 중 대기 / 불명 복구 조회 / 수동 종결 복구)를 확인하세요.`
        : sanitizeOntologyText(block.reason, '가동 조건 확인 필요'),
    actionLabel: block.id === 'unresolved-orders' ? '행 상태별 복구(#paper-ledger) 확인' : block.actionLabel,
    actionHref: normalizeAnchorHref(block.actionHref),
  }));

  // 수동 단건 실시간(#paper-realtime) vs 장전·이월 보호(morning) vs 자율매매(autopilot) 소켓 분리
  const morningOccupied = autopilot?.session.socketOwner === 'morning' || armBlocks.some(b => b.id === 'socket-morning');
  const realtimeManualOccupied =
    !morningOccupied &&
    (autopilot?.session.socketOwner === 'manual' ||
      armBlocks.some(b => b.id === 'socket-manual') ||
      (realtime?.phase !== undefined &&
        realtime.phase !== 'stopped' &&
        !autopilot?.session.wsOwned));
  const socketOwner: PaperSocketConflictView['owner'] = morningOccupied
    ? 'morning'
    : realtimeManualOccupied
      ? 'manual'
      : autopilot?.session.socketOwner === 'autopilot'
        ? 'autopilot'
        : 'none';
  const ownerLabel =
    socketOwner === 'none'
      ? '비어 있음 (충돌 없음)'
      : AUTOPILOT_SOCKET_OWNER_LABELS[socketOwner];

  const socketConflict: PaperSocketConflictView =
    socketOwner === 'manual'
      ? {
          conflictActive: true,
          owner: 'manual',
          ownerLabel,
          hudPillText: '소켓 충돌(socket-manual)',
          badgeText: '충돌 감지! 수동 실시간 점유 중 (socket-manual)',
          explanation:
            '지금 #paper-realtime 수동 실시간이 소켓을 점유하고 있어 자동 자율매매 가동이 차단(socket-manual)됩니다. 수동 실시간 수신을 중지한 뒤 자율매매를 가동하세요.',
          actionLabel: '실시간 대조(#paper-realtime)에서 중지',
          actionHref: '/paper#paper-realtime',
        }
      : socketOwner === 'morning'
        ? {
            conflictActive: true,
            owner: 'morning',
            ownerLabel,
            hudPillText: '장전 보호 소켓 점유(socket-morning)',
            badgeText: '주의 · 장전·이월 보호 감시 소켓 점유 중 (socket-morning)',
            explanation:
              '장전·이월 운용이 실시간 소켓을 사용 중입니다. 당일 승인된 장전 계획이 있으면 기존 보호 감시를 임의로 중지하지 말고 유지한 채 장 마감(폐장 + 10분) 이후에 자율매매를 가동하세요.',
            actionLabel: '장전 운용 계획 확인',
            actionHref: '/portfolio?environment=kis-paper',
          }
        : {
            conflictActive: false,
            owner: socketOwner,
            ownerLabel,
            hudPillText: `소켓: ${ownerLabel}`,
            badgeText:
              socketOwner === 'autopilot'
                ? '자율매매 실시간 점유 중 · 수동 실시간 동시 사용 금지'
                : '충돌 주의 규칙 · 수동 실시간 ON 시 자동매매 차단(socket-manual)',
            explanation:
              'KIS 모의 실시간 소켓은 한 번에 한 곳만 사용합니다. #paper-realtime 수동 실시간을 켜 두면 #paper-autopilot 자동 가동이 socket-manual로 막히니, 자동매매 전엔 수동 실시간을 꼭 꺼 두세요.',
            actionLabel:
              socketOwner === 'autopilot'
                ? '자율 관제판(#paper-autopilot) 보기'
                : '실시간 대조(#paper-realtime) 확인',
            actionHref: socketOwner === 'autopilot' ? '/paper#paper-autopilot' : '/paper#paper-realtime',
          };

  // 수동 모의주문 서버 독립 차단 게이트 (m3: 서버 sending은 unknown/unresolvedCount에서 단일 집계, 로컬 sessionStorage pending 중복 합산 금지)
  const manualRealtimeBlocked = Boolean(
    realtime?.required && (!realtime.ordersAllowed || !realtime.fresh),
  );
  const ledgerGateState: 'loading' | 'ready' | 'error' =
    ledgerStatus === 'error' ? 'error' : ledgerStatus === 'idle' ? 'loading' : 'ready';
  const manualBlockingGates = describeBlockingGates({
    available,
    storageError: false,
    ledger: ledgerGateState,
    halted,
    hasPending: false,
    unknown: unresolvedCount > 0,
    realtimeBlocked: manualRealtimeBlocked,
    realtimeMismatch: false,
    realtimeCode: presentationMode ? null : (realtime?.code ?? null),
    checkedCode: presentationMode ? '005930' : (realtime?.code ?? '005930'),
    overLimit: false,
    effectiveLimit: fallbackEffectiveLimit,
    quote: SERVER_GATE_PLACEHOLDER_QUOTE,
    code: SERVER_GATE_PLACEHOLDER_QUOTE.code,
    busy: false,
  });

  // ── 4단계 SSOT: KIS 전용 당일 주문 · 앱 원장(조회 실패/대기 구분) · KIS 전용 보유 잔고 ──
  const symbolNameByCode = buildSymbolNameMap({
    positions: autopilot?.positions,
    balancePositions: connection.balance?.positions,
    candidates: autopilot?.signalBook?.candidates,
    instruments: state.instruments,
  });
  const todayOrders = summarizePaperRiskTodayOrders(paperRisk, symbolNameByCode);
  const todayOrdersSummaryLabel = paperOrdersUnqueried
    ? '수동 조회 전 (계좌·주문 조회 필요)'
    : presentationMode
      ? '당일 브로커 주문 ••건 (발표 마스킹)'
      : todayOrders.hasOrders
        ? todayOrders.summaryLabel
        : '당일 브로커 주문 0건';

  const ledgerSummaryLabel =
    ledgerStatus === 'error'
      ? '앱 원장 조회 실패 (확인 필요)'
      : ledgerStatus === 'idle'
        ? '앱 원장 확인 대기'
        : presentationMode
          ? '앱 원장 ••건 (체결 •• · 미확정 ••)'
          : `앱 원장 총 ${aux.ledger.total}건 (체결 ${aux.ledger.filled} · 접수 ${aux.ledger.accepted} · 미확정 ${aux.ledger.sending + aux.ledger.unknown})`;

  // Major 1: KIS 모의계좌 보유만 사용(미조회 시 DEMO state.positions 절대 혼입 금지)
  const kisPositions = connection.balance?.positions ?? [];
  const holdingPreviews =
    accountState !== 'queried'
      ? []
      : presentationMode
        ? kisPositions.length > 0
          ? [{ label: '보유 종목 #1', qtyText: '••주' }]
          : []
        : kisPositions.slice(0, 4).map((pos, idx) => ({
            label: formatOntologyHoldingLabel(pos.name, idx, false),
            qtyText: formatOntologyQty(pos.qty, false),
          }));

  const holdingsSummaryLabel =
    accountState === 'offline'
      ? 'KIS 계좌 확인 대기 (서버 미연결)'
      : accountState === 'failed'
        ? 'KIS 계좌 조회 실패 (/paper에서 계좌·주문 조회 재시도)'
        : accountState === 'unqueried'
          ? 'KIS 계좌 수동 조회 전 (DEMO 자산과 분리됨)'
          : presentationMode
            ? 'KIS 보유 ••종목 · 예수금 ••••'
            : `KIS 보유 ${kisPositions.length}종목 · 예수금 ${formatOntologyWon(connection.balance?.cash, false)}`;

  const activeStrategyCount = state.strategies.filter(s => s.active).length;
  const strategyPreviewLabel = presentationMode
    ? state.strategies.length > 0
      ? `••/••개 · ${formatOntologyStrategyLabel(state.strategies[0].name, 0, true)}`
      : '등록 전략 ••개'
    : state.strategies.length > 0
      ? `${formatOntologyRatio(activeStrategyCount, state.strategies.length, false, '개')} · ${formatOntologyStrategyLabel(state.strategies[0].name, 0, false)}`
      : '등록 전략 0개';

  // ── 5단계 SSOT: 순수 5종 자동 정지 사유(오프라인 최상단 가드 · 현재 활성 vs 직전 정지 이력) + 별도 매수 차단·보류 래치 ──
  const haltGuidanceItems: PaperLiveDiagnosis['haltGuidanceItems'] = (
    ['risk_halted', 'unknown_order', 'calendar_stale', 'reconcile_failed', 'auth_failed'] as const
  ).map(reasonKey => {
    const meta = AUTOPILOT_HALT_GUIDANCE[reasonKey];
    const requiresAutopilot =
      reasonKey === 'calendar_stale' || reasonKey === 'reconcile_failed' || reasonKey === 'auth_failed';
    const isPending = !available || (requiresAutopilot && !hasAutopilotSnapshot);
    const active =
      !isPending &&
      ((reasonKey === 'risk_halted' && halted) ||
        (reasonKey === 'unknown_order' && unresolvedCount > 0) ||
        (reasonKey === 'calendar_stale' && autopilot?.calendarFresh === false) ||
        (reasonKey === 'reconcile_failed' && isPhaseHalted && lastHaltReason === 'reconcile_failed') ||
        (reasonKey === 'auth_failed' && isPhaseHalted && lastHaltReason === 'auth_failed'));
    const isLastHistory = !isPending && !active && lastHaltReason === reasonKey;
    const status: 'active' | 'history' | 'monitoring' | 'pending' = isPending
      ? 'pending'
      : active
        ? 'active'
        : isLastHistory
          ? 'history'
          : 'monitoring';
    return {
      id: reasonKey,
      title: meta.title,
      description: meta.description,
      active,
      isLastHistory,
      status,
      actionLabel: reasonKey === 'unknown_order' ? '행 상태별 복구(#paper-ledger) 확인' : meta.actionLabel,
      actionHref: normalizeAnchorHref(meta.actionHref) ?? '/paper#paper-autopilot',
    };
  });

  const autopilotLatchPending = !available || !hasAutopilotSnapshot;
  const stateLatchPending = !available;
  const baselineOrProtectiveActive =
    !stateLatchPending && (baselineUnverified || protectiveOnlyLatch || phaseProtectiveOnly || phaseDefenseOnlyRest);
  const baselineOrProtectivePending = !baselineOrProtectiveActive && autopilotLatchPending;
  const ledgerGateActive = !autopilotLatchPending && (ledgerBuySlotFull || ledgerBuyServerGate);

  const buyBlockLatches: PaperLiveDiagnosis['buyBlockLatches'] = [
    {
      id: 'loss_latch',
      title: '일일 손실 한도 도달 (lossLatch)',
      description:
        '당일 평가손실이 실효 일일 손실 한도에 도달하면 추가 신규 매수가 자동 잠깁니다(기존 보유분 가격 변동은 별도 관리).',
      active: !autopilotLatchPending && lossLatchLocked,
      status: autopilotLatchPending ? 'pending' : lossLatchLocked ? 'active' : 'ok',
      tone: autopilotLatchPending ? 'warning' : lossLatchLocked ? 'alert' : 'healthy',
    },
    {
      id: 'execution_buy_halt',
      title: '체결 이상 매수 정지 (executionBuyHalt)',
      description: '미확인 체결 이상이 감지되면 원장 확인이 끝날 때까지 신규 매수가 자동 차단됩니다.',
      active: !stateLatchPending && executionBuyHaltLocked,
      status: stateLatchPending ? 'pending' : executionBuyHaltLocked ? 'active' : 'ok',
      tone: stateLatchPending ? 'warning' : executionBuyHaltLocked ? 'alert' : 'healthy',
    },
    {
      id: 'foreign_order_buy_blocked',
      title: '외부 주문 감지 매수 차단 (foreignOrderBuyBlocked)',
      description: '앱 밖에서 발생한 주문이 감지되면 원장 불일치를 막기 위해 신규 매수가 차단됩니다.',
      active: !stateLatchPending && foreignOrderBuyBlocked,
      status: stateLatchPending ? 'pending' : foreignOrderBuyBlocked ? 'active' : 'ok',
      tone: stateLatchPending ? 'warning' : foreignOrderBuyBlocked ? 'warning' : 'healthy',
    },
    {
      id: 'ledger_buy_limit',
      title: ledgerBuySlotFull
        ? `원장 매수 슬롯 상한 도달 (전체 주문 ${AUTOPILOT_LEDGER_BUY_CAP}건)`
        : ledgerBuyServerGate
          ? '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)'
          : `원장 전체 주문 ${AUTOPILOT_LEDGER_BUY_CAP}건 상한 · 서버 매수 보류 게이트`,
      description: ledgerBuySlotFull
        ? `당일 전송 완료 전체 원장 주문(!notSent)이 ${AUTOPILOT_LEDGER_BUY_CAP}건 상한에 도달해 보호청산 예비 슬롯을 보존하고자 신규 매수를 중단했습니다.`
        : ledgerBuyServerGate
          ? `당일 전송 완료 전체 원장 주문은 ${AUTOPILOT_LEDGER_BUY_CAP}건 상한 미만이지만 서킷브레이커·유예 구간·읽기 잠금 등 서버 보류 게이트로 신규 매수가 보류 중입니다.`
          : `당일 전송 완료 전체 원장 주문(!notSent) ${AUTOPILOT_LEDGER_BUY_CAP}건 상한(보호청산 예비 슬롯 보존) 도달 또는 서킷브레이커·유예 구간 등 서버 보류 게이트 작동 시 신규 매수를 중단합니다.`,
      active: ledgerGateActive,
      status: autopilotLatchPending ? 'pending' : ledgerGateActive ? 'active' : 'ok',
      tone: autopilotLatchPending
        ? 'warning'
        : ledgerBuySlotFull
          ? 'alert'
          : ledgerBuyServerGate
            ? 'warning'
            : 'healthy',
    },
    {
      id: 'baseline_or_protective',
      title: '기준 자산 미확인 · 보호 전용 보류',
      description:
        '개장·전일 기준자산 미검증(baselineUnverified) 또는 방어·보호 전용 단계(protective_only / defense_only_rest)에서는 신규 매수가 보류됩니다.',
      active: baselineOrProtectiveActive,
      status: baselineOrProtectiveActive ? 'active' : baselineOrProtectivePending ? 'pending' : 'ok',
      tone: baselineOrProtectiveActive || baselineOrProtectivePending ? 'warning' : 'healthy',
    },
  ];

  const activeLatchBadges: { label: string; tone: LiveHealthTone }[] = [];
  if (!available) {
    activeLatchBadges.push({ label: '서버 오프라인 · 확인 대기', tone: 'warning' });
  } else {
    if (halted) activeLatchBadges.push({ label: '전역 긴급정지 ON', tone: 'alert' });
    if (unresolvedCount > 0) {
      activeLatchBadges.push({
        label: `미확정 주문 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`,
        tone: 'alert',
      });
    }
    if (activeAuthOrReconcileHalt && lastHaltReason) {
      activeLatchBadges.push({
        label: `${AUTOPILOT_HALT_GUIDANCE[lastHaltReason].title} (${lastHaltReason})`,
        tone: 'alert',
      });
    }
    if (executionBuyHaltLocked) {
      activeLatchBadges.push({ label: '체결 이상 매수 정지 (executionBuyHalt)', tone: 'alert' });
    }
    if (foreignOrderBuyBlocked) {
      activeLatchBadges.push({ label: '외부 주문 감지 매수 차단 (foreignOrderBuyBlocked)', tone: 'warning' });
    }
    if (lossLatchLocked) activeLatchBadges.push({ label: '일일 손실 한도 래치 ON', tone: 'alert' });
    if (autopilot?.calendarFresh === false) {
      activeLatchBadges.push({ label: 'KRX 거래일 달력 만료 (가동 차단)', tone: 'alert' });
    }
    if (baselineUnverified) {
      activeLatchBadges.push({ label: '신규 매수 보류 (기준 자산 미확인)', tone: 'warning' });
    }
    if (protectiveOnlyLatch || phaseProtectiveOnly) {
      activeLatchBadges.push({ label: '신규 매수 보류 · 보호 전용', tone: 'warning' });
    } else if (phaseDefenseOnlyRest) {
      activeLatchBadges.push({ label: '신규 매수 보류 · 방어 전용 REST', tone: 'warning' });
    }
    if (ledgerBuySlotFull) {
      activeLatchBadges.push({ label: '원장 매수 슬롯 상한 도달', tone: 'alert' });
    } else if (ledgerBuyServerGate) {
      activeLatchBadges.push({ label: '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)', tone: 'warning' });
    }
    if (activeLatchBadges.length === 0) {
      if (!hasAutopilotSnapshot) {
        activeLatchBadges.push({ label: '안전 정지·래치 확인 대기', tone: 'warning' });
      } else if (lastHaltReason) {
        activeLatchBadges.push({
          label: `현재 활성 차단 없음 (직전 정지 이력: ${AUTOPILOT_HALT_GUIDANCE[lastHaltReason].title})`,
          tone: 'healthy',
        });
      } else {
        activeLatchBadges.push({ label: '현재 활성 정지·매수 차단 없음', tone: 'active' });
      }
    }
  }

  // ── 가동 가능 여부와 신규 자동 매수 가능 여부 분리 표기 (Major 2 · R2/R3/R4 M1 · m2) ──
  const armStatusLabel = !available
    ? '확인 대기 (서버 오프라인)'
    : !hasAutopilotSnapshot
      ? '가동 확인 대기 (스냅샷 미연결)'
      : autopilot?.armed
        ? presentationMode
          ? '자율 가동 중 (비공개)'
          : `자율 가동 중 (${phaseMeta.label})`
        : armBlocks.length > 0
          ? `가동 차단 (${formatOntologyCount(armBlocks.length, '건', presentationMode)})`
          : presentationMode
            ? '가동 가능 (건수 비공개)'
            : '가동 가능 (차단 0건)';

  const newBuyStatusLabel = newBuyState.label;

  // ── 최상단 실시간 막힘 진단 헤드라인 (모든 armBlocks 사유 일관 반영 · Major 2/3) ──
  const primaryArmBlock = armBlocks[0] ?? null;
  let headlineTone: LiveHealthTone = 'active';
  let headlineBadge = '가동 준비 가능';
  let headlineNow =
    '서버 기준 가동 차단 사유가 없고 안전 가드가 정상 대기 중입니다. 아래 1~5단계 순서대로 시작하거나 4D 가상 상황으로 연습해 보세요.';
  let headlineNextLabel = '자율 모의매매(#paper-autopilot) 열기';
  let headlineNextHref = '/paper#paper-autopilot';

  if (!available) {
    headlineTone = 'alert';
    headlineBadge = '서버 확인 필요';
    headlineNow = '로컬 서버 연결이 확인되지 않아 모의매매 조회·주문이 일시 잠겨 있습니다.';
    headlineNextLabel = '연결·설정(/settings) 확인';
    headlineNextHref = '/settings';
  } else if (unresolvedCount > 0) {
    headlineTone = 'alert';
    headlineBadge = '미확정 주문 복구 우선';
    headlineNow = `미확정(전송 중·응답 불명) 주문 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}이 남아 신규 주문과 자동 가동이 잠겨 있습니다. 재주문하지 말고 #paper-ledger에서 행 상태별 복구(전송 중 대기 / 불명 복구 조회 / 수동 종결 복구)를 확인하세요.`;
    headlineNextLabel = '행 상태별 복구(#paper-ledger) 이동';
    headlineNextHref = '/paper#paper-ledger';
  } else if (activeAuthOrReconcileHalt && lastHaltReason) {
    const haltMeta = AUTOPILOT_HALT_GUIDANCE[lastHaltReason];
    headlineTone = 'alert';
    headlineBadge = `${haltMeta.title} (강제 정지)`;
    headlineNow = haltMeta.description;
    headlineNextLabel = haltMeta.actionLabel;
    headlineNextHref = normalizeAnchorHref(haltMeta.actionHref) ?? '/paper#paper-autopilot';
  } else if (halted || executionBuyHaltLocked || lossLatchLocked) {
    headlineTone = 'alert';
    headlineBadge = halted
      ? '전역 긴급정지 작동 중'
      : '신규 매수 차단 래치 작동 중';
    headlineNow = halted
      ? '전역 긴급정지가 켜져 있어 자동 가동과 신규 모의 주문이 모두 차단되었습니다.'
      : executionBuyHaltLocked
        ? '체결 이상 감지(executionBuyHalt)로 신규 매수가 자동 잠겨 있습니다(기존 보유분 관리는 별도 확인).'
        : '당일 손실 한도 도달(lossLatch)로 신규 매수가 자동 차단되었습니다(기존 보유분 가격 변동은 별도 관리).';
    headlineNextLabel = halted ? '위험 관리(/risk) 확인' : '정지 안내(#paper-autopilot) 확인';
    headlineNextHref = halted ? '/risk' : '/paper#paper-autopilot';
  } else if (!hasAutopilotSnapshot) {
    headlineTone = 'warning';
    headlineBadge = '자율 스냅샷 미연결 · 확인 대기';
    headlineNow =
      '자율 모의매매 스냅샷을 아직 수신하지 못해(미연결 · 확인 대기) 가동 가능 여부와 자율 실효 한도를 확정할 수 없습니다. /paper에서 서버 상태를 확인하세요.';
    headlineNextLabel = '자율 모의매매(#paper-autopilot) 확인';
    headlineNextHref = '/paper#paper-autopilot';
  } else if (primaryArmBlock) {
    const blockById = new Map(armBlocks.map(b => [b.id, b]));
    if (blockById.has('socket-manual')) {
      headlineTone = 'warning';
      headlineBadge = '소켓 충돌 감지 (socket-manual)';
      headlineNow = socketConflict.explanation;
      headlineNextLabel = socketConflict.actionLabel;
      headlineNextHref = socketConflict.actionHref;
    } else if (blockById.has('socket-morning')) {
      headlineTone = 'warning';
      headlineBadge = '장전 보호 소켓 점유 중 (socket-morning)';
      headlineNow = socketConflict.explanation;
      headlineNextLabel = socketConflict.actionLabel;
      headlineNextHref = socketConflict.actionHref;
    } else if (blockById.has('calendar-stale')) {
      const cal = blockById.get('calendar-stale')!;
      headlineTone = 'alert';
      headlineBadge = '거래일 달력 만료 (가동 차단)';
      headlineNow = cal.reason;
      headlineNextLabel = cal.actionLabel ?? '데이터 상태(/data) 확인';
      headlineNextHref = cal.actionHref ?? '/data';
    } else if (blockById.has('restricted')) {
      const res = blockById.get('restricted')!;
      headlineTone = 'warning';
      headlineBadge = '전용 실행 모드 (자율 비활성)';
      headlineNow = res.reason;
      headlineNextLabel = res.actionLabel ?? '매매 설정(/settings/trading) 보기';
      headlineNextHref = res.actionHref ?? '/settings/trading';
    } else if (blockById.has('active-kis-strategy')) {
      const act = blockById.get('active-kis-strategy')!;
      headlineTone = 'warning';
      headlineBadge = '개별 KIS 전략 실행 중 (가동 차단)';
      headlineNow = act.reason;
      headlineNextLabel = act.actionLabel ?? '전략 화면(/strategies)으로 이동';
      headlineNextHref = act.actionHref ?? '/strategies';
    } else if (blockById.has('no-credentials')) {
      headlineTone = 'warning';
      headlineBadge = 'KIS 모의 키 미등록';
      headlineNow =
        'KIS 모의투자 자격증명이 아직 등록되지 않아 자동 가동이 차단된 상태입니다. /settings에서 모의 앱키를 연결하거나 4D 가상 상황 재생으로 먼저 연습해 보세요.';
      headlineNextLabel = '연결·설정(/settings) 이동';
      headlineNextHref = '/settings';
    } else {
      headlineTone = 'warning';
      headlineBadge = `가동 차단 ${formatOntologyCount(armBlocks.length, '건', presentationMode)}`;
      headlineNow = primaryArmBlock.reason;
      headlineNextLabel = primaryArmBlock.actionLabel ?? '자율 모의매매(#paper-autopilot) 확인';
      headlineNextHref = primaryArmBlock.actionHref ?? '/paper#paper-autopilot';
    }
  } else if (foreignOrderBuyBlocked || baselineUnverified || protectiveOnlyLatch || phaseProtectiveOnly || phaseDefenseOnlyRest) {
    headlineTone = 'warning';
    headlineBadge = foreignOrderBuyBlocked
      ? '외부 주문 감지 · 신규 매수 차단'
      : newBuyStatusLabel;
    headlineNow = foreignOrderBuyBlocked
      ? '외부 주문이 감지되어(foreignOrderBuyBlocked) 신규 매수가 차단된 상태입니다. 원장과 당일 주문을 대조하세요.'
      : baselineUnverified
        ? '개장·전일 기준자산 미검증(baselineUnverified)으로 신규 매수가 보류되고 보호 매도만 허용됩니다.'
        : protectiveOnlyLatch || phaseProtectiveOnly
          ? '보호 매도 전용 상태(protective_only / protectiveOnlyLatch)로 신규 매수가 보류됩니다.'
          : '방어 전용 REST 폴백 단계(defense_only_rest)에서는 신규 매수가 보류되고 기존 포지션 보호 감시만 수행합니다.';
    headlineNextLabel = '자율 관제판(#paper-autopilot) 확인';
    headlineNextHref = '/paper#paper-autopilot';
  } else if (ledgerBuySlotFull) {
    headlineTone = 'alert';
    headlineBadge = '원장 매수 슬롯 상한 도달';
    headlineNow = `당일 전송 완료 전체 원장 주문(!notSent)이 ${AUTOPILOT_LEDGER_BUY_CAP}건 상한에 도달해 보호청산 예비 슬롯을 보존하고자 신규 매수가 중단되었습니다.`;
    headlineNextLabel = '정지 안내(#paper-autopilot) 확인';
    headlineNextHref = '/paper#paper-autopilot';
  } else if (ledgerBuyServerGate) {
    headlineTone = 'warning';
    headlineBadge = '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)';
    headlineNow = `당일 전송 완료 전체 원장 주문은 ${AUTOPILOT_LEDGER_BUY_CAP}건 상한 미만이지만 서킷브레이커·유예 구간·읽기 잠금 등 서버 매수 보류 게이트가 작동 중입니다.`;
    headlineNextLabel = '자율 관제판(#paper-autopilot) 확인';
    headlineNextHref = '/paper#paper-autopilot';
  } else if (accountState === 'failed') {
    headlineTone = 'alert';
    headlineBadge = 'KIS 계좌 조회 실패';
    headlineNow = 'KIS 모의 계좌 조회가 실패했습니다. /paper에서 "계좌·주문 조회"를 다시 실행하거나 /settings 연결 상태를 점검하세요.';
    headlineNextLabel = '계좌·주문 조회(#paper-broker) 이동';
    headlineNextHref = '/paper#paper-broker';
  } else if (accountBalanceUnqueried) {
    headlineTone = 'healthy';
    headlineBadge = '계좌 수동 조회 전';
    headlineNow =
      '처음 열면 KIS 잔고가 "수동 조회 전"으로 보이는 것이 정상입니다(DEMO 자산은 섞어 보여주지 않습니다). /paper에서 "계좌·주문 조회"를 누르면 실제 모의 예수금과 보유 종목이 표시됩니다.';
    headlineNextLabel = '계좌·주문 조회(#paper-broker) 이동';
    headlineNextHref = '/paper#paper-broker';
  } else if (autopilot?.armed) {
    headlineTone = 'active';
    headlineBadge = presentationMode ? '자율 가동 중 (비공개)' : `자율 가동 중 · ${phaseMeta.label}`;
    headlineNow = presentationMode
      ? '자율 모의매매가 실시간 감시 중입니다. 원할 때 언제든 즉시 해제로 멈출 수 있습니다.'
      : `자율 모의매매가 "${executionModeLabel}" 모드로 가동 중입니다. 원할 때 언제든 "즉시 해제"로 안전하게 멈출 수 있습니다.`;
    headlineNextLabel = '관제판·차트(#paper-autopilot) 보기';
    headlineNextHref = '/paper#paper-autopilot';
  }

  // ── 5단계 카드용 실시간 진단 배열 (L1~L5 1:1) ──
  const l3ActionLabel = socketConflict.conflictActive
    ? socketConflict.actionLabel
    : primaryArmBlock?.actionLabel ?? '자율 가동(#paper-autopilot)';
  const l3ActionHref = socketConflict.conflictActive
    ? socketConflict.actionHref
    : primaryArmBlock?.actionHref ?? '/paper#paper-autopilot';

  const manualGateCountDisplay = presentationMode
    ? '••건'
    : `${manualBlockingGates.length}건`;

  const steps: PaperStepDiagnosis[] = [
    {
      layer: 'L1',
      stepNumber: 1,
      title: '연결·계좌 준비 확인',
      subtitle: 'KIS 모의 신호등 & "조회 전" 이유 이해',
      primaryNodeId: accountBalanceUnqueried || accountState === 'failed' ? 'pl-account-freshness' : 'pl-kis-credentials',
      uiTerm: '/settings 자격증명 등록 vs /paper "계좌·주문 조회"',
      plainTranslation:
        '처음 화면이 빈 칸("수동 조회 전")이어도 오류가 아닙니다. /settings는 열쇠 등록, /paper의 "계좌·주문 조회"는 KIS 모의 잔고를 새로 불러오는 버튼입니다.',
      tone:
        accountState === 'failed'
          ? 'alert'
          : !hasKisCredentials
            ? 'warning'
            : accountBalanceUnqueried
              ? 'healthy'
              : accountFreshnessTone,
      statusBadge:
        accountState === 'failed'
          ? '조회 실패'
          : !hasKisCredentials
            ? '모의 키 미등록'
            : accountBalanceUnqueried
              ? '수동 조회 전'
              : accountFreshnessLabel,
      nowSummary:
        accountState === 'failed'
          ? '지금 상태: KIS 모의 계좌 조회가 실패했습니다 → /paper에서 "계좌·주문 조회"를 다시 시도하세요.'
          : !hasKisCredentials
            ? '지금 상태: KIS 모의 자격증명 미설정 → /settings에서 모의 키를 연결하세요.'
            : accountBalanceUnqueried
              ? '지금 상태: KIS 모의 계좌가 아직 조회 전 상태입니다 → /paper에서 "계좌·주문 조회"를 누르세요.'
              : `지금 상태: 계좌 ${accountFreshnessLabel} · ${holdingsSummaryLabel}`,
      nextActionLabel: !hasKisCredentials ? '연결·설정(/settings) 열기' : '계좌·주문 조회(#paper-broker)',
      nextActionHref: !hasKisCredentials ? '/settings' : '/paper#paper-broker',
      highlights: [
        { label: 'KIS 자격증명', value: hasKisCredentials ? '등록됨' : '미등록', tone: hasKisCredentials ? 'active' : 'warning' },
        { label: 'KIS 모의 계좌', value: accountFreshnessLabel, tone: accountBalanceUnqueried ? 'healthy' : accountFreshnessTone },
      ],
    },
    {
      layer: 'L2',
      stepNumber: 2,
      title: '전략·예산·3중 안전 한도',
      subtitle: '전역 ∩ 자율 실효 한도 · 수동 수량 상한',
      primaryNodeId: 'pl-autopilot-limits',
      uiTerm: '전역 한도(/risk) · min(전역, 자율정책) · paperManualMaxQty',
      plainTranslation:
        '가장 바깥 전역 한도, 그 안의 자율 실효 한도(작은 값 자동 적용), 수동 최대 주수 상한까지 3겹 안전망이 과다 주문을 막습니다.',
      tone: halted ? 'alert' : !hasAutopilotSnapshot || !manualLimitConfirmed ? 'warning' : 'healthy',
      statusBadge: halted
        ? '긴급정지 잠금'
        : !hasAutopilotSnapshot || !manualLimitConfirmed
          ? '한도 확인 대기'
          : '3중 한도 활성',
      nowSummary: `전역 1회 ${tripleLimits.globalMaxOrder} · 자율 실효 ${tripleLimits.autopilotMaxOrder} · 수동 한도 ${tripleLimits.manualMaxQty}`,
      nextActionLabel: '자율 한도·후보(#paper-autopilot)',
      nextActionHref: '/paper#paper-autopilot',
      highlights: [
        { label: '전역 1회 / 일손실', value: `${tripleLimits.globalMaxOrder} / ${tripleLimits.globalDailyLoss}` },
        { label: '자율 실효 1회', value: tripleLimits.autopilotMaxOrder, tone: hasAutopilotSnapshot ? 'active' : 'warning' },
        {
          label: manualLimitConfirmed ? '수동 적용 한도' : '수동 수량 한도',
          value: tripleLimits.manualMaxQty,
          tone: manualLimitConfirmed ? undefined : 'warning',
        },
      ],
    },
    {
      layer: 'L3',
      stepNumber: 3,
      title: '매매 실행 두 갈래 길 (자동 vs 수동)',
      subtitle: '길 A(Shadow/자동발주 권장) · 길 B(수동 11게이트) · 소켓 충돌 주의',
      primaryNodeId: socketConflict.conflictActive ? 'pl-realtime-socket' : 'pl-track-a-autopilot',
      uiTerm: 'Shadow 관찰 vs KIS 모의 자동발주 · 수동 11게이트 · socket-manual',
      plainTranslation:
        '평소엔 길 A(Shadow 관전→자동발주)를 권장합니다. 수동 체험(길 B)은 서버 게이트와 시세 조회를 모두 통과해야 버튼이 열리며, 수동 실시간을 켜면 자동매매 소켓이 차단됩니다.',
      tone: !available
        ? 'warning'
        : socketConflict.owner === 'manual'
          ? 'alert'
          : !hasAutopilotSnapshot || socketConflict.conflictActive || armBlocks.length > 0
            ? 'warning'
            : newBuyState.allowedNow
              ? 'active'
              : newBuyState.tone,
      statusBadge: !available
        ? '확인 대기 (오프라인)'
        : socketConflict.owner === 'manual'
          ? '소켓 충돌(수동)'
          : socketConflict.owner === 'morning'
            ? '장전 보호 점유'
            : !hasAutopilotSnapshot
              ? '미연결 · 확인 대기'
              : autopilot?.armed
                ? presentationMode
                  ? '가동 중 (비공개)'
                  : phaseMeta.label
                : armBlocks.length > 0
                  ? `가동 차단 ${formatOntologyCount(armBlocks.length, '건', presentationMode)}`
                  : '가동 준비 가능',
      nowSummary: !available
        ? '서버 오프라인 상태입니다. 연결이 복구되면 가동 가능 여부와 소켓 상태를 다시 확인합니다.'
        : socketConflict.conflictActive
          ? socketConflict.explanation
          : !hasAutopilotSnapshot
            ? '자율 모의매매 스냅샷 미연결 · 확인 대기 상태입니다. /paper에서 최신 상태를 확인하세요.'
            : armBlocks.length > 0
              ? `자동 가동 차단 ${formatOntologyCount(armBlocks.length, '건', presentationMode)}: ${armBlocks[0].reason}`
              : `${armStatusLabel} · ${newBuyStatusLabel} · 모드: ${tripleLimits.autopilotExecutionModeLabel}`,
      nextActionLabel: l3ActionLabel,
      nextActionHref: l3ActionHref,
      highlights: [
        {
          label: '가동 / 매수 상태',
          value: `${armStatusLabel} · ${newBuyStatusLabel}`,
          tone: newBuyState.tone,
        },
        { label: '실시간 소켓', value: socketConflict.ownerLabel, tone: socketConflict.conflictActive ? 'alert' : 'healthy' },
        {
          label: '길 B 서버 게이트',
          value:
            manualBlockingGates.length > 0
              ? `서버 차단 ${manualGateCountDisplay} + 폼 입력 확인`
              : `서버 차단 ${manualGateCountDisplay} · 폼 입력 시 최종 확인`,
          tone: manualBlockingGates.length > 0 ? 'alert' : 'healthy',
        },
      ],
    },
    {
      layer: 'L4',
      stepNumber: 4,
      title: '체결·원장·보유 잔고 읽기',
      subtitle: '접수 ≠ 체결 · 앱 원장 vs KIS 대조 · 409 취소 경계',
      primaryNodeId: 'pl-ledger-vs-broker',
      uiTerm: '접수(accepted) ≠ 체결(filled) · 앱 원장 vs KIS 당일 · VTS 409',
      plainTranslation:
        '주문이 접수되었다고 바로 산 게 아닙니다. 앱 원장과 KIS 당일 주문을 나란히 대조하고, 일반 모의(VTS)에서는 잔량 취소가 409 미지원이라 KIS 앱에서 취소합니다.',
      tone:
        unresolvedCount > 0 || ledgerStatus === 'error'
          ? 'alert'
          : paperOrdersUnqueried || ledgerStatus === 'idle'
            ? 'healthy'
            : 'active',
      statusBadge:
        ledgerStatus === 'error'
          ? '원장 조회 실패'
          : ledgerStatus === 'idle'
            ? '원장 확인 대기'
            : paperOrdersUnqueried
              ? '당일 주문 수동 조회 전'
              : '원장 대조 가능',
      nowSummary: `${todayOrdersSummaryLabel} · ${ledgerSummaryLabel}`,
      nextActionLabel: '앱 주문 원장(#paper-ledger)',
      nextActionHref: '/paper#paper-ledger',
      highlights: [
        { label: 'KIS 당일 주문', value: todayOrdersSummaryLabel },
        { label: '앱 주문 원장', value: ledgerSummaryLabel, tone: ledgerStatus === 'error' ? 'alert' : undefined },
        {
          label: '잔량 취소 경계',
          value: tripleLimits.cancelProbeEnabled
            ? tripleLimits.hasCancelCandidate
              ? '검증 승인·대상 감지 · #paper-cancel에서 유효시간 확인'
              : '검증 승인 있음 · 취소 대상·유효시간은 #paper-cancel 확인'
            : '일반 VTS 409 미지원 (KIS 앱 수동 취소)',
          tone: 'locked',
        },
      ],
    },
    {
      layer: 'L5',
      stepNumber: 5,
      title: '안전 정지·비상 복구 대처',
      subtitle: '언제든 즉시 해제 · 5종 자동 정지 · 행 상태별 복구',
      primaryNodeId: unresolvedCount > 0 ? 'pl-unknown-recovery' : 'pl-auto-halt-5',
      uiTerm: '즉시 해제 · 5종 자동 정지(긴급정지·불명·달력·대조·인증) · 행 상태별 복구',
      plainTranslation:
        '불안하면 언제든 "즉시 해제"를 누르세요. 5종 자동 정지(긴급정지·불명·달력·대조·인증)와 별도 매수 차단 래치(일일 손실 한도 등)가 신규 매수를 자동 잠그며, 미확정 주문은 행 상태별 복구로 안전하게 풉니다.',
      tone: !available
        ? 'warning'
        : halted ||
            unresolvedCount > 0 ||
            lossLatchLocked ||
            executionBuyHaltLocked ||
            ledgerBuySlotFull ||
            activeAuthOrReconcileHalt ||
            autopilot?.calendarFresh === false
          ? 'alert'
          : foreignOrderBuyBlocked || newBuyDeferred || !hasAutopilotSnapshot
            ? 'warning'
            : 'active',
      statusBadge: !available
        ? '확인 대기 (오프라인)'
        : unresolvedCount > 0
          ? `복구 확인 필요 (${formatOntologyCount(unresolvedCount, '건', presentationMode)})`
          : halted ||
              lossLatchLocked ||
              executionBuyHaltLocked ||
              ledgerBuySlotFull ||
              activeAuthOrReconcileHalt ||
              autopilot?.calendarFresh === false
            ? '안전 정지·차단 활성'
            : foreignOrderBuyBlocked || newBuyDeferred
              ? '매수 보류·제한 활성'
              : !hasAutopilotSnapshot
                ? '정지·래치 확인 대기'
                : '활성 정지 없음',
      nowSummary: !available
        ? '서버 오프라인 상태입니다. 연결이 복구되면 안전 정지와 래치 상태를 다시 확인합니다.'
        : unresolvedCount > 0
          ? '미확정 주문이 감지되었습니다. 재주문 금지 · #paper-ledger에서 행 상태별 복구(전송 중 대기 / 불명 복구 조회 / 수동 종결 복구)를 확인하세요.'
          : activeLatchBadges[0].label,
      nextActionLabel: !available
        ? '연결·설정(/settings) 확인'
        : unresolvedCount > 0
          ? '행 상태별 복구(#paper-ledger)'
          : '즉시 해제·상태(#paper-autopilot)',
      nextActionHref: !available ? '/settings' : unresolvedCount > 0 ? '/paper#paper-ledger' : '/paper#paper-autopilot',
      highlights: [
        { label: '비상 래치 상태', value: activeLatchBadges[0].label, tone: activeLatchBadges[0].tone },
        { label: '실거래(Plane L)', value: '영구 잠금 (모의 전용)', tone: 'locked' },
      ],
    },
  ];

  return {
    headlineTone,
    headlineBadge,
    headlineNow,
    headlineNextLabel,
    headlineNextHref,
    hasAutopilotSnapshot,
    armStatusLabel,
    newBuyStatusLabel,
    newBuyStatusTone: newBuyState.tone,
    newBuyAllowedNow: newBuyState.allowedNow,
    accountState,
    accountBalanceUnqueried,
    paperOrdersUnqueried,
    ledgerStatus,
    hudEquityDisplay,
    hudCashDisplay,
    accountFreshnessLabel,
    accountFreshnessTone,
    phaseLabel: presentationMode ? '운용 단계 비공개' : phaseMeta.label,
    phaseTone: mapCockpitTone(phaseMeta.tone),
    wsModeLabel: presentationMode ? '소켓 모드 비공개' : wsModeMeta.label,
    wsModeTone: mapCockpitTone(wsModeMeta.tone),
    executionModeLabel: tripleLimits.autopilotExecutionModeLabel,
    socketConflict,
    armBlocks,
    manualBlockingGates,
    manualFormCheckNote: MANUAL_FORM_CHECK_NOTE,
    tripleLimits,
    haltGuidanceItems,
    buyBlockLatches,
    activeLatchBadges,
    todayOrdersSummaryLabel,
    ledgerSummaryLabel,
    holdingsSummaryLabel,
    holdingPreviews,
    strategyPreviewLabel,
    steps,
  };
}
