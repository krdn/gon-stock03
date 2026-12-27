/**
 * `/ontology?lens=dashboard` 대시보드 총괄 관제 실시간 진단 엔진 (100% 프론트엔드 읽기 전용 · 기존 SSOT 직접 재사용).
 *
 * 1R PASS 필수 4대 불변식 (PR #559 & 이슈 #560 교훈 전수 반영):
 * 1. KIS 미조회 시 DEMO 수치 폴백 절대 금지 (`connection.balance` 부재 시 `'미조회 / 확인 전'`).
 * 2. `PaperAutopilotPhase × PaperAutopilotWsMode` 정식 유니온 + `const _exhaustive: never` 완전 분기 검사 및
 *    `paper-autopilot-helpers.ts` · `paper-helpers.ts` · `dashboard-helpers.ts` SSOT 100% 정합화
 *    (비-`live_ws` 휴장·개장 전·구독 중·장후 마감은 `'장애'`로 오인 금지).
 * 3. 오프라인(`available === false`) 전환 시 상단 배너·6단계 타임라인·5중 방어막·KIS/DEMO 계좌·경보 압축기·3D HUD 전량
 *    `'확인 대기 (오프라인)'` Fail-Closed 통일 (`'정상'`/`'열림'`/`'비어 있음'` 잔존 0건).
 * 4. 발표 모드(`presentationMode === true`) 금액·손익·수익률·종목명/코드·전략명·경보 원문 전수 비식별화 및
 *    `armed=true` 비-`live_ws` 본문 문구 중립화(하단 상태 라벨과 100% 정합).
 */
import type { AlertingStatusSummary, State } from '../../../shared/model';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  type PaperAutopilotExecutionMode,
  type PaperAutopilotPhase,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
} from '../../../shared/paper-autopilot';
import { portfolioValue } from '../../../shared/portfolio';
import {
  AUTOPILOT_EXECUTION_MODE_LABELS,
  AUTOPILOT_HALT_GUIDANCE,
  AUTOPILOT_PHASE_META,
  AUTOPILOT_WS_MODE_META,
  evaluateArmBlocks,
  readAutopilotSnapshot,
  type CockpitTone,
} from '../../components/paper-autopilot-helpers';
import {
  dedupeImportantAlerts,
  evaluateOrdersFreshness,
  evaluateRealtimeGate,
  formatSignedPct,
  formatSignedWon,
  getValidServerNow,
  KST_OFFSET_MS,
  type DedupedImportantAlert,
} from '../../pages/dashboard-helpers';
import { describeAccountBalanceFreshness } from '../../pages/paper-helpers';
import {
  formatOntologyCount,
  formatOntologyRatio,
  formatOntologyWon,
  sanitizeOntologyText,
  type OntologyWorkbenchSlice,
} from '../liveAdapter';
import type {
  DashboardAlertCauseCard,
  DashboardDemoAccountSummary,
  DashboardKisAccountSummary,
  DashboardLiveDiagnosis,
  DashboardShieldStatus,
  DashboardTimelineStage,
  DashboardTimelineStageId,
  LiveAuxiliaryData,
  LiveHealthTone,
} from '../types';

/** 오프라인 Fail-Closed 통일 문구. */
export const OFFLINE_PENDING_LABEL = '확인 대기 (오프라인)' as const;

/** KIS 미조회 시 DEMO 폴백 금지 명시 문구. */
export const KIS_UNQUERIED_LABEL = '미조회 / 확인 전' as const;

/** 경보·메시지 내 민감 식별자(계좌·주문·요청 키) 추가 정제 패턴(상시 차단). */
const EXTRA_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\bCANO\b\s*[:=]?\s*[A-Za-z0-9-]*/gi,
  /\b(?:brokerId|requestId)\b\s*[:=]?\s*[A-Za-z0-9_-]*/gi,
  new RegExp(`\\b(?:account${'Fingerprint'}|original${'BrokerId'})\\b\\s*[:=]?\\s*[A-Za-z0-9_-]*`, 'gi'),
];

/** 민감 패턴(사설 IP·로컬 경로·계좌/브로커/요청 ID·내부 도구명)을 상시 제거한다. */
export function sanitizeDashboardText(raw: string | null | undefined, fallback = ''): string {
  let cleaned = sanitizeOntologyText(raw, fallback);
  if (!cleaned) return fallback;
  for (const pattern of EXTRA_FORBIDDEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[비공개]');
  }
  return cleaned.trim() || fallback;
}

function mapCockpitTone(tone: CockpitTone): LiveHealthTone {
  if (tone === 'ok') return 'active';
  if (tone === 'warn') return 'warning';
  if (tone === 'danger') return 'alert';
  return 'healthy';
}

/** `phase × wsMode` 완전 분기 판정 입력 계약. */
export interface DashboardOperationalStateInput {
  available: boolean;
  autopilot: PaperAutopilotSnapshot | undefined;
  halted: boolean;
  unresolvedCount: number;
  executionBuyHaltLocked: boolean;
  foreignOrderBuyBlocked: boolean;
  lossLatchLocked: boolean;
  baselineUnverified: boolean;
  protectiveOnlyLatch: boolean;
  ledgerBuySlotFull: boolean;
  ledgerBuyServerGate: boolean;
  presentationMode: boolean;
}

/** `phase × wsMode` 완전 분기 판정 출력 계약. */
export interface ResolvedDashboardOperationalState {
  phasePlainBadge: string;
  phasePlainTone: LiveHealthTone;
  newBuyStatusLabel: string;
  newBuyStatusTone: LiveHealthTone;
  newBuyAllowedNow: boolean;
  /** `live_ws + live_paper + armed + 차단 0건`일 때만 true (발표 모드 '실시간 감시 중' 허위 단정 차단용). */
  isActivelyMonitoringLiveWs: boolean;
  /** 비-`live_ws` 정상 대기 단계 여부(장애 오인 방지 검증용). */
  isNormalNonLiveWait: boolean;
  wsModeBadge: string;
  wsModeTone: LiveHealthTone;
}

/**
 * `PaperAutopilotWsMode` 4종을 `const _exhaustive: never`로 완전 분기해
 * 소켓 상태 배지·톤을 일관 판정한다(비장중 `idle`/`connecting`은 장애가 아닌 대기로 분류).
 */
export function resolveDashboardWsModeState(
  wsMode: PaperAutopilotWsMode,
  isLivePhase: boolean,
): { badge: string; tone: LiveHealthTone; isFault: boolean } {
  switch (wsMode) {
    case 'live_ws':
      return { badge: '실시간 WebSocket 연결', tone: 'active', isFault: false };
    case 'connecting':
      return { badge: '실시간 구독·초기 대조 중', tone: 'warning', isFault: false };
    case 'idle':
      return {
        badge: isLivePhase ? '휴장·소켓 대기' : '휴장 대기 (미연결 정상)',
        tone: 'healthy',
        isFault: false,
      };
    case 'defense_only_rest':
      return { badge: '방어 전용 REST 전환 (신규 매수 보류)', tone: 'warning', isFault: true };
    default: {
      const _exhaustiveWs: never = wsMode;
      void _exhaustiveWs;
      return { badge: '소켓 상태 확인 대기', tone: 'warning', isFault: false };
    }
  }
}

/**
 * `PaperAutopilotPhase` 9종 × `PaperAutopilotWsMode` 4종을 `const _exhaustive: never`로 완전 분기하고
 * `paper-autopilot-helpers.ts` / `paperDiagnostics.ts`의 복합 매수 차단 판정 순서와 100% 일치시킨다.
 */
export function resolveDashboardOperationalState(
  input: DashboardOperationalStateInput,
): ResolvedDashboardOperationalState {
  const {
    available,
    autopilot,
    halted,
    unresolvedCount,
    executionBuyHaltLocked,
    foreignOrderBuyBlocked,
    lossLatchLocked,
    baselineUnverified,
    protectiveOnlyLatch,
    ledgerBuySlotFull,
    ledgerBuyServerGate,
    presentationMode,
  } = input;

  if (!available) {
    return {
      phasePlainBadge: OFFLINE_PENDING_LABEL,
      phasePlainTone: 'warning',
      newBuyStatusLabel: OFFLINE_PENDING_LABEL,
      newBuyStatusTone: 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge: OFFLINE_PENDING_LABEL,
      wsModeTone: 'warning',
    };
  }

  if (!autopilot) {
    const blockedWithoutSnapshot =
      halted || unresolvedCount > 0 || executionBuyHaltLocked || foreignOrderBuyBlocked;
    return {
      phasePlainBadge: blockedWithoutSnapshot
        ? '안전 방어막 차단 활성 · 자율 스냅샷 확인 대기'
        : '자율 스냅샷 미연결 · 확인 대기',
      phasePlainTone: blockedWithoutSnapshot ? 'alert' : 'warning',
      newBuyStatusLabel: blockedWithoutSnapshot
        ? '신규 매수 차단 중'
        : protectiveOnlyLatch
          ? '신규 매수 보류 · 보호 전용'
          : '신규 매수 확인 대기',
      newBuyStatusTone: blockedWithoutSnapshot ? 'alert' : 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge: '스냅샷 확인 대기',
      wsModeTone: 'warning',
    };
  }

  const phase: PaperAutopilotPhase = autopilot.phase;
  const wsMode: PaperAutopilotWsMode = autopilot.wsMode;
  const executionMode: PaperAutopilotExecutionMode = autopilot.policy.executionMode;
  const wsResolved = resolveDashboardWsModeState(wsMode, phase === 'live_ws');
  const wsModeBadge = presentationMode ? '소켓 상태 비공개' : wsResolved.badge;

  // 1) 최우선 Hard Block 판정 (paper-autopilot-helpers / paperDiagnostics SSOT 순서 동일)
  if (
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    phase === 'halted'
  ) {
    const plain = halted
      ? '긴급정지 작동 · 신규 매수 전면 차단'
      : unresolvedCount > 0 || executionBuyHaltLocked
        ? '체결 이상·불명 감지 · 신규 매수 차단'
        : lossLatchLocked
          ? '일일 손실 한도 도달 · 신규 매수 차단'
          : foreignOrderBuyBlocked
            ? '외부 주문 충돌 감지 · 신규 매수 차단'
            : '강제 정지 상태 · 신규 매수 차단';
    return {
      phasePlainBadge: plain,
      phasePlainTone: 'alert',
      newBuyStatusLabel: '신규 매수 차단 중',
      newBuyStatusTone: 'alert',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: wsResolved.tone,
    };
  }

  // 2) 기준 자산 미확인 · 보호매도 전용 · 방어 전용 REST 보류 판정
  if (baselineUnverified) {
    return {
      phasePlainBadge: '기준 자산 미확인 · 신규 매수 보류',
      phasePlainTone: 'warning',
      newBuyStatusLabel: '신규 매수 보류 (기준 자산 미확인)',
      newBuyStatusTone: 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: wsResolved.tone,
    };
  }

  if (protectiveOnlyLatch || phase === 'protective_only') {
    return {
      phasePlainBadge: '보호매도 전용 전환 · 신규 매수 차단',
      phasePlainTone: 'warning',
      newBuyStatusLabel: '신규 매수 보류 · 보호 전용',
      newBuyStatusTone: 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: wsResolved.tone,
    };
  }

  if (phase === 'defense_only_rest' || wsMode === 'defense_only_rest') {
    return {
      phasePlainBadge: '방어 전용 REST 전환 · 신규 매수 보류',
      phasePlainTone: 'warning',
      newBuyStatusLabel: '신규 매수 보류 · 방어 전용 REST',
      newBuyStatusTone: 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: 'warning',
    };
  }

  // 3) 원장 매수 슬롯 상한 / 서버 매수 보류 게이트
  if (ledgerBuySlotFull) {
    return {
      phasePlainBadge: '원장 매수 슬롯 상한 · 보호 예비 슬롯 보존',
      phasePlainTone: 'alert',
      newBuyStatusLabel: '원장 매수 슬롯 상한 도달',
      newBuyStatusTone: 'alert',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: wsResolved.tone,
    };
  }

  if (ledgerBuyServerGate) {
    return {
      phasePlainBadge: '서버 매수 보류 게이트 작동 중',
      phasePlainTone: 'warning',
      newBuyStatusLabel: '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)',
      newBuyStatusTone: 'warning',
      newBuyAllowedNow: false,
      isActivelyMonitoringLiveWs: false,
      isNormalNonLiveWait: false,
      wsModeBadge,
      wsModeTone: wsResolved.tone,
    };
  }

  // 4) `PaperAutopilotPhase` 9종 완전 분기 (`const _exhaustivePhase: never`)
  switch (phase) {
    case 'restricted_disabled':
      return {
        phasePlainBadge: '전용 계약 우선 · 자율 매수 대기',
        phasePlainTone: 'healthy',
        newBuyStatusLabel: '전용 계약 우선 (자율 매수 비활성)',
        newBuyStatusTone: 'healthy',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: true,
        wsModeBadge,
        wsModeTone: wsResolved.tone,
      };
    case 'disarmed':
      return {
        phasePlainBadge: '휴장·비가동 대기 / 신규 매수 대기',
        phasePlainTone: 'healthy',
        newBuyStatusLabel: '휴장·비가동 대기 (매수 차단 없음)',
        newBuyStatusTone: 'healthy',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: true,
        wsModeBadge,
        wsModeTone: wsResolved.tone,
      };
    case 'post_close_done':
      return {
        phasePlainBadge:
          executionMode === 'shadow'
            ? '장후 마감 완료 (가상 관찰 종료)'
            : '장후 마감 완료 / 금일 신규 매수 종료',
        phasePlainTone: 'healthy',
        newBuyStatusLabel:
          executionMode === 'shadow'
            ? '장후 마감 완료 (가상 관찰 종료)'
            : '장후 마감 완료 (금일 신규 매수 종료)',
        newBuyStatusTone: 'healthy',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: true,
        wsModeBadge,
        wsModeTone: wsResolved.tone,
      };
    case 'pre_open_ready':
      if (!autopilot.armed) {
        return {
          phasePlainBadge: '휴장·비가동 대기 / 신규 매수 대기',
          phasePlainTone: 'healthy',
          newBuyStatusLabel: '휴장·비가동 대기 (매수 차단 없음)',
          newBuyStatusTone: 'healthy',
          newBuyAllowedNow: false,
          isActivelyMonitoringLiveWs: false,
          isNormalNonLiveWait: true,
          wsModeBadge,
          wsModeTone: wsResolved.tone,
        };
      }
      return {
        phasePlainBadge:
          executionMode === 'shadow'
            ? '개장 전 대기 (가상 관찰 전용)'
            : '개장 전 대기 / 신규 매수 대기',
        phasePlainTone: 'healthy',
        newBuyStatusLabel:
          executionMode === 'shadow'
            ? '가상 관찰 전용 (모의 발주 안 함)'
            : '개장 전 대기 (장중 실시간 WS 진입 후 매수)',
        newBuyStatusTone: 'healthy',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: true,
        wsModeBadge,
        wsModeTone: wsResolved.tone,
      };
    case 'arming':
      if (!autopilot.armed) {
        return {
          phasePlainBadge: '휴장·비가동 대기 / 신규 매수 대기',
          phasePlainTone: 'healthy',
          newBuyStatusLabel: '휴장·비가동 대기 (매수 차단 없음)',
          newBuyStatusTone: 'healthy',
          newBuyAllowedNow: false,
          isActivelyMonitoringLiveWs: false,
          isNormalNonLiveWait: true,
          wsModeBadge,
          wsModeTone: wsResolved.tone,
        };
      }
      return {
        phasePlainBadge:
          executionMode === 'shadow'
            ? '구독·초기 대조 중 (가상 관찰 전용)'
            : '구독·초기 대조 중 / 신규 매수 대기',
        phasePlainTone: 'warning',
        newBuyStatusLabel:
          executionMode === 'shadow'
            ? '가상 관찰 전용 (모의 발주 안 함)'
            : '실시간 구독·초기 대조 중 (연결 완료 후 매수)',
        newBuyStatusTone: 'warning',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: true,
        wsModeBadge,
        wsModeTone: wsResolved.tone,
      };
    case 'live_ws': {
      if (!autopilot.armed) {
        return {
          phasePlainBadge: '휴장·비가동 대기 / 신규 매수 대기',
          phasePlainTone: 'healthy',
          newBuyStatusLabel: '휴장·비가동 대기 (매수 차단 없음)',
          newBuyStatusTone: 'healthy',
          newBuyAllowedNow: false,
          isActivelyMonitoringLiveWs: false,
          isNormalNonLiveWait: true,
          wsModeBadge,
          wsModeTone: wsResolved.tone,
        };
      }
      if (executionMode === 'shadow') {
        return {
          phasePlainBadge: '가상 관찰(Shadow) 진행 중 · 실제 발주 없음',
          phasePlainTone: 'healthy',
          newBuyStatusLabel: '가상 관찰 전용 (모의 발주 안 함)',
          newBuyStatusTone: 'healthy',
          newBuyAllowedNow: false,
          isActivelyMonitoringLiveWs: false,
          isNormalNonLiveWait: true,
          wsModeBadge,
          wsModeTone: wsResolved.tone,
        };
      }
      // `executionMode === 'live_paper'` && `armed === true`: `wsMode` 4종 완전 분기
      switch (wsMode) {
        case 'live_ws':
          return {
            phasePlainBadge: presentationMode
              ? '장중 실시간 운용 중 (비공개)'
              : '장중 실시간 운용 · 신규 자동 매수 허용',
            phasePlainTone: 'active',
            newBuyStatusLabel: '신규 자동 매수 허용 (한도 내)',
            newBuyStatusTone: 'active',
            newBuyAllowedNow: true,
            isActivelyMonitoringLiveWs: true,
            isNormalNonLiveWait: false,
            wsModeBadge,
            wsModeTone: 'active',
          };
        case 'connecting':
          return {
            phasePlainBadge: '실시간 구독·초기 대조 중 / 신규 매수 대기',
            phasePlainTone: 'warning',
            newBuyStatusLabel: '실시간 구독·초기 대조 중 (연결 완료 후 매수)',
            newBuyStatusTone: 'warning',
            newBuyAllowedNow: false,
            isActivelyMonitoringLiveWs: false,
            isNormalNonLiveWait: true,
            wsModeBadge,
            wsModeTone: 'warning',
          };
        case 'idle':
          return {
            phasePlainBadge: '휴장 대기 / 신규 매수 대기',
            phasePlainTone: 'healthy',
            newBuyStatusLabel: '휴장 대기 / 신규 매수 대기',
            newBuyStatusTone: 'healthy',
            newBuyAllowedNow: false,
            isActivelyMonitoringLiveWs: false,
            isNormalNonLiveWait: true,
            wsModeBadge,
            wsModeTone: 'healthy',
          };
        default: {
          const _exhaustiveWsInner: never = wsMode;
          void _exhaustiveWsInner;
          return {
            phasePlainBadge: '휴장 대기 / 신규 매수 대기',
            phasePlainTone: 'healthy',
            newBuyStatusLabel: '신규 매수 대기 (장중 실시간 WS 활성 필요)',
            newBuyStatusTone: 'warning',
            newBuyAllowedNow: false,
            isActivelyMonitoringLiveWs: false,
            isNormalNonLiveWait: true,
            wsModeBadge,
            wsModeTone: 'warning',
          };
        }
      }
    }
    default: {
      const _exhaustivePhase: never = phase;
      void _exhaustivePhase;
      return {
        phasePlainBadge: '운용 단계 확인 대기',
        phasePlainTone: 'warning',
        newBuyStatusLabel: '신규 매수 확인 대기',
        newBuyStatusTone: 'warning',
        newBuyAllowedNow: false,
        isActivelyMonitoringLiveWs: false,
        isNormalNonLiveWait: false,
        wsModeBadge,
        wsModeTone: 'warning',
      };
    }
  }
}

/** 서버 단조 시각(`serverNow`) 기준 KST 분 단위(0~1439)를 추출한다(기기 시계 폴백 금지). */
function getKstMinutesFromServerNow(validServerNow: number | null): number | null {
  if (validServerNow === null) return null;
  const kstDate = new Date(validServerNow + KST_OFFSET_MS);
  return kstDate.getUTCHours() * 60 + kstDate.getUTCMinutes();
}

/** 서버 단조 시각(`serverNow`) 기준 KST 일자(`YYYY-MM-DD`)를 추출한다(기기 시계 폴백 금지). */
function getKstIsoDayFromServerNow(validServerNow: number | null): string | null {
  if (validServerNow === null) return null;
  return new Date(validServerNow + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` 또는 `YYYYMMDD` 날짜 문자열을 `YYYY-MM-DD`로 정규화한다. */
function normalizeIsoDay(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  return null;
}

/** 현재 운용 단계와 서버 KST 시각을 결합해 6단계 하루 자동매매 타임라인 상태를 계산한다. */
function buildDailySixStageTimeline(params: {
  available: boolean;
  autopilot: PaperAutopilotSnapshot | undefined;
  validServerNow: number | null;
  hasAnyHardBlock: boolean;
  isProtectiveOrDefense: boolean;
  aiAlphaAvailable: boolean;
  aiAlphaAsOfDate: string | null;
}): { stages: DashboardTimelineStage[]; activeId: DashboardTimelineStageId | null } {
  const {
    available,
    autopilot,
    validServerNow,
    hasAnyHardBlock,
    isProtectiveOrDefense,
    aiAlphaAvailable,
    aiAlphaAsOfDate,
  } = params;

  const baseDefs: readonly {
    id: DashboardTimelineStageId;
    stepNumber: 1 | 2 | 3 | 4 | 5 | 6;
    timeLabel: string;
    title: string;
    shortTitle: string;
    summary: string;
    nodeId: string;
    actionLabel: string;
    actionHref: string;
  }[] = [
    {
      id: 'preopen-arm',
      stepNumber: 1,
      timeLabel: '08:40',
      title: '08:40 자동 무장',
      shortTitle: '자동 무장',
      summary: 'KRX 달력·자격증명·미확정 주문 0건·소켓 점유를 점검하고 장전 준비로 무장',
      nodeId: 'db-stage-preopen-arm',
      actionLabel: '자율 관제판',
      actionHref: '/paper#paper-autopilot',
    },
    {
      id: 'open-eval',
      stepNumber: 2,
      timeLabel: '09:00',
      title: '09:00 장 개시·전략 평가',
      shortTitle: '장 개시·평가',
      summary: '정규장 개시와 동시에 실시간 구독 시작 및 SignalBook·전략 규칙 평가',
      nodeId: 'db-stage-open-eval',
      actionLabel: '쉬운 전략',
      actionHref: '/strategies-easy',
    },
    {
      id: 'intraday-gates',
      stepNumber: 3,
      timeLabel: '09:00~15:20',
      title: '09:00~15:20 장중 주문·5중 게이트',
      shortTitle: '장중·5중 게이트',
      summary: '5중 안전 방어막을 모두 통과한 주문만 KIS 모의 원장으로 실행·손절 감시',
      nodeId: 'db-stage-intraday-order',
      actionLabel: '모의매매',
      actionHref: '/paper#paper-autopilot',
    },
    {
      id: 'close-reconcile',
      stepNumber: 4,
      timeLabel: '15:30',
      title: '15:30 장 마감 대조',
      shortTitle: '장 마감 대조',
      summary: '앱 원장과 KIS 당일 주문·잔고를 최종 대조하고 일일 마감 정산 확정',
      nodeId: 'db-stage-close-reconcile',
      actionLabel: '원장 대조',
      actionHref: '/paper#paper-ledger',
    },
    {
      id: 'online-backup',
      stepNumber: 5,
      timeLabel: '16:10',
      title: '16:10 온라인 백업',
      shortTitle: '온라인 백업',
      summary: '장 마감 원장·매매일지 SQLite 온라인 백업 및 무결성 자동 검증',
      nodeId: 'db-online-backup',
      actionLabel: '데이터 상태',
      actionHref: '/data',
    },
    {
      id: 'alpha-scoring',
      stepNumber: 6,
      timeLabel: '17:00',
      title: '17:00 알파 채점',
      shortTitle: '알파 채점',
      summary: '확정 일봉 기준 AI 알파 일일 스코어 산출 (Shadow 연구 전용 · 주문 0건)',
      nodeId: 'db-alpha-scoring',
      actionLabel: '쉬운 전략',
      actionHref: '/strategies-easy',
    },
  ];

  // 오프라인 Fail-Closed: 6단계 전부 '확인 대기 (오프라인)' 통일
  if (!available) {
    return {
      activeId: null,
      stages: baseDefs.map(def => ({
        ...def,
        status: 'offline',
        statusLabel: OFFLINE_PENDING_LABEL,
        tone: 'warning',
      })),
    };
  }

  const kstMin = getKstMinutesFromServerNow(validServerNow);
  let activeIndex = -1;

  if (autopilot) {
    const phase = autopilot.phase;
    switch (phase) {
      case 'arming':
      case 'pre_open_ready':
        activeIndex = 0;
        break;
      case 'live_ws':
        activeIndex = kstMin !== null && kstMin < 9 * 60 + 15 ? 1 : 2;
        break;
      case 'defense_only_rest':
      case 'protective_only':
      case 'halted':
        activeIndex = 2;
        break;
      case 'post_close_done':
        if (kstMin !== null && kstMin >= 17 * 60) activeIndex = 5;
        else if (kstMin !== null && kstMin >= 16 * 60 + 10) activeIndex = 4;
        else activeIndex = 3;
        break;
      case 'disarmed':
      case 'restricted_disabled':
        if (kstMin !== null) {
          if (kstMin >= 17 * 60) activeIndex = 5;
          else if (kstMin >= 16 * 60 + 10) activeIndex = 4;
          else if (kstMin >= 15 * 60 + 30) activeIndex = 3;
          else if (kstMin >= 9 * 60 + 15) activeIndex = 2;
          else if (kstMin >= 9 * 60) activeIndex = 1;
          else if (kstMin >= 8 * 60 + 40) activeIndex = 0;
        }
        break;
      default: {
        const _exhaustiveStagePhase: never = phase;
        void _exhaustiveStagePhase;
      }
    }
  } else if (kstMin !== null) {
    if (kstMin >= 17 * 60) activeIndex = 5;
    else if (kstMin >= 16 * 60 + 10) activeIndex = 4;
    else if (kstMin >= 15 * 60 + 30) activeIndex = 3;
    else if (kstMin >= 9 * 60 + 15) activeIndex = 2;
    else if (kstMin >= 9 * 60) activeIndex = 1;
    else if (kstMin >= 8 * 60 + 40) activeIndex = 0;
  }

  const stages: DashboardTimelineStage[] = baseDefs.map((def, idx) => {
    if (activeIndex < 0) {
      return {
        ...def,
        status: 'upcoming',
        statusLabel: '휴장·개장 전 대기',
        tone: 'healthy',
      };
    }

    if (idx < activeIndex) {
      return {
        ...def,
        status: 'done',
        statusLabel: '단계 경과',
        tone: 'healthy',
      };
    }

    if (idx === activeIndex) {
      if (idx === 2 && hasAnyHardBlock) {
        return {
          ...def,
          status: 'blocked',
          statusLabel: '방어막 차단 활성',
          tone: 'alert',
        };
      }
      if (idx === 2 && isProtectiveOrDefense) {
        return {
          ...def,
          status: 'blocked',
          statusLabel: '보호·방어 전용',
          tone: 'warning',
        };
      }
      if (idx === 5) {
        // Minor 2: 당일 KST 일자와 aiAlpha.asOfDate가 일치할 때만 당일 Shadow 채점 완료로 표기한다.
        const todayKstDay = getKstIsoDayFromServerNow(validServerNow);
        const alphaDay = normalizeIsoDay(aiAlphaAsOfDate);
        const isTodayAlphaDone = Boolean(
          aiAlphaAvailable && todayKstDay !== null && alphaDay === todayKstDay,
        );
        if (isTodayAlphaDone) {
          return {
            ...def,
            status: 'done',
            statusLabel: 'Shadow 채점 완료',
            tone: 'active',
          };
        }
        return {
          ...def,
          status: 'active',
          statusLabel:
            aiAlphaAvailable && alphaDay !== null
              ? '당일 채점 확인 대기 (직전 기록 기준)'
              : '당일 채점 확인 대기',
          tone: 'healthy',
        };
      }
      const label =
        autopilot?.armed && (idx === 0 || idx === 1 || idx === 2)
          ? idx === 0
            ? '장전 무장 대기'
            : autopilot.policy.executionMode === 'shadow'
              ? '현재 단계 (가상 관찰)'
              : '현재 운용 단계'
          : idx >= 3 && autopilot?.phase === 'post_close_done'
            ? '장후 마감 완료'
            : '현재 시간대 (대기)';
      return {
        ...def,
        status: 'active',
        statusLabel: label,
        tone: autopilot?.armed && idx <= 2 ? 'active' : 'healthy',
      };
    }

    return {
      ...def,
      status: 'upcoming',
      statusLabel: '예정 대기',
      tone: 'healthy',
    };
  });

  return {
    stages,
    activeId: activeIndex >= 0 ? baseDefs[activeIndex].id : null,
  };
}

/** 경보 인과 카드 표시 상한(전체 고유 원인 수는 별도 `totalUniqueCauseCount`에 보존). */
const MAX_ALERT_CAUSE_CARDS = 6;

/** 경보 인과 압축 시 참조하는 현재 실시간 방어막·연결 상태 스냅샷 (Major 1: 과거 경보와 현재 방어 상태 분리). */
interface AlertDefenseLiveContext {
  available: boolean;
  shieldsById: ReadonlyMap<DashboardShieldStatus['id'], DashboardShieldStatus>;
  lockedShieldCount: number;
  warningShieldCount: number;
  isDefenseOnlyRest: boolean;
  hasSocketDisconnectEvidence: boolean;
  manualSocketDisconnected: boolean;
  kisConnected: boolean;
}

/**
 * 반복 경보(`×23`, `×4` 등)를 `[원인 클러스터 → 현재 자동 방어 결과 → 권장 확인 행동 1가지]` 인과 카드로 압축한다.
 * - Major 1: 과거 경보 문자열만으로 현재 매수 잠금/REST 전환을 단정하지 않고,
 *   외부 브로커 주문('외부 주문'/'외부 브로커'/'foreign')을 일반 원장·불명 분기보다 먼저 판정해
 *   상단 5중 방어막(`shieldsById`)의 실제 현재 상태와 100% 정합된 현재 방어 결과를 생성한다.
 * - Minor 1: 모든 경보 원인 분기에서 명시적 `status === 'open'`일 때만 '현재 잠금 해제됨 (정상 열림...)'을 표기하고,
 *   `status === 'standby'` 또는 미확정 상태일 때는 '현재 상태 확인 대기'로 분기한다.
 */
function compressAlertsToCauseCards(
  deduped: readonly DedupedImportantAlert[],
  presentationMode: boolean,
  liveCtx: AlertDefenseLiveContext,
): DashboardAlertCauseCard[] {
  const shKill = liveCtx.shieldsById.get('kill-switch');
  const shBuyHalt = liveCtx.shieldsById.get('execution-buy-halt');
  const shProt = liveCtx.shieldsById.get('protective-only-latch');
  const shForeign = liveCtx.shieldsById.get('foreign-order-block');
  const shWsRest = liveCtx.shieldsById.get('ws-rest-reconcile');

  return deduped.slice(0, MAX_ALERT_CAUSE_CARDS).map((item, idx) => {
    const rawTitle = sanitizeDashboardText(item.event.title, '운영 경보');
    const rawDetail = sanitizeDashboardText(item.event.detail, '');
    const combined = `${rawTitle} ${rawDetail}`.toLowerCase();

    let autoDefenseResult = !liveCtx.available
      ? OFFLINE_PENDING_LABEL
      : liveCtx.lockedShieldCount > 0
        ? '현재 안전 방어막 잠금 활성 중 · 상단 5중 방어막에서 차단 원인을 확인하세요'
        : liveCtx.warningShieldCount > 0
          ? '현재 확인 대기 방어막 있음 · 상단 5중 방어막에서 확인 필요 항목을 점검하세요'
          : '현재 활성 방어막 잠금 없음 (읽기 전용 관측 유지) · 과거 운영 경보 이력';
    let recommendedAction = '전체 알림 화면에서 최신 경보 이력을 1회 확인하세요.';
    let actionLabel = '전체 알림(/alerts) 확인';
    let actionHref = item.targetPath || '/alerts';
    let nodeId = 'db-alert-compressor';
    let maskedCategory = item.event.level === 'error' ? '운영 오류 클러스터' : '운영 경고 클러스터';

    // Major 1: 실제 외부 브로커 주문 경보("로컬 원장에 없는 외부 브로커 주문..." 등)에 '원장' 문자열이 포함되므로
    // 외부 주문 분기를 일반 '원장'/'불명' 및 소켓 분기보다 반드시 앞쪽에 배치해 shForeign 상태를 참조한다.
    if (
      combined.includes('외부 주문') ||
      combined.includes('외부 브로커') ||
      combined.includes('foreign')
    ) {
      maskedCategory = '외부 주문 충돌 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (shForeign?.status === 'locked') {
        autoDefenseResult = '현재 foreignOrderBuyBlocked 차단 활성 · 수량 불일치 방지를 위해 신규 매수 차단 중';
      } else if (shForeign?.status === 'open') {
        autoDefenseResult = '현재 잠금 해제됨 (정상 열림 · 외부 충돌 없음) · 과거 외부 주문 경보 이력';
      } else {
        autoDefenseResult = '현재 상태 확인 대기 (외부 주문 차단 미확정) · 과거 외부 주문 경보 이력';
      }
      recommendedAction =
        shForeign?.status === 'locked'
          ? '원장(#paper-ledger)에서 앱 밖에서 발생한 외부 주문 내역을 확인·대조한 뒤 해제하세요.'
          : '원장(#paper-ledger)에서 과거 외부 주문 대조 이력을 확인할 수 있습니다.';
      actionLabel = '원장 확인(/paper) 이동';
      actionHref = '/paper#paper-ledger';
      nodeId = 'db-shield-foreign-order';
    } else if (
      combined.includes('websocket') ||
      combined.includes('소켓') ||
      combined.includes('실시간') ||
      /\bws\b/.test(combined)
    ) {
      maskedCategory = '실시간 소켓·시세 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (liveCtx.isDefenseOnlyRest && shWsRest?.status === 'locked') {
        autoDefenseResult = liveCtx.hasSocketDisconnectEvidence
          ? '현재 방어 전용 REST 전환 활성 (소켓 단절 감지) · 장중 신규 매수 보류 중 (임의 거래 재개 차단)'
          : '현재 방어 전용 REST 전환 활성 · 신규 매수 보류 및 기존 보유 보호 감시 유지 중';
      } else if (liveCtx.manualSocketDisconnected) {
        autoDefenseResult = '현재 수동 시세 단절 대기 상태 (자율 방어 REST 전환 비활성) · 소켓 점검 필요';
      } else if (shWsRest?.status === 'open') {
        autoDefenseResult = '현재 실시간 WS·원장 정상 열림 (방어 REST 전환 비활성) · 과거 소켓 경보 이력';
      } else if (shWsRest?.status === 'standby' && shWsRest.tone === 'warning') {
        autoDefenseResult = '현재 시세·원장 대조 확인 대기 (방어 REST 전환 비활성) · 과거 소켓 경보 이력';
      } else {
        autoDefenseResult = '현재 대기 상태 (방어 REST 전환 비활성) · 과거 소켓 경보 이력';
      }
      recommendedAction = '실시간 대조(#paper-realtime)에서 소켓 연결·점유 상태를 확인하세요.';
      actionLabel = '실시간 대조(/paper) 확인';
      actionHref = '/paper#paper-realtime';
      nodeId = 'db-shield-ws-rest';
    } else if (
      combined.includes('불명') ||
      combined.includes('unknown') ||
      combined.includes('원장') ||
      combined.includes('미확정') ||
      combined.includes('모순')
    ) {
      maskedCategory = '원장·미확정 주문 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (shBuyHalt?.status === 'locked') {
        autoDefenseResult = '현재 executionBuyHalt 매수 잠금 활성 · 동일 종목 중복 매수 전면 차단 중';
      } else if (shBuyHalt?.status === 'open') {
        autoDefenseResult = '현재 잠금 해제됨 (정상 열림 · 체결 이상 없음) · 과거 불명/원장 경보 이력';
      } else {
        autoDefenseResult = '현재 상태 확인 대기 (매수 차단 미확정) · 과거 불명/원장 경보 이력';
      }
      recommendedAction =
        shBuyHalt?.status === 'locked'
          ? '재주문하지 말고 원장(#paper-ledger)에서 KIS 당일 주문과 대조·복구하세요.'
          : shBuyHalt?.status === 'open'
            ? '현재 잠금은 해제되어 있으며 과거 원장 경보 이력은 #paper-ledger에서 확인할 수 있습니다.'
            : '원장(#paper-ledger)에서 현재 미확정 주문 및 체결 대조 상태를 확인하세요.';
      actionLabel = '원장 복구(/paper) 이동';
      actionHref = '/paper#paper-ledger';
      nodeId = 'db-shield-buy-halt';
    } else if (
      combined.includes('긴급정지') ||
      combined.includes('손실') ||
      combined.includes('한도') ||
      combined.includes('위험') ||
      combined.includes('보호매도') ||
      combined.includes('losslatch') ||
      combined.includes('protective') ||
      item.event.target === 'risk'
    ) {
      maskedCategory = '리스크·한도 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (shKill?.status === 'locked') {
        autoDefenseResult = '현재 긴급정지(Kill Switch) 잠금 활성 · 자동·수동 신규 주문 전면 차단 중';
      } else if (shProt?.status === 'locked') {
        autoDefenseResult = '현재 보호매도 전용·손실 래치 잠금 활성 · 신규 매수 차단 및 보유 보호만 유지 중';
      } else if (shKill?.status === 'open' && shProt?.status === 'open') {
        autoDefenseResult = '현재 긴급정지·보호 래치 해제됨 (정상 열림) · 과거 리스크 경보 이력';
      } else {
        autoDefenseResult = '현재 상태 확인 대기 (보호 래치·자율 스냅샷 미확정) · 과거 리스크·한도 경보 이력';
      }
      recommendedAction = '위험 관리(/risk)에서 긴급정지 여부와 일일 손실 한도를 점검하세요.';
      actionLabel = '위험 관리(/risk) 확인';
      actionHref = '/risk';
      nodeId =
        (shProt?.status === 'locked' && shKill?.status !== 'locked') ||
        (shProt?.status === 'standby' &&
          (combined.includes('손실') || combined.includes('한도') || combined.includes('보호')))
          ? 'db-shield-protective-only'
          : 'db-shield-kill-switch';
    } else if (
      combined.includes('전략') ||
      combined.includes('신호') ||
      item.event.target === 'strategies'
    ) {
      maskedCategory = '전략 평가 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (liveCtx.lockedShieldCount > 0) {
        autoDefenseResult = '현재 안전 방어막 잠금 활성 중 · 조건 미충족·차단 전략 발주 보류';
      } else if (liveCtx.warningShieldCount > 0) {
        autoDefenseResult = '현재 방어막 확인 대기 상태 (전략 평가 기록 전용) · 과거 전략 경보 이력';
      } else {
        autoDefenseResult = '현재 활성 방어막 차단 없음 (전략 평가 기록 전용) · 과거 전략 경보 이력';
      }
      recommendedAction = '쉬운 전략(/strategies-easy)에서 전략 실행 조건과 최근 평가 사유를 확인하세요.';
      actionLabel = '쉬운 전략(/strategies-easy)';
      actionHref = '/strategies-easy';
      nodeId = 'db-stage-open-eval';
    } else if (
      combined.includes('연결') ||
      combined.includes('인증') ||
      combined.includes('토큰') ||
      item.event.target === 'settings'
    ) {
      maskedCategory = '연결·인증 경보 클러스터';
      if (!liveCtx.available) {
        autoDefenseResult = OFFLINE_PENDING_LABEL;
      } else if (!liveCtx.kisConnected) {
        autoDefenseResult = '현재 KIS 미연결 상태 · 신규 모의 발주 차단 유지 (DEMO 자동 승격 없음)';
      } else {
        autoDefenseResult = '현재 KIS 연결 복구됨 (정상 연결) · 과거 연결·인증 경보 이력';
      }
      recommendedAction = '연결·설정(/settings)에서 KIS 모의 자격증명과 토큰 상태를 점검하세요.';
      actionLabel = '연결·설정(/settings) 확인';
      actionHref = '/settings';
      nodeId = 'db-ws-rest-feed';
    }

    const causeCluster = presentationMode
      ? `${maskedCategory} #${idx + 1}`
      : rawTitle;
    const repeatBadge = presentationMode
      ? '••회'
      : item.count > 1
        ? `×${item.count}`
        : '1건';
    const envLabel = presentationMode ? '환경 비공개' : item.envLabel;

    return {
      id: `alert-cause-${idx}-${item.event.level}`,
      causeCluster,
      repeatCount: item.count,
      repeatBadge,
      level: item.event.level === 'error' ? 'error' : 'warning',
      levelLabel: item.levelLabel,
      envLabel,
      autoDefenseResult,
      recommendedAction,
      actionLabel,
      actionHref,
      nodeId,
    };
  });
}

/** `/ontology?lens=dashboard` 실시간 총괄 관제 진단 모델을 순수 파생한다. */
export function deriveDashboardLiveDiagnosis(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  presentationMode: boolean,
): DashboardLiveDiagnosis {
  const { state, connection, available } = slice;
  const rawAutopilot = slice.autopilot ?? readAutopilotSnapshot(state);
  const autopilot = available ? rawAutopilot : undefined;
  const hasAutopilotSnapshot = Boolean(autopilot);
  const paperRisk = available ? slice.paperRisk : undefined;
  const realtime = available ? slice.realtime : undefined;
  const performanceSummary = available ? slice.performanceSummary : undefined;
  const stateExt = state as State & {
    executionBuyHalt?: { locked?: boolean };
    foreignOrderBuyBlocked?: boolean;
    protectiveOnlyLatch?: boolean;
    alerting?: AlertingStatusSummary;
  };

  const validServerNow = available
    ? getValidServerNow(
        slice.serverNow ??
          (slice.status.observedAt ? Date.parse(slice.status.observedAt) : null),
      )
    : null;

  const ledgerStatus: 'idle' | 'ready' | 'error' =
    aux.ledger.status ?? (aux.ledger.available ? 'ready' : aux.fetchedAt ? 'error' : 'idle');

  const unresolvedCount = available
    ? (paperRisk?.unresolvedCount ??
      (ledgerStatus === 'ready' ? aux.ledger.sending + aux.ledger.unknown : 0))
    : 0;

  const halted = available && state.risk.halted === true;
  const executionBuyHaltLocked =
    available && (slice.executionBuyHaltLocked ?? stateExt.executionBuyHalt?.locked === true);
  const foreignOrderBuyBlocked =
    available && (slice.foreignOrderBuyBlocked ?? stateExt.foreignOrderBuyBlocked === true);
  const protectiveOnlyLatch =
    available &&
    (slice.protectiveOnlyLatch ??
      (stateExt.protectiveOnlyLatch === true || autopilot?.protectiveOnlyLatch === true));
  const lossLatchLocked = available && autopilot?.lossLatch.locked === true;
  const baselineUnverified = available && autopilot?.baselineUnverified === true;
  const isPhaseHalted = available && autopilot?.phase === 'halted';
  const phaseProtectiveOnly = available && autopilot?.phase === 'protective_only';
  const isDefenseOnlyRest =
    available &&
    (autopilot?.phase === 'defense_only_rest' || autopilot?.wsMode === 'defense_only_rest');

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
    isDefenseOnlyRest;
  const ledgerBuySlotFull = ledgerBuyFlagFalse && ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP;
  const ledgerBuyServerGate = ledgerBuyFlagFalse && !ledgerBuySlotFull && !hasSpecificBuyBlockOrDefer;

  // ── 1) `phase × wsMode` 완전 분기 상태 해석 ──
  const operational = resolveDashboardOperationalState({
    available,
    autopilot,
    halted,
    unresolvedCount,
    executionBuyHaltLocked,
    foreignOrderBuyBlocked,
    lossLatchLocked,
    baselineUnverified,
    protectiveOnlyLatch,
    ledgerBuySlotFull,
    ledgerBuyServerGate,
    presentationMode,
  });

  const phaseMeta = !available
    ? { label: OFFLINE_PENDING_LABEL, tone: 'warn' as CockpitTone }
    : autopilot
      ? AUTOPILOT_PHASE_META[autopilot.phase]
      : { label: '스냅샷 확인 대기', tone: 'warn' as CockpitTone };
  const wsMeta = !available
    ? { label: OFFLINE_PENDING_LABEL, tone: 'warn' as CockpitTone }
    : autopilot
      ? AUTOPILOT_WS_MODE_META[autopilot.wsMode]
      : { label: '스냅샷 확인 대기', tone: 'warn' as CockpitTone };

  const phaseLabel = !available
    ? OFFLINE_PENDING_LABEL
    : presentationMode
      ? '운용 단계 비공개'
      : phaseMeta.label;
  const wsModeLabel = !available
    ? OFFLINE_PENDING_LABEL
    : presentationMode
      ? '소켓 모드 비공개'
      : wsMeta.label;
  const executionModeLabel = !available
    ? OFFLINE_PENDING_LABEL
    : presentationMode
      ? '운용 모드 비공개'
      : autopilot
        ? AUTOPILOT_EXECUTION_MODE_LABELS[autopilot.policy.executionMode]
        : '미연결 · 확인 대기';

  const armBlocks = !available || !autopilot
    ? []
    : evaluateArmBlocks({
        available,
        state,
        autopilot,
        paperRisk,
        localUnresolvedCount: ledgerStatus === 'ready' ? aux.ledger.sending + aux.ledger.unknown : 0,
      });

  const armStatusLabel = !available
    ? OFFLINE_PENDING_LABEL
    : !hasAutopilotSnapshot
      ? '가동 확인 대기 (스냅샷 미연결)'
      : autopilot?.armed
        ? presentationMode
          ? '자율 가동 중 (비공개)'
          : `자율 가동 중 (${phaseMeta.label})`
        : armBlocks.length > 0
          ? `가동 차단 (${formatOntologyCount(armBlocks.length, '건', presentationMode)})`
          : presentationMode
            ? '비가동 대기 (비공개)'
            : '비가동 대기 (차단 0건)';

  // ── 2) 하루 자동매매 6단계 운용 타임라인 ──
  const hasAnyHardBlock =
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    isPhaseHalted ||
    ledgerBuySlotFull;
  const isProtectiveOrDefense =
    protectiveOnlyLatch || phaseProtectiveOnly || isDefenseOnlyRest || baselineUnverified;

  const timeline = buildDailySixStageTimeline({
    available,
    autopilot,
    validServerNow,
    hasAnyHardBlock,
    isProtectiveOrDefense,
    aiAlphaAvailable: aux.aiAlpha.available,
    aiAlphaAsOfDate: aux.aiAlpha.asOfDate,
  });

  // ── 3) 5중 안전 방어막 (Hard Gate Shield) — 오프라인 시 5종 전부 '확인 대기 (오프라인)' 통일 ──
  const ordersFresh = evaluateOrdersFreshness(available, paperRisk, validServerNow);
  const realtimeGate = evaluateRealtimeGate(available, realtime, validServerNow);
  // Minor 3: 실시간 소켓 단절·오류 실근거 여부를 별도로 판정해 폐장 직후 등 비단절 defense_only_rest를 단절로 오표시하지 않는다.
  const hasSocketDisconnectEvidence =
    available &&
    (realtime?.phase === 'error' || realtime?.phase === 'disconnected');
  const manualSocketDisconnected = !isDefenseOnlyRest && hasSocketDisconnectEvidence;

  const buildFiveShields = (): DashboardShieldStatus[] => {
    if (!available) {
      return [
        {
          id: 'kill-switch',
          title: '긴급정지 (Kill Switch)',
          codeName: 'state.risk.halted',
          status: 'offline',
          statusBadge: OFFLINE_PENDING_LABEL,
          tone: 'warning',
          plainExplanation: '서버 연결이 끊어져 긴급정지 스위치 상태를 확인할 수 없습니다.',
          resolutionGuide: '로컬 서버 연결을 복구한 뒤 /risk에서 긴급정지 상태를 확인하세요.',
          actionLabel: '위험 관리(/risk)',
          actionHref: '/risk',
          nodeId: 'db-shield-kill-switch',
        },
        {
          id: 'execution-buy-halt',
          title: '신규 매수 차단 (executionBuyHalt)',
          codeName: 'executionBuyHalt · unresolved',
          status: 'offline',
          statusBadge: OFFLINE_PENDING_LABEL,
          tone: 'warning',
          plainExplanation: '서버 오프라인 상태에서는 체결 이상 및 미확정 주문 잠금 여부를 확인할 수 없습니다.',
          resolutionGuide: '서버 복구 후 /paper#paper-ledger에서 원장 상태를 확인하세요.',
          actionLabel: '주문 원장(/paper)',
          actionHref: '/paper#paper-ledger',
          nodeId: 'db-shield-buy-halt',
        },
        {
          id: 'protective-only-latch',
          title: '보호매도 전용 래치 (protectiveOnlyLatch)',
          codeName: 'protectiveOnlyLatch · lossLatch',
          status: 'offline',
          statusBadge: OFFLINE_PENDING_LABEL,
          tone: 'warning',
          plainExplanation: '서버 연결이 끊어져 보호매도 전용 및 일일 손실 래치 상태를 확인할 수 없습니다.',
          resolutionGuide: '서버 복구 후 /paper#paper-autopilot에서 래치 상태를 확인하세요.',
          actionLabel: '자율 관제판(/paper)',
          actionHref: '/paper#paper-autopilot',
          nodeId: 'db-shield-protective-only',
        },
        {
          id: 'foreign-order-block',
          title: '외부 주문 충돌 차단 (foreignOrderBuyBlocked)',
          codeName: 'foreignOrderBuyBlocked',
          status: 'offline',
          statusBadge: OFFLINE_PENDING_LABEL,
          tone: 'warning',
          plainExplanation: '서버 연결이 끊어져 외부 주문 감지 차단 여부를 확인할 수 없습니다.',
          resolutionGuide: '서버 복구 후 /paper#paper-ledger에서 원장을 대조하세요.',
          actionLabel: '원장 대조(/paper)',
          actionHref: '/paper#paper-ledger',
          nodeId: 'db-shield-foreign-order',
        },
        {
          id: 'ws-rest-reconcile',
          title: 'KIS 실시간 소켓 / REST 원장 대조',
          codeName: 'wsMode · REST 대조',
          status: 'offline',
          statusBadge: OFFLINE_PENDING_LABEL,
          tone: 'warning',
          plainExplanation: '서버 연결이 끊어져 실시간 소켓 및 REST 원장 대조 상태를 확인할 수 없습니다.',
          resolutionGuide: '서버 복구 후 /paper#paper-realtime 및 /settings 연결을 점검하세요.',
          actionLabel: '실시간 대조(/paper)',
          actionHref: '/paper#paper-realtime',
          nodeId: 'db-shield-ws-rest',
        },
      ];
    }

    const buyHaltActive = executionBuyHaltLocked || unresolvedCount > 0;
    const protectiveActive = protectiveOnlyLatch || phaseProtectiveOnly || lossLatchLocked || baselineUnverified;

    // Major 2: 방어막 5 (KIS 실시간 소켓 / REST 원장 대조)
    // - 자율 방어 전용 REST 전환은 실제 autopilot phase/wsMode(defense_only_rest)로만 판정한다.
    // - 수동/비무장 소켓 단절(realtime.phase === 'disconnected' | 'error')은 자율 REST 전환으로 오인하지 않는다.
    // - phase=live_ws && wsMode=live_ws라도 realtimeGate.ready(시세 신선도·주문허용)와 ordersFresh.ordersKnown(60초 원장 대조)이
    //   모두 확인된 경우에만 'open'('열림 · 실시간 WS 감시 정상')을 반환하고, 미확인·만료 시 'standby'로 분리한다.
    let wsShieldStatus: DashboardShieldStatus['status'] = 'standby';
    let wsShieldBadge = '대기 · 휴장/개장 전 대기';
    let wsShieldTone: LiveHealthTone = 'healthy';
    let wsShieldExplanation =
      '현재 휴장·개장 전 또는 비가동 구간으로 실시간 소켓 대기 상태입니다(장애 아님).';
    let wsShieldGuide =
      '실시간 대조·소켓 점유 상태는 /paper#paper-realtime에서 확인할 수 있습니다.';

    if (isDefenseOnlyRest) {
      wsShieldStatus = 'locked';
      wsShieldBadge = '잠금 · 방어 전용 REST 전환';
      wsShieldTone = 'alert';
      wsShieldExplanation = hasSocketDisconnectEvidence
        ? '실시간 소켓 단절·오류가 감지되어 방어 전용 REST 모드로 전환했으며 신규 매수를 보류하고 기존 보유 보호 감시만 유지 중입니다.'
        : '방어 전용 REST 모드로 운용 중이며 신규 매수를 보류하고 기존 보유 보호 감시만 유지 중입니다.';
      wsShieldGuide =
        '/paper#paper-realtime 및 /settings에서 실시간 연결과 REST 원장 대조를 점검하세요.';
    } else if (manualSocketDisconnected) {
      wsShieldStatus = 'standby';
      wsShieldBadge =
        realtime?.phase === 'error'
          ? '대기 · 수동 소켓 오류 (자율 미전환)'
          : '대기 · 수동 시세 단절 (자율 미전환)';
      wsShieldTone = 'warning';
      wsShieldExplanation =
        '수동 실시간 소켓이 단절·오류 상태이나 자율 모의매매는 방어 전용 REST로 전환되지 않았습니다(자율 미가동 또는 별도 세션).';
      wsShieldGuide =
        '/paper#paper-realtime에서 수동 실시간 연결 상태와 REST 원장 대조를 점검하세요.';
    } else if (autopilot?.phase === 'live_ws' && autopilot.wsMode === 'live_ws') {
      if (realtimeGate.ready && ordersFresh.ordersKnown) {
        wsShieldStatus = 'open';
        wsShieldBadge = '열림 · 실시간 WS 감시 정상';
        wsShieldTone = 'active';
        wsShieldExplanation =
          '실시간 WebSocket 시세(신선도·주문허용 확인)와 60초 이내 REST 원장 대조가 모두 정상 연결되어 있습니다.';
      } else if (!realtimeGate.ready && !ordersFresh.ordersKnown) {
        wsShieldStatus = 'standby';
        wsShieldBadge = '대기 · 시세·원장 대조 확인 필요';
        wsShieldTone = 'warning';
        wsShieldExplanation =
          '자율 단계는 live_ws이나 실시간 시세 신선도(또는 주문허용)와 60초 이내 REST 원장 대조가 모두 미확인/만료 상태입니다.';
        wsShieldGuide =
          '/paper#paper-realtime 및 /paper#paper-broker에서 시세와 당일 주문을 최신 대조하세요.';
      } else if (!realtimeGate.ready) {
        wsShieldStatus = 'standby';
        wsShieldBadge = '대기 · 시세 신선도 확인 필요';
        wsShieldTone = 'warning';
        wsShieldExplanation =
          '60초 이내 REST 원장 대조는 최신이나 실시간 WebSocket 시세 신선도 또는 주문허용 상태가 미확인/만료되었습니다.';
        wsShieldGuide =
          '/paper#paper-realtime에서 실시간 시세 수신 신선도를 확인하세요.';
      } else {
        wsShieldStatus = 'standby';
        wsShieldBadge = '대기 · 원장 대조 갱신 필요';
        wsShieldTone = 'warning';
        wsShieldExplanation =
          '실시간 WebSocket 시세는 신선하나 60초 이내 REST 당일 주문 원장 대조가 미확인/만료 상태입니다.';
        wsShieldGuide =
          '/paper#paper-broker에서 계좌·당일 주문 원장을 최신 대조하세요.';
      }
    } else if (!hasAutopilotSnapshot) {
      if (realtimeGate.ready && ordersFresh.ordersKnown) {
        wsShieldStatus = 'open';
        wsShieldBadge = '열림 · 실시간 시세·원장 확인';
        wsShieldTone = 'active';
        wsShieldExplanation =
          '실시간 시세 신선도와 60초 이내 REST 원장 대조가 확인되었습니다(자율 스냅샷 별도 확인 대기).';
      } else if (realtimeGate.ready && !ordersFresh.ordersKnown) {
        wsShieldStatus = 'standby';
        wsShieldBadge = '대기 · 원장 대조 갱신 필요';
        wsShieldTone = 'warning';
        wsShieldExplanation =
          '실시간 시세는 확인되었으나 60초 이내 REST 당일 주문 원장 대조와 자율 스냅샷 확인이 필요합니다.';
        wsShieldGuide =
          '/paper#paper-broker에서 계좌·당일 주문 원장을 대조하세요.';
      } else {
        wsShieldStatus = 'standby';
        wsShieldBadge = '대기 · 스냅샷 확인 대기';
        wsShieldTone = 'healthy';
        wsShieldExplanation =
          '자율 스냅샷 수신 전으로 실시간 소켓 및 REST 원장 대조 확인 대기 상태입니다.';
      }
    } else if (autopilot?.wsMode === 'connecting' || autopilot?.phase === 'arming') {
      wsShieldStatus = 'standby';
      wsShieldBadge = '대기 · 실시간 구독 중';
      wsShieldTone = 'healthy';
      wsShieldExplanation =
        '실시간 WebSocket 구독 및 초기 원장 대조를 진행 중입니다(장애 아님).';
    } else if (autopilot?.phase === 'post_close_done') {
      wsShieldStatus = 'standby';
      wsShieldBadge = '대기 · 장후 마감 완료';
      wsShieldTone = 'healthy';
      wsShieldExplanation =
        '장후 마감 완료 구간으로 실시간 소켓 대기 상태입니다(장애 아님).';
    }

    return [
      {
        id: 'kill-switch',
        title: '긴급정지 (Kill Switch)',
        codeName: 'state.risk.halted',
        status: halted ? 'locked' : 'open',
        statusBadge: halted ? '잠금 · 긴급정지 ON' : '열림 · 긴급정지 꺼짐',
        tone: halted ? 'alert' : 'active',
        plainExplanation: halted
          ? '전역 긴급정지가 켜져 자동·수동 신규 주문이 전부 잠겨 있습니다.'
          : '전역 긴급정지가 꺼져 있으며 언제든 /risk에서 즉시 잠글 수 있습니다.',
        resolutionGuide: halted
          ? '위험 관리(/risk)에서 정지 원인을 점검한 뒤 해제하세요.'
          : '비상 시 /risk에서 즉시 신규 주문을 전면 차단할 수 있습니다.',
        actionLabel: '위험 관리(/risk)',
        actionHref: '/risk',
        nodeId: 'db-shield-kill-switch',
      },
      {
        id: 'execution-buy-halt',
        title: '신규 매수 차단 (executionBuyHalt)',
        codeName: 'executionBuyHalt · unresolved',
        status: buyHaltActive ? 'locked' : 'open',
        statusBadge: buyHaltActive
          ? unresolvedCount > 0
            ? `잠금 · 불명/전송 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`
            : '잠금 · executionBuyHalt ON'
          : '열림 · 체결 이상 없음',
        tone: buyHaltActive ? 'alert' : 'active',
        plainExplanation: buyHaltActive
          ? '응답 불명 주문 또는 체결 이상이 감지되어 중복 매수를 막기 위해 신규 매수가 잠겨 있습니다.'
          : '미확정(응답 불명·전송 중) 주문과 체결 모순이 감지되지 않았습니다.',
        resolutionGuide: buyHaltActive
          ? '재주문 금지 · /paper#paper-ledger에서 원장과 KIS 당일 주문을 대조·복구하세요.'
          : '원장 상태는 /paper#paper-ledger에서 언제든 대조할 수 있습니다.',
        actionLabel: '원장 복구(/paper)',
        actionHref: '/paper#paper-ledger',
        nodeId: 'db-shield-buy-halt',
      },
      {
        id: 'protective-only-latch',
        title: '보호매도 전용 래치 (protectiveOnlyLatch)',
        codeName: 'protectiveOnlyLatch · lossLatch',
        status: protectiveActive ? 'locked' : !hasAutopilotSnapshot ? 'standby' : 'open',
        statusBadge: protectiveActive
          ? lossLatchLocked
            ? '잠금 · 일손실 한도 도달'
            : baselineUnverified
              ? '잠금 · 기준자산 미확인'
              : '잠금 · 보호매도 전용'
          : !hasAutopilotSnapshot
            ? '대기 · 스냅샷 확인 대기'
            : '열림 · 보호 전용 비활성',
        tone: protectiveActive ? (lossLatchLocked ? 'alert' : 'warning') : !hasAutopilotSnapshot ? 'warning' : 'active',
        plainExplanation: protectiveActive
          ? '신규 매수가 차단되고 기존 보유 종목의 손절·보호매도 감시만 허용된 상태입니다.'
          : !hasAutopilotSnapshot
            ? '자율 스냅샷 수신 전으로 보호매도 전용 래치 상태를 확인 대기 중입니다.'
            : '일일 손실 한도 래치 및 보호매도 전용 전환이 발동하지 않은 상태입니다.',
        resolutionGuide: protectiveActive
          ? '/risk에서 당일 손실 한도를 확인하고 /paper#paper-autopilot에서 보호 상태를 점검하세요.'
          : '손실 한도 정책은 /risk 및 /paper#paper-autopilot에서 확인할 수 있습니다.',
        actionLabel: '자율 관제판(/paper)',
        actionHref: '/paper#paper-autopilot',
        nodeId: 'db-shield-protective-only',
      },
      {
        id: 'foreign-order-block',
        title: '외부 주문 충돌 차단 (foreignOrderBuyBlocked)',
        codeName: 'foreignOrderBuyBlocked',
        status: foreignOrderBuyBlocked ? 'locked' : 'open',
        statusBadge: foreignOrderBuyBlocked ? '잠금 · 외부 주문 감지' : '열림 · 외부 충돌 없음',
        tone: foreignOrderBuyBlocked ? 'warning' : 'active',
        plainExplanation: foreignOrderBuyBlocked
          ? '앱 바깥에서 발생한 외부 주문이 감지되어 수량 불일치를 막기 위해 자동 매수가 차단되었습니다.'
          : '앱 밖 외부 주문으로 인한 원장 충돌 차단이 감지되지 않았습니다.',
        resolutionGuide: foreignOrderBuyBlocked
          ? '/paper#paper-ledger에서 외부 주문 내역을 확인·대조한 뒤 해제하세요.'
          : '외부 주문 대조 현황은 /paper#paper-ledger에서 확인할 수 있습니다.',
        actionLabel: '원장 대조(/paper)',
        actionHref: '/paper#paper-ledger',
        nodeId: 'db-shield-foreign-order',
      },
      {
        id: 'ws-rest-reconcile',
        title: 'KIS 실시간 소켓 / REST 원장 대조',
        codeName: 'wsMode · REST 60초 대조',
        status: wsShieldStatus,
        statusBadge: wsShieldBadge,
        tone: wsShieldTone,
        plainExplanation: wsShieldExplanation,
        resolutionGuide: wsShieldGuide,
        actionLabel: '실시간 대조(/paper)',
        actionHref: '/paper#paper-realtime',
        nodeId: 'db-shield-ws-rest',
      },
    ];
  };

  const shields = buildFiveShields();
  const lockedShieldCount = shields.filter(s => s.status === 'locked').length;
  // R2 Major 2: 잠금(locked)은 아니지만 시세·원장·스냅샷·수동 단절 등으로 확인이 필요한 경고 대기 방어막도 함께 집계한다.
  const warningShieldCount = available
    ? shields.filter(s => s.status !== 'locked' && s.tone === 'warning').length
    : 0;
  const shieldsById = new Map(shields.map(sh => [sh.id, sh]));
  const wsShield = shieldsById.get('ws-rest-reconcile');
  const wsWarningStandby = available && wsShield?.status === 'standby' && wsShield.tone === 'warning';

  // ── 4) KIS 모의 계좌 요약 vs DEMO 합성 계좌 요약 엄격 분리 (KIS 미조회 시 DEMO 폴백 절대 금지) ──
  const buildKisAccount = (): DashboardKisAccountSummary => {
    if (!available) {
      return {
        accountState: 'offline',
        statusBadge: OFFLINE_PENDING_LABEL,
        tone: 'warning',
        totalReturnPctDisplay: OFFLINE_PENDING_LABEL,
        dailyPnlDisplay: OFFLINE_PENDING_LABEL,
        equityDisplay: OFFLINE_PENDING_LABEL,
        cashDisplay: OFFLINE_PENDING_LABEL,
        pendingOrdersDisplay: OFFLINE_PENDING_LABEL,
        unresolvedOrdersDisplay: OFFLINE_PENDING_LABEL,
        holdingsCountDisplay: OFFLINE_PENDING_LABEL,
        freshnessNote: OFFLINE_PENDING_LABEL,
        actionLabel: '연결·설정(/settings)',
        actionHref: '/settings',
      };
    }

    const kisBalance = connection.balance;
    const accountState: DashboardKisAccountSummary['accountState'] = kisBalance
      ? 'queried'
      : connection.failure || connection.status.phase === 'error'
        ? 'failed'
        : 'unqueried';

    const freshness = describeAccountBalanceFreshness(available, connection, autopilot);
    const kisPositions = kisBalance?.positions ?? [];

    if (accountState !== 'queried') {
      const isFailed = accountState === 'failed';
      return {
        accountState,
        statusBadge: isFailed ? '조회 실패' : KIS_UNQUERIED_LABEL,
        tone: isFailed ? 'alert' : 'healthy',
        totalReturnPctDisplay: presentationMode ? '•••%' : KIS_UNQUERIED_LABEL,
        dailyPnlDisplay: presentationMode ? '••••' : KIS_UNQUERIED_LABEL,
        equityDisplay: presentationMode ? '••••' : KIS_UNQUERIED_LABEL,
        cashDisplay: presentationMode ? '••••' : KIS_UNQUERIED_LABEL,
        pendingOrdersDisplay: presentationMode
          ? '••건'
          : ordersFresh.ordersKnown && ordersFresh.pendingCount !== null
            ? `${ordersFresh.pendingCount}건`
            : KIS_UNQUERIED_LABEL,
        unresolvedOrdersDisplay: presentationMode
          ? '••건'
          : paperRisk
            ? `${paperRisk.unresolvedCount}건`
            : ledgerStatus === 'ready'
              ? `${aux.ledger.sending + aux.ledger.unknown}건`
              : KIS_UNQUERIED_LABEL,
        holdingsCountDisplay: presentationMode ? '••종목' : KIS_UNQUERIED_LABEL,
        freshnessNote: isFailed
          ? 'KIS 모의 잔고 조회 실패 (DEMO 수치로 대체하지 않음)'
          : 'KIS 모의 잔고 미조회 (DEMO 계좌 수치와 엄격 분리)',
        actionLabel: isFailed ? '연결 점검(/settings)' : 'KIS 조회(/paper)',
        actionHref: isFailed ? '/settings' : '/paper#paper-broker',
      };
    }

    const totalReturnFmt = formatSignedPct(performanceSummary?.totalReturnPct, '관측 전');
    const rawDailyWon =
      performanceSummary?.dailyPnlWon ??
      (paperRisk?.baselineEquity != null && kisBalance?.totalEquity != null
        ? Math.round(kisBalance.totalEquity - paperRisk.baselineEquity)
        : null);
    const dailyWonFmt =
      rawDailyWon !== null ? formatSignedWon(rawDailyWon) : { text: KIS_UNQUERIED_LABEL, tone: '' as const };

    return {
      accountState: 'queried',
      statusBadge: presentationMode
        ? '조회 완료 (비공개)'
        : sanitizeDashboardText(freshness.hudFreshLabel, 'KIS 조회 완료'),
      tone: mapCockpitTone(freshness.hudTone),
      totalReturnPctDisplay: presentationMode ? '•••%' : totalReturnFmt.text,
      dailyPnlDisplay: presentationMode ? '••••' : dailyWonFmt.text,
      equityDisplay: formatOntologyWon(kisBalance?.totalEquity, presentationMode),
      cashDisplay: formatOntologyWon(kisBalance?.cash, presentationMode),
      pendingOrdersDisplay: presentationMode
        ? '••건'
        : ordersFresh.ordersKnown && ordersFresh.pendingCount !== null
          ? `${ordersFresh.pendingCount}건`
          : KIS_UNQUERIED_LABEL,
      unresolvedOrdersDisplay: presentationMode
        ? '••건'
        : `${unresolvedCount}건`,
      holdingsCountDisplay: formatOntologyCount(kisPositions.length, '종목', presentationMode),
      freshnessNote: presentationMode
        ? 'KIS 모의 전용 스냅샷 (수치 비공개)'
        : `KIS 모의 전용 (${sanitizeDashboardText(freshness.hudFreshLabel, '확인됨')}) · DEMO와 분리`,
      actionLabel: '대시보드 KIS(/dashboard)',
      actionHref: '/dashboard',
    };
  };

  const buildDemoAccount = (): DashboardDemoAccountSummary => {
    if (!available) {
      return {
        statusBadge: OFFLINE_PENDING_LABEL,
        tone: 'warning',
        equityDisplay: OFFLINE_PENDING_LABEL,
        pnlDisplay: OFFLINE_PENDING_LABEL,
        cashDisplay: OFFLINE_PENDING_LABEL,
        pendingOrdersDisplay: OFFLINE_PENDING_LABEL,
        activeStrategiesDisplay: OFFLINE_PENDING_LABEL,
        holdingsCountDisplay: OFFLINE_PENDING_LABEL,
        actionLabel: '대시보드(/dashboard)',
        actionHref: '/dashboard',
      };
    }

    const demoVal = portfolioValue(
      state.cash,
      state.positions.map(p => ({
        ...p,
        name: state.instruments.find(s => s.code === p.code)?.name ?? p.code,
        price: state.instruments.find(s => s.code === p.code)?.price ?? null,
      })),
    );
    const demoPendingCount = state.orders.filter(o => o.status === 'pending').length;
    const demoStrategies = state.strategies.filter(s => s.environment !== 'kis-paper');
    const demoActiveStrategies = demoStrategies.filter(s => s.active).length;
    const demoPnlFmt = formatSignedWon(demoVal.profit);

    return {
      statusBadge: presentationMode ? 'DEMO 합성 (비공개)' : 'DEMO 합성 · 로컬 원장',
      tone: 'healthy',
      equityDisplay: formatOntologyWon(demoVal.total, presentationMode),
      pnlDisplay: presentationMode ? '••••' : demoPnlFmt.text,
      cashDisplay: formatOntologyWon(demoVal.cash, presentationMode),
      pendingOrdersDisplay: formatOntologyCount(demoPendingCount, '건', presentationMode),
      activeStrategiesDisplay: formatOntologyRatio(
        demoActiveStrategies,
        demoStrategies.length,
        presentationMode,
        '개',
      ),
      holdingsCountDisplay: formatOntologyCount(
        state.positions.filter(p => p.qty > 0).length,
        '종목',
        presentationMode,
      ),
      actionLabel: '대시보드(/dashboard)',
      actionHref: '/dashboard',
    };
  };

  const kisAccount = buildKisAccount();
  const demoAccount = buildDemoAccount();

  // ── 5) 반복 경보 인과 압축기 (Major 1: 현재 shields와 100% 정합 · Minor 4: 전체 고유 원인 수 분리 표기) ──
  const dedupedImportant = available ? dedupeImportantAlerts(state.events) : [];
  const totalImportantEventCount = available
    ? state.events.filter(e => e.level !== 'info').length
    : 0;
  const totalUniqueCauseCount = dedupedImportant.length;
  const alertCards = available
    ? compressAlertsToCauseCards(dedupedImportant, presentationMode, {
        available,
        shieldsById,
        lockedShieldCount,
        warningShieldCount,
        isDefenseOnlyRest,
        hasSocketDisconnectEvidence,
        manualSocketDisconnected,
        kisConnected: connection.connected,
      })
    : [];

  const isAlertListTruncated = totalUniqueCauseCount > alertCards.length;
  const alertSummaryBadge = !available
    ? OFFLINE_PENDING_LABEL
    : totalUniqueCauseCount > 0
      ? presentationMode
        ? isAlertListTruncated
          ? '고유 원인 ••건 중 상위 ••건 표시'
          : `원인 클러스터 ${formatOntologyCount(totalUniqueCauseCount, '건', true)}`
        : isAlertListTruncated
          ? `반복 경보 ${totalImportantEventCount}건 → 고유 원인 ${totalUniqueCauseCount}건 중 상위 ${alertCards.length}건 표시`
          : `반복 경보 ${totalImportantEventCount}건 → 고유 원인 ${totalUniqueCauseCount}건 압축`
      : presentationMode
        ? '중요 경보 비공개 (••건)'
        : '중요 경보 0건 · 정상';

  const alertSummaryTone: LiveHealthTone = !available
    ? 'warning'
    : alertCards.some(c => c.level === 'error')
      ? 'alert'
      : alertCards.length > 0
        ? 'warning'
        : 'active';

  const alertEmptyMessage = !available
    ? '로컬 서버 연결이 끊어져 반복 경보 현황을 확인할 수 없습니다 — 확인 대기 (오프라인)'
    : presentationMode
      ? '발표 마스킹 ON — 실시간 경보 원문과 건수가 비공개 처리됩니다. 상단 4D 시나리오에서 가상 압축 예시를 재생할 수 있습니다.'
      : '현재 발생한 오류·경고 반복 경보가 없습니다 (실시간 0건 · 임의 예시 미표시). 상단 4D 시나리오에서 소켓 단절(×23) 압축 예시를 가상 재생할 수 있습니다.';

  const alertingInfo = available ? stateExt.alerting : undefined;
  const alertingChannelNote = !available
    ? OFFLINE_PENDING_LABEL
    : !alertingInfo
      ? '알림 채널 요약 대기'
      : presentationMode
        ? '외부 알림 채널 상태 비공개'
        : alertingInfo.enabled
          ? `알림 채널 활성 · 전송 ${alertingInfo.sentCount}건 · 억제 ${alertingInfo.suppressedCount}건 · 실패 ${alertingInfo.failedCount}건`
          : '외부 알림 웹훅 비활성 (앱 내 알림 원장 기록 중)';

  // ── 6) 최상단 총괄 헤드라인 (발표 모드 armed 비-live_ws 문구 중립화 100% 정합) ──
  let headlineTone: LiveHealthTone = operational.phasePlainTone;
  let headlineBadge: string = operational.phasePlainBadge;
  let headlineNow =
    '하루 자동매매 6단계, 5중 안전 방어막, KIS/DEMO 분리 계좌, 반복 경보 압축 상태를 실시간 읽기 전용으로 관제 중입니다.';
  let headlineNextLabel = '대시보드 홈(/dashboard) 열기';
  let headlineNextHref = '/dashboard';

  if (!available) {
    headlineTone = 'warning';
    headlineBadge = OFFLINE_PENDING_LABEL;
    headlineNow =
      '로컬 서버 연결이 확인되지 않아 모든 타임라인·방어막·계좌·경보 카드를 확인 대기 (오프라인) 상태로 잠갔습니다.';
    headlineNextLabel = '연결·설정(/settings) 점검';
    headlineNextHref = '/settings';
  } else if (halted) {
    headlineTone = 'alert';
    headlineBadge = '긴급정지 작동 · 신규 매수 차단';
    headlineNow =
      '전역 긴급정지(Kill Switch)가 켜져 모든 자동·수동 신규 주문이 차단된 상태입니다. /risk에서 해제 조건을 확인하세요.';
    headlineNextLabel = '위험 관리(/risk) 확인';
    headlineNextHref = '/risk';
  } else if (unresolvedCount > 0 || executionBuyHaltLocked) {
    headlineTone = 'alert';
    headlineBadge = '신규 매수 차단 (executionBuyHalt)';
    headlineNow =
      '미확정 주문 또는 체결 이상이 감지되어 중복 매수를 막기 위해 executionBuyHalt 방어막이 잠겨 있습니다. 재주문하지 말고 원장을 대조하세요.';
    headlineNextLabel = '원장 복구(#paper-ledger) 이동';
    headlineNextHref = '/paper#paper-ledger';
  } else if (lossLatchLocked || protectiveOnlyLatch || phaseProtectiveOnly) {
    headlineTone = lossLatchLocked ? 'alert' : 'warning';
    headlineBadge = lossLatchLocked ? '일손실 한도 도달 · 보호매도 전용' : '보호매도 전용 전환';
    headlineNow =
      '추가 신규 매수가 차단되고 기존 보유 종목의 손절·보호매도 감시만 유지 중입니다.';
    headlineNextLabel = '자율 관제판(#paper-autopilot)';
    headlineNextHref = '/paper#paper-autopilot';
  } else if (foreignOrderBuyBlocked) {
    headlineTone = 'warning';
    headlineBadge = '외부 주문 충돌 · 신규 매수 차단';
    headlineNow =
      '앱 외부에서 발생한 주문이 감지되어 수량 불일치 방지를 위해 자동 매수가 차단되었습니다. 원장에서 외부 주문을 확인하세요.';
    headlineNextLabel = '원장 대조(#paper-ledger)';
    headlineNextHref = '/paper#paper-ledger';
  } else if (isDefenseOnlyRest) {
    headlineTone = 'warning';
    headlineBadge = hasSocketDisconnectEvidence
      ? '소켓 단절 · 방어 전용 REST 전환'
      : '방어 전용 REST 전환 · 신규 매수 보류';
    headlineNow = hasSocketDisconnectEvidence
      ? '실시간 WebSocket 단절·오류가 감지되어 신규 매수를 차단하고 방어 전용 REST 감시로 전환했습니다.'
      : '방어 전용 REST 모드로 운용 중이며 신규 매수를 보류하고 기존 보유 보호 감시만 유지 중입니다.';
    headlineNextLabel = '실시간 대조(#paper-realtime)';
    headlineNextHref = '/paper#paper-realtime';
  } else if (isPhaseHalted && autopilot?.haltReason) {
    const haltMeta = AUTOPILOT_HALT_GUIDANCE[autopilot.haltReason];
    headlineTone = 'alert';
    headlineBadge = `${haltMeta.title} (강제 정지)`;
    headlineNow = haltMeta.description;
    headlineNextLabel = haltMeta.actionLabel;
    headlineNextHref = haltMeta.actionHref.startsWith('#') ? `/paper${haltMeta.actionHref}` : haltMeta.actionHref;
  } else if (autopilot?.armed) {
    if (operational.isActivelyMonitoringLiveWs) {
      if (warningShieldCount > 0) {
        // R2 Major 2: live_ws 구간이라도 시세 신선도 만료 또는 60초 원장 대조 미확인 등 경고 대기 방어막이 있으면
        // 상단 배너가 '5중 방어막 정상'으로 단정되지 않고 확인 필요 경고 상태를 표시한다.
        headlineTone = 'warning';
        headlineBadge = presentationMode
          ? '장중 실시간 운용 · 시세·원장 확인 필요 (비공개)'
          : wsWarningStandby
            ? '장중 실시간 운용 · 시세·원장 확인 필요'
            : `장중 실시간 운용 · 방어막 확인 필요 ${warningShieldCount}건`;
        if (wsWarningStandby && !realtimeGate.ready && !ordersFresh.ordersKnown) {
          headlineNow =
            '자율 단계는 live_ws이나 실시간 시세 신선도(또는 주문허용)와 60초 이내 REST 원장 대조가 모두 확인 대기 상태입니다. 시세와 당일 주문을 최신 대조하세요.';
        } else if (wsWarningStandby && !realtimeGate.ready) {
          headlineNow =
            '자율 단계는 live_ws이나 실시간 WebSocket 시세 신선도 또는 주문허용 상태가 확인 대기 중입니다. 실시간 연결 상태를 점검하세요.';
        } else if (wsWarningStandby && !ordersFresh.ordersKnown) {
          headlineNow =
            '실시간 WebSocket 시세는 수신 중이나 60초 이내 REST 당일 주문 원장 대조가 미확인·만료 상태입니다. 당일 주문을 최신 대조하세요.';
        } else {
          headlineNow =
            '자율 모의매매가 장중 실시간 운용 중이나 확인 대기 중인 방어막이 있습니다. 아래 5중 안전 방어막 상세를 점검하세요.';
        }
        headlineNextLabel =
          wsWarningStandby && realtimeGate.ready && !ordersFresh.ordersKnown
            ? '원장 대조(#paper-broker)'
            : '실시간 대조(#paper-realtime)';
        headlineNextHref =
          wsWarningStandby && realtimeGate.ready && !ordersFresh.ordersKnown
            ? '/paper#paper-broker'
            : '/paper#paper-realtime';
      } else {
        headlineTone = 'active';
        headlineBadge = presentationMode
          ? '장중 실시간 운용 중 (비공개)'
          : '장중 실시간 운용 · 5중 방어막 정상';
        headlineNow = presentationMode
          ? '자율 모의매매가 장중 실시간 운용 중입니다(수치·전략명 비공개). 5중 안전 방어막이 한도 내 주문을 감시하고 있습니다.'
          : `자율 모의매매가 "${executionModeLabel}" 모드로 장중 실시간 운용 중이며 5중 안전 방어막이 정상 감시하고 있습니다.`;
        headlineNextLabel = '자율 관제판(#paper-autopilot)';
        headlineNextHref = '/paper#paper-autopilot';
      }
    } else {
      // 이슈 #560 Minor 2 완전 해결: armed=true여도 비-live_ws(post_close_done/pre_open_ready/arming/shadow 등)에서는
      // '실시간 감시 중'으로 단정하지 않고 operational.newBuyStatusLabel과 100% 정합된 중립 문구 사용
      headlineTone = operational.phasePlainTone;
      headlineBadge = operational.phasePlainBadge;
      headlineNow = presentationMode
        ? `자율 모의매매가 비공개 상태로 "${operational.newBuyStatusLabel}" 단계에 있습니다(장중 실시간 발주 구간 아님).`
        : `현재 상태는 "${operational.newBuyStatusLabel}"입니다(장애가 아니며 장중 실시간 WS 조건 충족 시 자동 진입합니다).`;
      headlineNextLabel = '자율 관제판(#paper-autopilot)';
      headlineNextHref = '/paper#paper-autopilot';
    }
  } else if (alertCards.length > 0) {
    headlineTone = alertSummaryTone;
    headlineBadge = alertSummaryBadge;
    headlineNow = isAlertListTruncated
      ? `반복 경보가 고유 원인 ${formatOntologyCount(totalUniqueCauseCount, '건', presentationMode)}으로 압축되어 상위 ${formatOntologyCount(alertCards.length, '건', presentationMode)}을 표시 중입니다. 아래 경보 인과 카드에서 현재 방어 상태와 권장 확인 행동을 점검하세요.`
      : `반복 경보가 고유 원인 ${formatOntologyCount(totalUniqueCauseCount, '건', presentationMode)}으로 압축되었습니다. 아래 경보 인과 카드에서 현재 방어 상태와 권장 확인 행동을 점검하세요.`;
    headlineNextLabel = alertCards[0].actionLabel;
    headlineNextHref = alertCards[0].actionHref;
  } else {
    headlineTone = operational.phasePlainTone;
    headlineBadge = operational.phasePlainBadge;
    headlineNow =
      warningShieldCount > 0
        ? '활성 잠금은 없으나 확인 대기 중인 방어막이 있습니다. 아래 5중 방어막 카드에서 확인 필요 항목을 점검하세요.'
        : '현재 활성 방어막 차단이 없으며 대기·마감 상태입니다. 상단 4D 시나리오 4종으로 하루 운용과 장애 방어 흐름을 가상 재생할 수 있습니다.';
    headlineNextLabel = '대시보드 홈(/dashboard) 열기';
    headlineNextHref = '/dashboard';
  }

  const hudShieldBadge = !available
    ? OFFLINE_PENDING_LABEL
    : lockedShieldCount > 0
      ? `방어막 잠금 ${formatOntologyCount(lockedShieldCount, '건', presentationMode)}`
      : warningShieldCount > 0
        ? `방어막 확인 필요 ${formatOntologyCount(warningShieldCount, '건', presentationMode)}`
        : '5중 방어막 경계 정상';

  const hudShieldTone: LiveHealthTone = !available
    ? 'warning'
    : lockedShieldCount > 0
      ? 'alert'
      : warningShieldCount > 0
        ? 'warning'
        : 'active';

  const hudAccountBadge = !available
    ? OFFLINE_PENDING_LABEL
    : presentationMode
      ? 'KIS •••• · DEMO ••••'
      : `KIS ${kisAccount.equityDisplay} · DEMO ${demoAccount.equityDisplay}`;

  return {
    offline: !available,
    hasAutopilotSnapshot,
    headlineTone,
    headlineBadge,
    headlineNow,
    headlineNextLabel,
    headlineNextHref,
    phasePlainBadge: operational.phasePlainBadge,
    phasePlainTone: operational.phasePlainTone,
    phaseLabel,
    wsModeLabel,
    executionModeLabel,
    armStatusLabel,
    newBuyStatusLabel: operational.newBuyStatusLabel,
    newBuyStatusTone: operational.newBuyStatusTone,
    newBuyAllowedNow: operational.newBuyAllowedNow,
    hudShieldBadge,
    hudShieldTone,
    hudAccountBadge,
    timelineStages: timeline.stages,
    activeTimelineStageId: timeline.activeId,
    shields,
    lockedShieldCount,
    warningShieldCount,
    kisAccount,
    demoAccount,
    alertCards,
    totalImportantEventCount,
    totalUniqueCauseCount,
    alertSummaryBadge,
    alertSummaryTone,
    alertEmptyMessage,
    alertingChannelNote,
  };
}
