import {
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotPolicyPatchSchema,
  paperAutopilotPolicyUpdateInputSchema,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotCandidate,
  type PaperAutopilotEvent,
  type PaperAutopilotEventKind,
  type PaperAutopilotHaltReason,
  type PaperAutopilotPhase,
  type PaperAutopilotPolicy,
  type PaperAutopilotPositionState,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
  type VoteValue,
} from '../../shared/paper-autopilot';
import { won, type PaperRiskBaselineSource, type PaperRiskSnapshot, type State, type StateSnapshot } from '../../shared/model';
import {
  buildSymbolNameMap,
  formatIsoKst,
  formatSignedPct,
  formatSignedWon,
  summarizePaperRiskTodayOrders,
  type PaperRiskTodayOrdersSummary,
} from '../pages/paper-helpers';

/** 관제판 시각 톤 구분. */
export type CockpitTone = 'neutral' | 'info' | 'ok' | 'warn' | 'danger';

/** 운용 단계(`phase`)별 한국어 라벨 및 톤 매핑. */
export const AUTOPILOT_PHASE_META: Record<PaperAutopilotPhase, { label: string; tone: CockpitTone }> = {
  disarmed: { label: '대기', tone: 'neutral' },
  restricted_disabled: { label: '전용실행 비활성', tone: 'warn' },
  arming: { label: '가동 준비', tone: 'info' },
  pre_open_ready: { label: '장전 준비 완료', tone: 'info' },
  live_ws: { label: '실시간 운용', tone: 'ok' },
  protective_only: { label: '보호 전용 재개', tone: 'warn' },
  defense_only_rest: { label: '방어 전용 REST', tone: 'warn' },
  post_close_done: { label: '장후 마감 완료', tone: 'ok' },
  halted: { label: '강제 정지', tone: 'danger' },
};

/** 실시간 연결 모드(`wsMode`)별 한국어 라벨 및 톤 매핑. */
export const AUTOPILOT_WS_MODE_META: Record<PaperAutopilotWsMode, { label: string; tone: CockpitTone }> = {
  idle: { label: '대기 (미연결)', tone: 'neutral' },
  connecting: { label: '실시간 연결 중', tone: 'info' },
  live_ws: { label: '실시간 WebSocket', tone: 'ok' },
  defense_only_rest: { label: '방어 전용 REST 폴백', tone: 'warn' },
};

/** 후보 출처(`sources`) 한국어 라벨 매핑. */
export const AUTOPILOT_SOURCE_LABELS: Record<PaperAutopilotCandidate['sources'][number], string> = {
  morning: '장전',
  studio: '전략스튜디오',
  watchlist: '관심종목',
  liquidity: '유동성',
  holding: '보유',
};

/** 판단 로그 종류(`kind`) 한국어 라벨 매핑. */
export const AUTOPILOT_EVENT_KIND_LABELS: Record<PaperAutopilotEventKind, string> = {
  armed: '가동',
  disarmed: '해제',
  policy_updated: '정책 변경',
  signal_book: '기회 큐',
  order_submitted: '주문 전송',
  order_blocked: '주문 차단',
  shadow_signal: 'Shadow 신호',
  loss_latched: '손실 래치',
  ws_mode: '연결 모드',
  halted: '강제 정지',
  daily_close: '장후 마감',
  foreign_order: '외부 주문',
  protective_resume: '보호 전용 재개',
};

/** 소켓 점유 주체 한국어 라벨 매핑. */
export const AUTOPILOT_SOCKET_OWNER_LABELS: Record<'manual' | 'morning' | 'autopilot', string> = {
  manual: '수동 실시간',
  morning: '장전 포트폴리오',
  autopilot: '자율 모의매매',
};

/** 강제 정지 이력(`haltReason`)별 상세 안내 및 복구 링크 정보. */
export interface HaltGuidance {
  title: string;
  description: string;
  actionLabel: string;
  actionHref: string;
  isHashLink: boolean;
  isUnresolvedJump?: boolean;
}

/** 강제 정지 이력별 한국어 원인 및 복구 이동 링크 매핑. */
export const AUTOPILOT_HALT_GUIDANCE: Record<Exclude<PaperAutopilotHaltReason, null>, HaltGuidance> = {
  risk_halted: {
    title: '전역 긴급정지',
    description: '전역 긴급정지로 자율 모의매매가 정지되었습니다. 긴급정지를 해제한 뒤 다시 가동할 수 있습니다.',
    actionLabel: '위험 관리(/risk)로 이동',
    actionHref: '/risk',
    isHashLink: false,
  },
  unknown_order: {
    title: '응답 불명·미확정 주문 감지',
    description: '원장의 응답 불명 또는 전송 중 주문으로 자율 모의매매가 정지되었습니다. 원장에서 미확정 주문을 대조·복구한 뒤 다시 가동하세요.',
    actionLabel: '불명 주문 복구로 이동',
    actionHref: '#paper-ledger',
    isHashLink: true,
    isUnresolvedJump: true,
  },
  calendar_stale: {
    title: 'KRX 거래일 달력 스냅샷 만료',
    description: 'KRX 거래일 달력 스냅샷이 만료되었거나 미검증 연도여서 자율 모의매매가 정지되었습니다. 데이터 상태에서 달력 기준을 확인하세요.',
    actionLabel: '데이터 상태로 이동',
    actionHref: '/data',
    isHashLink: false,
  },
  reconcile_failed: {
    title: '계좌·주문 대조 실패',
    description: '초기 KIS 모의 계좌·주문 대조를 완료하지 못해 정지되었습니다. 계좌·당일 주문을 확인한 뒤 다시 가동할 수 있습니다.',
    actionLabel: '계좌·당일 대조로 이동',
    actionHref: '#paper-broker',
    isHashLink: true,
  },
  auth_failed: {
    title: 'KIS 모의 인증 실패',
    description: 'KIS 모의 API 인증이 실패해 정지되었습니다. 연결·설정에서 자격증명과 토큰 상태를 점검한 뒤 다시 가동할 수 있습니다.',
    actionLabel: '연결·설정으로 이동',
    actionHref: '/settings',
    isHashLink: false,
  },
};

/** 현재 시점의 유효 가동 차단 사유 1건의 표현 모델. */
export interface ArmBlockItem {
  id: string;
  reason: string;
  actionLabel?: string;
  actionHref?: string;
  isHashLink?: boolean;
  isUnresolvedJump?: boolean;
}

/**
 * `useWorkbench().state`에서 선택적 `autopilot` 스냅샷을 안전하게 읽어온다.
 * 구 스냅샷(`autopilot` 미포함) 환경에서도 예외 없이 `undefined`를 반환한다.
 */
export function readAutopilotSnapshot(state: State): PaperAutopilotSnapshot | undefined {
  if ('autopilot' in state) {
    const candidate = (state as Partial<StateSnapshot>).autopilot;
    if (candidate && typeof candidate === 'object') {
      return candidate;
    }
  }
  return undefined;
}

/**
 * `StateSnapshot.alerting`에서 외부 웹훅 알림이 명시적으로 비활성(`alerting.enabled === false`)인지 판정한다.
 * `alerting` 필드 자체가 부재(`undefined`)하거나 로컬 상태 미확인(`available === false`)일 때는 `false`를 반환해 오표시를 방지한다.
 */
export function isAlertingChannelExplicitlyDisabled(
  state: State | null | undefined,
  available = true,
): boolean {
  if (!available || !state || typeof state !== 'object' || !('alerting' in state)) {
    return false;
  }
  const candidate = (state as Partial<StateSnapshot>).alerting;
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  return candidate.enabled === false;
}

/**
 * 활성 강제 정지 스냅샷에서 KST 정지 시각 및 경과 분 요약을 생성한다(정보가 없으면 `null`).
 */
export function formatAutopilotHaltElapsedLabel(
  autopilot: Pick<PaperAutopilotSnapshot, 'haltedSince' | 'staleHaltMinutes'> | null | undefined,
): string | null {
  if (!autopilot) return null;
  const parts: string[] = [];
  if (typeof autopilot.haltedSince === 'string' && autopilot.haltedSince.trim().length > 0) {
    const formatted = formatIsoKst(autopilot.haltedSince, '');
    if (formatted) {
      parts.push(`정지 시각 ${formatted} KST`);
    }
  }
  if (
    typeof autopilot.staleHaltMinutes === 'number' &&
    Number.isFinite(autopilot.staleHaltMinutes) &&
    autopilot.staleHaltMinutes >= 0
  ) {
    parts.push(`${Math.floor(autopilot.staleHaltMinutes)}분 경과`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * 자율 모의매매 가동(`POST /api/autopilot/arm`)을 차단하는 **현재 시점의 유효 조건**만 수집한다.
 *
 * 백엔드에서 직전 `haltReason`·`phase === 'halted'`는 재가동(`arm()`) 성공 시에만 초기화되므로,
 * 과거 정지 이력만으로 가동 버튼을 영구 잠그지 않고 현재 해소 여부(긴급정지·미확정 주문·달력·자격증명·소켓·전용모드·미저장 초안)로 판정한다.
 */
export function evaluateArmBlocks(params: {
  available: boolean;
  state: State;
  autopilot: PaperAutopilotSnapshot;
  paperRisk?: PaperRiskSnapshot;
  localUnresolvedCount?: number;
  hasUnsavedPolicyDraft?: boolean;
}): ArmBlockItem[] {
  const {
    available,
    state,
    autopilot,
    paperRisk,
    localUnresolvedCount = 0,
    hasUnsavedPolicyDraft = false,
  } = params;
  const blocks: ArmBlockItem[] = [];

  if (!available) {
    blocks.push({
      id: 'offline',
      reason: '로컬 서버 최신 상태가 확인되지 않아 가동할 수 없습니다.',
    });
  }

  if (autopilot.phase === 'restricted_disabled') {
    blocks.push({
      id: 'restricted',
      reason: '전용 실행 모드(1회 승인·단일 전략 계약)에서는 자율 모의매매를 가동할 수 없습니다.',
      actionLabel: '매매 설정 보기',
      actionHref: '/settings/trading',
      isHashLink: false,
    });
  }

  if (state.risk.halted) {
    blocks.push({
      id: 'risk-halted',
      reason: '전역 긴급정지가 활성화되어 자율 모의매매 가동이 차단되었습니다.',
      actionLabel: '위험 관리(/risk)에서 해제',
      actionHref: '/risk',
      isHashLink: false,
    });
  }

  const unresolvedTotal = paperRisk !== undefined ? paperRisk.unresolvedCount : localUnresolvedCount;
  if (unresolvedTotal > 0) {
    blocks.push({
      id: 'unresolved-orders',
      reason: `미확정(응답 불명·전송 중) 주문 ${unresolvedTotal}건이 남아 있어 가동할 수 없습니다. 원장에서 먼저 복구·대조하세요.`,
      actionLabel: '불명 주문 복구로 이동',
      actionHref: '#paper-ledger',
      isHashLink: true,
      isUnresolvedJump: true,
    });
  }

  if (!autopilot.calendarFresh) {
    blocks.push({
      id: 'calendar-stale',
      reason: autopilot.calendarWarning ?? 'KRX 거래일 달력 스냅샷이 만료되어 가동할 수 없습니다.',
      actionLabel: '데이터 상태 확인',
      actionHref: '/data',
      isHashLink: false,
    });
  }

  if (!autopilot.session.hasKisCredentials) {
    blocks.push({
      id: 'no-credentials',
      reason: 'KIS 모의 계좌 자격증명이 설정되지 않아 가동할 수 없습니다.',
      actionLabel: '연결·설정으로 이동',
      actionHref: '/settings',
      isHashLink: false,
    });
  }

  if (autopilot.session.socketOwner === 'morning') {
    blocks.push({
      id: 'socket-morning',
      reason:
        '장전·이월 운용이 실시간 소켓을 사용 중입니다. 당일 승인된 장전 계획이 있으면 수신을 정지해도 장 마감(폐장 + 10분) 전에는 가동할 수 없으니 기존 보호 감시를 유지하고 장 마감 이후 가동하세요. (승인 계획 없는 단순 관찰·이월 감시만 정지 후 가동 가능하며, 정지 시 해당 감시도 중단됩니다.)',
      actionLabel: '장전 운용 계획 확인',
      actionHref: '/portfolio?environment=kis-paper',
      isHashLink: false,
    });
  } else if (autopilot.session.socketOwner === 'manual') {
    blocks.push({
      id: 'socket-manual',
      reason: '수동 실시간 구독이 실시간 세션을 점유 중입니다. 수동 실시간 수신을 중지한 뒤 가동하세요.',
      actionLabel: '실시간 대조로 이동',
      actionHref: '#paper-realtime',
      isHashLink: true,
    });
  }

  const hasActiveKisStrategy = state.strategies.some(s => s.environment === 'kis-paper' && s.active);
  if (hasActiveKisStrategy) {
    blocks.push({
      id: 'active-kis-strategy',
      reason: '개별 KIS 모의 전략이 실행 중입니다. 전략을 중지한 뒤 자율 모의매매를 가동하세요.',
      actionLabel: '전략 화면으로 이동',
      actionHref: '/strategies',
      isHashLink: false,
    });
  }

  if (hasUnsavedPolicyDraft) {
    blocks.push({
      id: 'unsaved-policy',
      reason: '편집 중인 정책을 먼저 저장하거나 되돌린 뒤 가동하세요.',
    });
  }

  return blocks;
}

/** `SignalBook` 기회 큐 후보의 서버 진입 조건·보유 상태 기준 판정 결과. */
export interface CandidateStatusBadge {
  kind: 'vetoed' | 'low_score' | 'entered_intraday' | 'held_excluded' | 'no_budget' | 'eligible';
  label: string;
  tone: CockpitTone;
  /** 점수 미달·장중 진입 완료·보유 중 제외·예산 미배정 상태의 고정 사유 안내 문구. */
  reason?: string;
}

/**
 * 후보 종목의 상태를 서버 실제 진입 조건(`!vetoed && votes.totalScore >= 1 && allocatedBudget > 0`)과
 * 실시간 보유·장중 체결 상태(`liveHolding`)에 맞춰 분류한다.
 *
 * - `vetoed`: `거부됨` (`danger`)
 * - `votes.totalScore < 1`: `점수 미달` (`neutral`)
 * - `allocatedBudget <= 0`:
 *   - `liveHolding?.boughtIntraday === true`: `장중 진입 완료` (`ok`)
 *   - `liveHolding?.isHeld === true`: `보유 중 제외` (`neutral`)
 *   - 그 외: `예산 미배정` (`warn`)
 * - 그 외: `진입 후보` (`ok`)
 */
export function classifyCandidateStatus(
  cand: Pick<PaperAutopilotCandidate, 'vetoed' | 'allocatedBudget'> & {
    votes: Pick<PaperAutopilotCandidate['votes'], 'totalScore'>;
  },
  liveHolding?: Pick<CandidateLiveHoldingView, 'isHeld' | 'boughtIntraday'> | null,
): CandidateStatusBadge {
  if (cand.vetoed) {
    return { kind: 'vetoed', label: '거부됨', tone: 'danger' };
  }
  if (cand.votes.totalScore < 1) {
    return {
      kind: 'low_score',
      label: '점수 미달',
      tone: 'neutral',
      reason: '합산 점수 1점 미만 관망',
    };
  }
  if (cand.allocatedBudget <= 0) {
    if (liveHolding?.boughtIntraday === true) {
      return {
        kind: 'entered_intraday',
        label: '장중 진입 완료',
        tone: 'ok',
        reason: '당일 매수 체결 완료로 잔여 배정 회수',
      };
    }
    if (liveHolding?.isHeld === true) {
      return {
        kind: 'held_excluded',
        label: '보유 중 제외',
        tone: 'neutral',
        reason: '이미 보유 중으로 신규 매수 배정 제외',
      };
    }
    return {
      kind: 'no_budget',
      label: '예산 미배정',
      tone: 'warn',
      reason: '종목·동시보유 한도 또는 예산 여력 소진',
    };
  }
  return { kind: 'eligible', label: '진입 후보', tone: 'ok' };
}

/** ③단계 파이프라인(다중 전략·사이징) 상태 요약. */
export interface SizingStageStatus {
  badgeLabel: string;
  tone: CockpitTone;
}

/**
 * ③단계 파이프라인의 톤과 매수 상태 배지를 실제 운용 상태에 맞게 판정한다.
 * 원장 보호매도 슬롯 임박(`<= 25`) 위험을 `!ledgerBuyAllowed`보다 우선 평가하며,
 * 비가동·Shadow·방어전용 상태에서는 `"매수 허용"`으로 오표시하지 않는다.
 */
export function describeSizingStageStatus(
  autopilot: PaperAutopilotSnapshot,
  riskHalted: boolean,
): SizingStageStatus {
  if (autopilot.effectiveLimits.ledgerProtectiveExitSlotsRemaining <= 25) {
    return { badgeLabel: '원장 슬롯 임박', tone: 'danger' };
  }
  if (autopilot.protectiveOnlyLatch || autopilot.phase === 'protective_only') {
    return { badgeLabel: '매수 차단 (보호전용)', tone: 'warn' };
  }
  if (!autopilot.effectiveLimits.ledgerBuyAllowed || riskHalted || autopilot.lossLatch.locked) {
    return { badgeLabel: '매수 잠금', tone: 'warn' };
  }
  if (autopilot.phase === 'post_close_done') {
    return { badgeLabel: '당일 장마감', tone: 'neutral' };
  }
  if (!autopilot.armed) {
    return { badgeLabel: '매수 대기 (비가동)', tone: 'neutral' };
  }
  if (autopilot.policy.executionMode === 'shadow') {
    return { badgeLabel: 'Shadow 관찰', tone: 'info' };
  }
  if (autopilot.wsMode === 'defense_only_rest' || autopilot.phase === 'defense_only_rest') {
    return { badgeLabel: '매수 중단 (방어전용)', tone: 'warn' };
  }
  if (autopilot.wsMode === 'live_ws' && autopilot.phase === 'live_ws') {
    return { badgeLabel: '신규 매수 활성', tone: 'ok' };
  }
  return { badgeLabel: '매수 대기', tone: 'info' };
}

/** ⑤단계 파이프라인 및 포지션 탭의 포지션 방어 감시 상태 요약. */
export interface DefenseMonitorSummary {
  badgeLabel: string;
  statusLine: string;
  tone: CockpitTone;
}

/**
 * 실제 가동·모드 상태에 따라 보유 포지션 방어 감시가 활성인지 비활성인지 정직하게 기술한다.
 * 백엔드는 장후 마감 후에도 익일 개장 감시를 위해 `armed === true`와 `phase === 'post_close_done'`을 유지하므로
 * `post_close_done` 분기를 `!armed`보다 먼저 판정한다.
 */
export function describeDefenseMonitorStatus(autopilot: PaperAutopilotSnapshot): DefenseMonitorSummary {
  const count = autopilot.positions.length;

  if (autopilot.phase === 'post_close_done') {
    return {
      badgeLabel: '장마감',
      statusLine: autopilot.armed
        ? `보유 ${count}종목 · 당일 장후 마감 완료 (장외 감시 비활성 · 익일 개장 대기)`
        : `보유 ${count}종목 · 당일 장후 마감 완료 (감시 비활성 · 비가동)`,
      tone: 'ok',
    };
  }

  if (!autopilot.armed) {
    if (autopilot.phase === 'halted') {
      return {
        badgeLabel: '감시 비활성',
        statusLine: `보유 ${count}종목 · 감시 비활성(강제정지)`,
        tone: 'danger',
      };
    }
    return {
      badgeLabel: '감시 비활성',
      statusLine: `보유 ${count}종목 · 감시 비활성(비가동)`,
      tone: 'neutral',
    };
  }

  if (autopilot.policy.executionMode === 'shadow') {
    return {
      badgeLabel: 'Shadow 관찰',
      statusLine: `Shadow 관찰 중 (실제 주문 미전송 · 보유 ${count}종목)`,
      tone: 'info',
    };
  }

  if (autopilot.protectiveOnlyLatch || autopilot.phase === 'protective_only') {
    return {
      badgeLabel: '보호 전용',
      statusLine: `조건부 보호 전용 감시 중 (신규 매수 차단 · 보유 ${count}종목 손절 보호)`,
      tone: 'warn',
    };
  }

  if (autopilot.wsMode === 'defense_only_rest' || autopilot.phase === 'defense_only_rest') {
    return {
      badgeLabel: 'REST 방어',
      statusLine: `방어 전용 REST 감시 중 (보유 ${count}종목)`,
      tone: autopilot.lossLatch.locked ? 'danger' : 'warn',
    };
  }

  if (autopilot.wsMode === 'live_ws' || autopilot.phase === 'live_ws') {
    return {
      badgeLabel: autopilot.lossLatch.locked ? '손실 잠금' : 'WS 방어',
      statusLine: `실시간 WS 방어 중 (보유 ${count}종목)`,
      tone: autopilot.lossLatch.locked ? 'danger' : 'ok',
    };
  }

  return {
    badgeLabel: '연결 대기',
    statusLine: `보유 ${count}종목 · 개장·연결 대기 중`,
    tone: 'info',
  };
}

/** 5대 전략 투표 값을 `+1` / `0` / `-1` 텍스트와 톤으로 포맷한다. */
export function formatVoteChip(value: VoteValue): { text: string; tone: 'up' | 'down' | 'flat' } {
  if (value > 0) return { text: '+1', tone: 'up' };
  if (value < 0) return { text: '-1', tone: 'down' };
  return { text: '0', tone: 'flat' };
}

/** 손절까지 남은 거리(%)에 따른 경고 톤을 판정한다. */
export function getStopDistanceTone(distancePct: number | null): CockpitTone {
  if (distancePct === null || !Number.isFinite(distancePct)) return 'neutral';
  if (distancePct <= 1.5) return 'danger';
  if (distancePct <= 3.0) return 'warn';
  return 'ok';
}

/** 정책 편집 폼의 문자열/불리언 초안 상태. */
export interface PolicyFormDraft {
  executionMode: PaperAutopilotPolicy['executionMode'];
  buyOrderMode: PaperAutopilotPolicy['buyOrderMode'];
  maxOrderAmount: string;
  maxPositionAmount: string;
  maxPositions: string;
  dailyLossLimit: string;
  minCashReservePct: string;
  maxSpreadBps: string;
  maxSlippageTicks: string;
  stopLossPct: string;
  takeProfitPct: string;
  useChandelierTrail: boolean;
  atrPeriod: string;
  atrMultiplier: string;
  useStudioCandidates: boolean;
  autoPostClose: boolean;
  protectiveResumeOnRestart: boolean;
}

const POLICY_DRAFT_KEYS: (keyof PolicyFormDraft)[] = [
  'executionMode',
  'buyOrderMode',
  'maxOrderAmount',
  'maxPositionAmount',
  'maxPositions',
  'dailyLossLimit',
  'minCashReservePct',
  'maxSpreadBps',
  'maxSlippageTicks',
  'stopLossPct',
  'takeProfitPct',
  'useChandelierTrail',
  'atrPeriod',
  'atrMultiplier',
  'useStudioCandidates',
  'autoPostClose',
  'protectiveResumeOnRestart',
];

/** 서버 `PaperAutopilotPolicy` 객체를 폼 편집 초안으로 변환한다. */
export function policyToFormDraft(policy: PaperAutopilotPolicy): PolicyFormDraft {
  return {
    executionMode: policy.executionMode,
    buyOrderMode: policy.buyOrderMode,
    maxOrderAmount: String(policy.maxOrderAmount),
    maxPositionAmount: String(policy.maxPositionAmount),
    maxPositions: String(policy.maxPositions),
    dailyLossLimit: String(policy.dailyLossLimit),
    minCashReservePct: String(policy.minCashReservePct),
    maxSpreadBps: String(policy.maxSpreadBps),
    maxSlippageTicks: String(policy.maxSlippageTicks),
    stopLossPct: String(policy.stopLossPct),
    takeProfitPct: String(policy.takeProfitPct),
    useChandelierTrail: policy.useChandelierTrail,
    atrPeriod: String(policy.atrPeriod),
    atrMultiplier: String(policy.atrMultiplier),
    useStudioCandidates: policy.useStudioCandidates,
    autoPostClose: policy.autoPostClose,
    protectiveResumeOnRestart: policy.protectiveResumeOnRestart,
  };
}

/** 소유자 확정 기본 정책 초안을 생성한다. */
export function defaultPolicyFormDraft(): PolicyFormDraft {
  return policyToFormDraft({ ...DEFAULT_PAPER_AUTOPILOT_POLICY });
}

/** 두 `PaperAutopilotPolicy` 객체가 모든 필드에서 동일한지 비교한다. */
export function arePoliciesEqual(a: PaperAutopilotPolicy | null, b: PaperAutopilotPolicy | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const draftA = policyToFormDraft(a);
  const draftB = policyToFormDraft(b);
  return POLICY_DRAFT_KEYS.every(key => draftA[key] === draftB[key]);
}

/**
 * 기준 정책(`basePolicy`) 대비 원시 초안(`draft`)에 단 1개라도 편집 흔적(빈 문자열·오류 입력 포함)이 있는지 판정한다.
 */
export function isPolicyDraftRawDirty(
  draft: PolicyFormDraft,
  basePolicy: PaperAutopilotPolicy,
): boolean {
  const baseDraft = policyToFormDraft(basePolicy);
  return POLICY_DRAFT_KEYS.some(key => draft[key] !== baseDraft[key]);
}

/**
 * CAS 충돌 해소용 병합 헬퍼: 기준 정책(`basePolicy`) 대비 사용자가 수정한 필드만 추출해
 * 최신 서버 정책(`latestPolicy`) 초안 위에 덮어쓴다.
 */
export function mergeUserChangesOntoLatestPolicy(
  draft: PolicyFormDraft,
  basePolicy: PaperAutopilotPolicy,
  latestPolicy: PaperAutopilotPolicy,
): PolicyFormDraft {
  const baseDraft = policyToFormDraft(basePolicy);
  const latestDraft = policyToFormDraft(latestPolicy);
  const merged: PolicyFormDraft = { ...latestDraft };

  if (draft.executionMode !== baseDraft.executionMode) merged.executionMode = draft.executionMode;
  if (draft.buyOrderMode !== baseDraft.buyOrderMode) merged.buyOrderMode = draft.buyOrderMode;
  if (draft.maxOrderAmount !== baseDraft.maxOrderAmount) merged.maxOrderAmount = draft.maxOrderAmount;
  if (draft.maxPositionAmount !== baseDraft.maxPositionAmount) merged.maxPositionAmount = draft.maxPositionAmount;
  if (draft.maxPositions !== baseDraft.maxPositions) merged.maxPositions = draft.maxPositions;
  if (draft.dailyLossLimit !== baseDraft.dailyLossLimit) merged.dailyLossLimit = draft.dailyLossLimit;
  if (draft.minCashReservePct !== baseDraft.minCashReservePct) merged.minCashReservePct = draft.minCashReservePct;
  if (draft.maxSpreadBps !== baseDraft.maxSpreadBps) merged.maxSpreadBps = draft.maxSpreadBps;
  if (draft.maxSlippageTicks !== baseDraft.maxSlippageTicks) merged.maxSlippageTicks = draft.maxSlippageTicks;
  if (draft.stopLossPct !== baseDraft.stopLossPct) merged.stopLossPct = draft.stopLossPct;
  if (draft.takeProfitPct !== baseDraft.takeProfitPct) merged.takeProfitPct = draft.takeProfitPct;
  if (draft.useChandelierTrail !== baseDraft.useChandelierTrail) merged.useChandelierTrail = draft.useChandelierTrail;
  if (draft.atrPeriod !== baseDraft.atrPeriod) merged.atrPeriod = draft.atrPeriod;
  if (draft.atrMultiplier !== baseDraft.atrMultiplier) merged.atrMultiplier = draft.atrMultiplier;
  if (draft.useStudioCandidates !== baseDraft.useStudioCandidates) merged.useStudioCandidates = draft.useStudioCandidates;
  if (draft.autoPostClose !== baseDraft.autoPostClose) merged.autoPostClose = draft.autoPostClose;
  if (draft.protectiveResumeOnRestart !== baseDraft.protectiveResumeOnRestart) {
    merged.protectiveResumeOnRestart = draft.protectiveResumeOnRestart;
  }

  return merged;
}

type NumericPolicyKey =
  | 'maxOrderAmount'
  | 'maxPositionAmount'
  | 'maxPositions'
  | 'dailyLossLimit'
  | 'minCashReservePct'
  | 'maxSpreadBps'
  | 'maxSlippageTicks'
  | 'stopLossPct'
  | 'takeProfitPct'
  | 'atrPeriod'
  | 'atrMultiplier';

interface NumericRule {
  label: string;
  min: number;
  max: number;
  integer: boolean;
  unit: string;
}

/** `shared/paper-autopilot.ts` 스키마와 1:1 일치하는 숫자 정책 필드 검증 규칙. */
export const POLICY_NUMERIC_RULES: Record<NumericPolicyKey, NumericRule> = {
  maxOrderAmount: { label: '1회 최대 주문금액', min: 10_000, max: 100_000_000, integer: true, unit: '원' },
  maxPositionAmount: { label: '종목당 최대 금액', min: 10_000, max: 100_000_000, integer: true, unit: '원' },
  maxPositions: { label: '최대 동시 보유 종목 수', min: 1, max: 10, integer: true, unit: '종목' },
  dailyLossLimit: { label: '일일 손실 한도', min: 1_000, max: 100_000_000, integer: true, unit: '원' },
  minCashReservePct: {
    label: '최소 현금 예비율',
    min: AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    max: 80,
    integer: false,
    unit: '%',
  },
  maxSpreadBps: { label: '최대 허용 스프레드', min: 5, max: 300, integer: true, unit: 'bps' },
  maxSlippageTicks: { label: '최대 허용 슬리피지', min: 0, max: 5, integer: true, unit: '호가' },
  stopLossPct: { label: '손절률', min: 0.5, max: 30, integer: false, unit: '%' },
  takeProfitPct: { label: '익절률', min: 1, max: 100, integer: false, unit: '%' },
  atrPeriod: { label: 'ATR 기간', min: 7, max: 30, integer: true, unit: '일' },
  atrMultiplier: { label: 'ATR 배수', min: 1.5, max: 5, integer: false, unit: '배' },
};

/** 정책 초안 검증 및 변경분 추출 결과. */
export interface PolicyDraftEvaluation {
  errors: Partial<Record<keyof PolicyFormDraft, string>>;
  hasErrors: boolean;
  isRawDirty: boolean;
  patch: Partial<PaperAutopilotPolicy>;
  changedCount: number;
}

/**
 * 정책 편집 폼 초안을 `shared/paper-autopilot.ts` 제약에 맞춰 검증하고,
 * 기준 정책(`basePolicy`) 대비 원시 변경 여부(`isRawDirty`)와 실제 유효 변경분(`patch`)을 계산한다.
 */
export function evaluatePolicyDraft(
  draft: PolicyFormDraft,
  basePolicy: PaperAutopilotPolicy,
): PolicyDraftEvaluation {
  const errors: Partial<Record<keyof PolicyFormDraft, string>> = {};
  const parsedValues: Partial<PaperAutopilotPolicy> = {};
  const isRawDirty = isPolicyDraftRawDirty(draft, basePolicy);

  if (draft.executionMode !== basePolicy.executionMode) {
    parsedValues.executionMode = draft.executionMode;
  }
  if (draft.buyOrderMode !== basePolicy.buyOrderMode) {
    parsedValues.buyOrderMode = draft.buyOrderMode;
  }
  if (draft.useChandelierTrail !== basePolicy.useChandelierTrail) {
    parsedValues.useChandelierTrail = draft.useChandelierTrail;
  }
  if (draft.useStudioCandidates !== basePolicy.useStudioCandidates) {
    parsedValues.useStudioCandidates = draft.useStudioCandidates;
  }
  if (draft.autoPostClose !== basePolicy.autoPostClose) {
    parsedValues.autoPostClose = draft.autoPostClose;
  }
  if (draft.protectiveResumeOnRestart !== basePolicy.protectiveResumeOnRestart) {
    parsedValues.protectiveResumeOnRestart = draft.protectiveResumeOnRestart;
  }

  for (const key of Object.keys(POLICY_NUMERIC_RULES) as NumericPolicyKey[]) {
    const rule = POLICY_NUMERIC_RULES[key];
    const raw = draft[key].trim();
    if (raw === '') {
      errors[key] = `${rule.label} 값을 입력하세요.`;
      continue;
    }
    const rawNum = Number(raw);
    const num = Object.is(rawNum, -0) ? 0 : rawNum;
    if (!Number.isFinite(num)) {
      errors[key] = `${rule.label}에는 유효한 숫자를 입력하세요.`;
      continue;
    }
    if (rule.integer && !Number.isInteger(num)) {
      errors[key] = `${rule.label}에는 정수를 입력하세요.`;
      continue;
    }
    if (num < rule.min || num > rule.max) {
      errors[key] = `${rule.label} 범위는 ${rule.min.toLocaleString('ko-KR')}~${rule.max.toLocaleString('ko-KR')}${rule.unit}입니다.`;
      continue;
    }
    if (num !== basePolicy[key]) {
      parsedValues[key] = num;
    }
  }

  const hasErrors = Object.keys(errors).length > 0;
  let patch: Partial<PaperAutopilotPolicy> = {};
  if (!hasErrors && Object.keys(parsedValues).length > 0) {
    const schemaCheck = paperAutopilotPolicyPatchSchema.safeParse(parsedValues);
    if (schemaCheck.success) {
      patch = schemaCheck.data;
    }
  }

  return {
    errors,
    hasErrors,
    isRawDirty,
    patch,
    changedCount: Object.keys(patch).length,
  };
}

/**
 * `POST /api/autopilot/policy` 전송 페이로드를 최종 계약 스키마로 검증해 생성한다.
 */
export function buildPolicyUpdatePayload(
  expectedRevision: number,
  patch: Partial<PaperAutopilotPolicy>,
): { expectedRevision: number; policy: Partial<PaperAutopilotPolicy> } | null {
  const checked = paperAutopilotPolicyUpdateInputSchema.safeParse({
    expectedRevision,
    policy: patch,
  });
  return checked.success ? checked.data : null;
}

/** 독립 `disarm` 요청의 응답 미확인·비정상·재동기화 실패 시 고정 한국어 경고 문구. */
export const DISARM_UNVERIFIED_MESSAGE =
  '해제 응답을 확인하지 못했습니다. 상태를 새로고침해 실제 해제 여부를 확인하고 필요 시 다시 눌러 주세요.';

/**
 * 독립 `POST /api/autopilot/disarm` HTTP 응답의 JSON 헤더, 스키마 및 `armed === false` 여부를 엄격히 검증한다.
 */
export async function verifyDisarmResponse(
  response: Response,
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!response.ok || !contentType.includes('application/json')) {
    return { ok: false, message: DISARM_UNVERIFIED_MESSAGE };
  }
  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    return { ok: false, message: DISARM_UNVERIFIED_MESSAGE };
  }
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return { ok: false, message: DISARM_UNVERIFIED_MESSAGE };
  }
  const record = parsedBody as { autopilot?: unknown; message?: unknown };
  const snapshotResult = paperAutopilotSnapshotSchema.safeParse(record.autopilot);
  if (!snapshotResult.success || snapshotResult.data.armed !== false) {
    return { ok: false, message: DISARM_UNVERIFIED_MESSAGE };
  }
  const message =
    typeof record.message === 'string' && /[가-힣]/.test(record.message)
      ? record.message.trim()
      : '자율 모의매매를 즉시 해제했습니다.';
  return { ok: true, message };
}

/** 오류 메시지에서 리비전 충돌 여부를 판별하고 영문 런타임 원문 노출을 차단해 한국어 안내 문구를 반환한다. */
export function formatAutopilotActionError(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : '';
  if (!raw || !/[가-힣]/.test(raw)) {
    return fallback;
  }
  if (/리비전|충돌|REVISION_CONFLICT/i.test(raw)) {
    return `${raw} 최신 상태로 새로고침했으니 변경 내용을 확인한 뒤 다시 시도하세요.`;
  }
  return raw;
}

/** `/paper` 하단 자율 모의매매 운용 정책 설정 `<details>` 안정적 앵커 ID. */
export const AUTOPILOT_POLICY_ANCHOR_ID = 'paper-autopilot-policy';

/** 설정 화면 등에서 자율 모의매매 운용 정책 설정으로 직행하는 경로. */
export const AUTOPILOT_POLICY_ROUTE = `/paper#${AUTOPILOT_POLICY_ANCHOR_ID}`;

/** 자율 모의매매 실행 모드(`executionMode`) 한국어 라벨 매핑. */
export const AUTOPILOT_EXECUTION_MODE_LABELS: Record<PaperAutopilotPolicy['executionMode'], string> = {
  live_paper: 'KIS 모의 자동발주',
  shadow: 'Shadow 관찰',
};

/** 설정 화면·HUD 공용 자율 모의매매 정책 한도 읽기 전용 요약 모델. */
export interface AutopilotLimitsSummary {
  revision: number;
  title: string;
  armed: boolean;
  armedLabel: string;
  executionMode: PaperAutopilotPolicy['executionMode'];
  executionModeLabel: string;
  effectiveMaxOrderAmount: number;
  policyMaxOrderAmount: number;
  effectiveMaxPositionAmount: number;
  policyMaxPositionAmount: number;
  effectiveDailyLossLimit: number;
  policyDailyLossLimit: number;
  hudOrderLimitText: string;
  guidance: string;
  policyHref: string;
}

/**
 * URL 해시가 자율 모의매매 운용 정책 설정 앵커(`#paper-autopilot-policy`)인지 판별한다.
 */
export function isAutopilotPolicyHash(hash: string | null | undefined): boolean {
  return hash === `#${AUTOPILOT_POLICY_ANCHOR_ID}`;
}

/**
 * `PaperAutopilotSnapshot`에서 설정 화면 요약 카드 및 `/paper` 상단 HUD 병기 문구를 생성한다.
 * 스냅샷이 없으면 `null`을 반환한다.
 */
export function summarizeAutopilotLimits(
  autopilot: PaperAutopilotSnapshot | undefined,
): AutopilotLimitsSummary | null {
  if (!autopilot) return null;
  const executionMode = autopilot.policy.executionMode;
  return {
    revision: autopilot.revision,
    title: `자율 모의매매 정책 한도 (현재 r${autopilot.revision})`,
    armed: autopilot.armed,
    armedLabel: autopilot.armed ? '가동 중' : '비가동 대기',
    executionMode,
    executionModeLabel: AUTOPILOT_EXECUTION_MODE_LABELS[executionMode],
    effectiveMaxOrderAmount: autopilot.effectiveLimits.maxOrderAmount,
    policyMaxOrderAmount: autopilot.policy.maxOrderAmount,
    effectiveMaxPositionAmount: autopilot.effectiveLimits.maxPositionAmount,
    policyMaxPositionAmount: autopilot.policy.maxPositionAmount,
    effectiveDailyLossLimit: autopilot.effectiveLimits.dailyLossLimit,
    policyDailyLossLimit: autopilot.policy.dailyLossLimit,
    hudOrderLimitText: `자율 1회 ${won(autopilot.effectiveLimits.maxOrderAmount)}원`,
    guidance: '실효 한도 = 전역 공통 한도와 자율 정책 중 작은 값 적용',
    policyHref: AUTOPILOT_POLICY_ROUTE,
  };
}

/** 후보 행의 `08:00` SignalBook 스냅샷과 실시간 자율 포지션 수량을 결합한 표시 모델. */
export interface CandidateLiveHoldingView {
  liveHeldQty: number;
  snapshotHeldQty: number;
  isHeld: boolean;
  boughtIntraday: boolean;
  badgeLabel: string | null;
}

/**
 * SignalBook 후보(`08:00` 스냅샷 `cand.heldQty`)에 장중 체결·보유가 반영된 `autopilot.positions`의 실시간 수량을 우선 연동한다.
 * 장중 신규 매수(`cand.heldQty === 0` 또는 `liveQty > cand.heldQty`)를 구분해 표시 배지를 생성한다.
 */
export function resolveCandidateLiveHolding(
  cand: Pick<PaperAutopilotCandidate, 'code' | 'heldQty'>,
  positionByCode: ReadonlyMap<string, Pick<PaperAutopilotPositionState, 'qty'>>,
): CandidateLiveHoldingView {
  const livePos = positionByCode.get(cand.code);
  const liveHeldQty = livePos?.qty ?? cand.heldQty;
  const isHeld = liveHeldQty > 0;
  const boughtIntraday = Boolean(
    livePos && livePos.qty > 0 && (cand.heldQty === 0 || livePos.qty > cand.heldQty),
  );
  const badgeLabel = isHeld ? `보유 중 (${liveHeldQty.toLocaleString('ko-KR')}주)` : null;

  return {
    liveHeldQty,
    snapshotHeldQty: cand.heldQty,
    isHeld,
    boughtIntraday,
    badgeLabel,
  };
}

/** 콕핏 상단 즉시 요약 스트립의 보유 종목 1건 모델. */
export interface CockpitHoldingSummaryItem {
  code: string;
  name: string;
  displayTitle: string;
  qty: number;
  evalPnl: { text: string; tone: '' | 'up' | 'down' };
  returnPct: { text: string; tone: '' | 'up' | 'down' } | null;
  statusLabel: '비관리 보호' | '이월 보유' | '당일 진입';
  statusTone: CockpitTone;
}

/** 콕핏 상단 보유 포지션 + 당일 서버 대조 주문 즉시 요약 모델. */
export interface CockpitHoldingsAndOrdersSummary {
  shouldShow: boolean;
  holdings: CockpitHoldingSummaryItem[];
  todayOrders: PaperRiskTodayOrdersSummary;
}

/**
 * 탭 전환 없이도 현재 자율 모의매매 보유 종목과 당일 서버 대조 주문 요약을
 * 관제판 상단 스트립에 즉시 가시화하기 위한 파생 모델을 생성한다.
 */
export function summarizeCockpitHoldingsAndOrders(params: {
  autopilot: Pick<PaperAutopilotSnapshot, 'positions' | 'signalBook'>;
  paperRisk: PaperRiskSnapshot | undefined;
  instruments?: readonly { code: string; name: string }[];
  balancePositions?: readonly { code: string; name: string }[];
}): CockpitHoldingsAndOrdersSummary {
  const { autopilot, paperRisk, instruments, balancePositions } = params;
  const symbolNameByCode = buildSymbolNameMap({
    positions: autopilot.positions,
    balancePositions,
    candidates: autopilot.signalBook?.candidates,
    instruments,
  });

  const holdings: CockpitHoldingSummaryItem[] = autopilot.positions.map(pos => {
    const hasCurrentPrice = pos.currentPrice !== null && Number.isFinite(pos.currentPrice);
    const evalPnl =
      hasCurrentPrice && Number.isFinite(pos.averagePrice)
        ? formatSignedWon((pos.currentPrice! - pos.averagePrice) * pos.qty)
        : { text: '시세 대기', tone: '' as const };
    const returnPct =
      hasCurrentPrice && Number.isFinite(pos.averagePrice) && pos.averagePrice > 0
        ? formatSignedPct(((pos.currentPrice! - pos.averagePrice) / pos.averagePrice) * 100)
        : null;
    const statusLabel: CockpitHoldingSummaryItem['statusLabel'] = !pos.managedByAutopilot
      ? '비관리 보호'
      : pos.carriedOver
        ? '이월 보유'
        : '당일 진입';
    const statusTone: CockpitTone = !pos.managedByAutopilot
      ? 'neutral'
      : pos.carriedOver
        ? 'warn'
        : 'ok';

    return {
      code: pos.code,
      name: pos.name,
      displayTitle: `${pos.name} (${pos.code})`,
      qty: pos.qty,
      evalPnl,
      returnPct,
      statusLabel,
      statusTone,
    };
  });

  const todayOrders = summarizePaperRiskTodayOrders(paperRisk, symbolNameByCode);
  return {
    shouldShow: holdings.length > 0 || todayOrders.hasOrders,
    holdings,
    todayOrders,
  };
}

/** 자율 모의매매 판단 로그 필터 옵션. */
export type AutopilotLogFilter = 'all' | 'non_blocked' | 'non_warning';

/** 자율 모의매매 판단 로그 필터링 및 표시 상한 슬라이스 결과. */
export interface FilteredAutopilotEventsResult {
  visibleEvents: PaperAutopilotEvent[];
  filteredCount: number;
  totalCount: number;
  blockedCount: number;
  nonBlockedCount: number;
  nonWarningCount: number;
}

/**
 * 최근 판단 로그에서 `order_blocked` 또는 `warning` 경고가 다수 누적된 경우에도
 * 필터링 후 최신 N건을 잘라 체결·상태 전환 이벤트를 누락 없이 확인할 수 있게 한다.
 */
export function filterAutopilotEvents(
  events: readonly PaperAutopilotEvent[],
  filter: AutopilotLogFilter,
  maxVisible = 20,
): FilteredAutopilotEventsResult {
  const safeMax = Math.max(1, Math.floor(maxVisible));
  let blockedCount = 0;
  let nonWarningCount = 0;

  for (const ev of events) {
    if (ev.kind === 'order_blocked') blockedCount += 1;
    if (ev.level !== 'warning') nonWarningCount += 1;
  }
  const totalCount = events.length;
  const nonBlockedCount = totalCount - blockedCount;

  const filtered =
    filter === 'non_blocked'
      ? events.filter(ev => ev.kind !== 'order_blocked')
      : filter === 'non_warning'
        ? events.filter(ev => ev.level !== 'warning')
        : events;

  return {
    visibleEvents: filtered.slice(0, safeMax),
    filteredCount: filtered.length,
    totalCount,
    blockedCount,
    nonBlockedCount,
    nonWarningCount,
  };
}

/** `/settings/trading*`에서 `/paper#paper-autopilot-policy`로 이동할 때 주문 초안·종목코드 복원 링크 모델. */
export interface AutopilotPolicyLinkTarget {
  to: string;
  state?: { paperReturn?: unknown };
}

/**
 * `/settings/trading` 또는 `/settings/trading/general?from=paper&code=...`의
 * `자율매매 정책 설정 열기 ↗` 링크 목적지와 `paperReturn` 상태를 계산한다.
 * - `/paper`에서 유입된 경우(`from === 'paper'`) `?code=`와 `paperReturn` 상태를 함께 전달해
 *   `/paper` 복귀 시 주문 초안과 종목코드를 복원하고 `#paper-autopilot-policy` 자동 펼침을 유지한다.
 */
export function buildAutopilotPolicyLink(
  defaultPolicyHref: string,
  options: {
    from?: string | null;
    code?: string | null;
    paperKey?: unknown;
  },
): AutopilotPolicyLinkTarget {
  if (options.from !== 'paper') {
    return { to: defaultPolicyHref };
  }
  const safeCode = options.code?.trim() ? options.code.trim() : '005930';
  const to = `/paper?code=${encodeURIComponent(safeCode)}#${AUTOPILOT_POLICY_ANCHOR_ID}`;
  return options.paperKey !== undefined
    ? { to, state: { paperReturn: options.paperKey } }
    : { to };
}

/** `paperRisk.baselineSource` 값을 위험관리 화면의 한국어 손실 기준 라벨로 변환한다. */
export function formatPaperRiskBaselineSourceLabel(
  source: PaperRiskBaselineSource | undefined,
): string {
  switch (source) {
    case 'autopilot_latch':
      return '자율매매 개장 기준';
    case 'verified_opening':
      return '전일 마감 검증 기준';
    case 'paper_first_order':
    default:
      return '첫 주문 기준';
  }
}

/** 장후 마감 카드의 마감 자산·현금(D+2 정산예정금 우선, 미제공 시 D+0 폴백) 표시 모델. */
export interface DailyCloseCashDisplay {
  label: string;
  equityText: string;
  cashText: string;
  cashTone: '' | 'down';
  subNote: string | null;
}

/**
 * `dailyClose` 스냅샷의 마감 자산·D+2 정산예정금(`closingSettlementCash`)·D+0 예수금(`closingCash`)을
 * Fail-Closed 규약에 맞춰 요약한다(`closingSettlementCash === null`일 때 `closingCash`를 D+2로 오표시하지 않음).
 */
export function describeDailyCloseCash(
  dailyClose: Pick<
    NonNullable<PaperAutopilotSnapshot['dailyClose']>,
    'closingEquity' | 'closingCash' | 'closingSettlementCash'
  >,
): DailyCloseCashDisplay {
  const equityText =
    dailyClose.closingEquity !== null && Number.isFinite(dailyClose.closingEquity)
      ? `${won(dailyClose.closingEquity)}원`
      : '미확인';
  const hasD0Cash = dailyClose.closingCash !== null && Number.isFinite(dailyClose.closingCash);
  const hasD2Settlement =
    typeof dailyClose.closingSettlementCash === 'number'
    && Number.isFinite(dailyClose.closingSettlementCash);

  if (hasD2Settlement) {
    const settlement = dailyClose.closingSettlementCash!;
    return {
      label: '마감 자산 / D+2 정산예정금',
      equityText,
      cashText: `${won(settlement)}원`,
      cashTone: settlement < 0 ? 'down' : '',
      subNote: hasD0Cash ? `(예수금 D+0 ${won(dailyClose.closingCash!)}원)` : null,
    };
  }

  return {
    label: '마감 자산 / 현금',
    equityText,
    cashText: hasD0Cash ? `${won(dailyClose.closingCash!)}원` : '미확인',
    cashTone: '',
    subNote: dailyClose.closingSettlementCash === null ? '(D+2 정산예정금 미확인)' : null,
  };
}
