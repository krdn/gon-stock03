import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotPolicyPatchSchema,
  paperAutopilotPolicyUpdateInputSchema,
  type PaperAutopilotCandidate,
  type PaperAutopilotEventKind,
  type PaperAutopilotHaltReason,
  type PaperAutopilotPhase,
  type PaperAutopilotPolicy,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
  type VoteValue,
} from '../../shared/paper-autopilot';
import type { State, StateSnapshot } from '../../shared/model';

/** 관제판 시각 톤 구분. */
export type CockpitTone = 'neutral' | 'info' | 'ok' | 'warn' | 'danger';

/** 운용 단계(`phase`)별 한국어 라벨 및 톤 매핑. */
export const AUTOPILOT_PHASE_META: Record<PaperAutopilotPhase, { label: string; tone: CockpitTone }> = {
  disarmed: { label: '대기', tone: 'neutral' },
  restricted_disabled: { label: '전용실행 비활성', tone: 'warn' },
  arming: { label: '가동 준비', tone: 'info' },
  pre_open_ready: { label: '장전 준비 완료', tone: 'info' },
  live_ws: { label: '실시간 운용', tone: 'ok' },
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
};

/** 소켓 점유 주체 한국어 라벨 매핑. */
export const AUTOPILOT_SOCKET_OWNER_LABELS: Record<'manual' | 'morning' | 'autopilot', string> = {
  manual: '수동 실시간',
  morning: '장전 포트폴리오',
  autopilot: '자율 모의매매',
};

/** 강제 정지 사유(`haltReason`)별 상세 안내 및 복구 링크 정보. */
export interface HaltGuidance {
  title: string;
  description: string;
  actionLabel: string;
  actionHref: string;
  isHashLink: boolean;
}

/** 강제 정지 사유별 한국어 원인 및 복구 행동 매핑. */
export const AUTOPILOT_HALT_GUIDANCE: Record<Exclude<PaperAutopilotHaltReason, null>, HaltGuidance> = {
  risk_halted: {
    title: '전역 긴급정지 활성',
    description: '전역 긴급정지가 켜져 자율 모의매매가 정지되었습니다. 위험 관리에서 긴급정지를 해제한 뒤 다시 가동하세요.',
    actionLabel: '위험 관리(/risk)로 이동',
    actionHref: '/risk',
    isHashLink: false,
  },
  unknown_order: {
    title: '응답 불명·미확정 주문 감지',
    description: '원장에 응답 불명 또는 전송 중 주문이 존재해 자율 모의매매가 정지되었습니다. 미확정 주문을 대조·복구한 뒤 다시 가동하세요.',
    actionLabel: '불명 주문·잔량 복구로 이동',
    actionHref: '#paper-cancel',
    isHashLink: true,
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
    description: '초기 KIS 모의 계좌·주문 대조를 완료하지 못해 자율 모의매매가 정지되었습니다. 계좌·당일 주문을 대조한 뒤 다시 시도하세요.',
    actionLabel: '계좌·당일 대조로 이동',
    actionHref: '#paper-broker',
    isHashLink: true,
  },
  auth_failed: {
    title: 'KIS 모의 인증 실패',
    description: 'KIS 모의 API 인증이 실패해 자율 모의매매가 정지되었습니다. 연결·설정에서 자격증명과 토큰 상태를 점검하세요.',
    actionLabel: '연결·설정으로 이동',
    actionHref: '/settings',
    isHashLink: false,
  },
};

/** 가동 차단 사유 1건의 표현 모델. */
export interface ArmBlockItem {
  id: string;
  reason: string;
  actionLabel?: string;
  actionHref?: string;
  isHashLink?: boolean;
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
 * 자율 모의매매 가동(`POST /api/autopilot/arm`)을 차단하는 사전 조건을 수집한다.
 * 백엔드 `PaperAutopilot.arm()` 차단 규칙과 정합되도록 모든 사유와 복구 링크를 반환한다.
 */
export function evaluateArmBlocks(params: {
  available: boolean;
  state: State;
  autopilot: PaperAutopilotSnapshot;
}): ArmBlockItem[] {
  const { available, state, autopilot } = params;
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

  if (!autopilot.session.hasKisCredentials) {
    blocks.push({
      id: 'no-credentials',
      reason: 'KIS 모의 계좌 자격증명이 설정되지 않아 가동할 수 없습니다.',
      actionLabel: '연결·설정으로 이동',
      actionHref: '/settings',
      isHashLink: false,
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

  if (autopilot.session.socketOwner === 'morning') {
    blocks.push({
      id: 'socket-morning',
      reason: '장전 승인 포트폴리오가 실시간 세션을 점유 중입니다. 먼저 정지한 뒤 가동하세요.',
      actionLabel: '대시보드에서 확인',
      actionHref: '/dashboard',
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

  if (autopilot.phase === 'halted' || autopilot.haltReason !== null) {
    if (autopilot.haltReason === 'risk_halted' && state.risk.halted) {
      // 이미 risk-halted 사유를 추가했으므로 중복 문구를 생략한다.
    } else if (autopilot.haltReason === 'calendar_stale' && !autopilot.calendarFresh) {
      // 이미 calendar-stale 사유를 추가했으므로 중복 문구를 생략한다.
    } else if (autopilot.haltReason) {
      const guide = AUTOPILOT_HALT_GUIDANCE[autopilot.haltReason];
      blocks.push({
        id: `halt-${autopilot.haltReason}`,
        reason: `${guide.title} · ${guide.description}`,
        actionLabel: guide.actionLabel,
        actionHref: guide.actionHref,
        isHashLink: guide.isHashLink,
      });
    } else {
      blocks.push({
        id: 'phase-halted',
        reason: '안전 정지 상태입니다. 원장과 위험 설정을 확인한 뒤 복구하세요.',
        actionLabel: '위험 관리(/risk)로 이동',
        actionHref: '/risk',
        isHashLink: false,
      });
    }
  }

  return blocks;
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
}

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
  };
}

/** 소유자 확정 기본 정책 초안을 생성한다. */
export function defaultPolicyFormDraft(): PolicyFormDraft {
  return policyToFormDraft({ ...DEFAULT_PAPER_AUTOPILOT_POLICY });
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
  minCashReservePct: { label: '최소 현금 예비율', min: 5, max: 80, integer: false, unit: '%' },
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
  patch: Partial<PaperAutopilotPolicy>;
  changedCount: number;
}

/**
 * 정책 편집 폼 초안을 `shared/paper-autopilot.ts` 제약에 맞춰 검증하고,
 * 현재 저장된 `basePolicy` 대비 실제 변경된 필드(`patch`)만 추출한다.
 */
export function evaluatePolicyDraft(
  draft: PolicyFormDraft,
  basePolicy: PaperAutopilotPolicy,
): PolicyDraftEvaluation {
  const errors: Partial<Record<keyof PolicyFormDraft, string>> = {};
  const parsedValues: Partial<PaperAutopilotPolicy> = {};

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

  // 종목당 최대 금액이 1회 최대 주문금액보다 작지 않도록 논리 경고는 허용하되, 스키마 자체 검증으로 최종 방어한다.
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

/** 오류 메시지에서 리비전 충돌 여부를 판별해 사용자 안내 문구를 정제한다. */
export function formatAutopilotActionError(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : fallback;
  if (/리비전|충돌|REVISION_CONFLICT/i.test(raw)) {
    return `${raw} 최신 상태로 새로고침했으니 변경 내용을 확인한 뒤 다시 시도하세요.`;
  }
  return raw;
}
