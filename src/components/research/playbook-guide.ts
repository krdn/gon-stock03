/**
 * 전략 스튜디오 전용 작업 진행과정·수동 재현 가이드·정기 자동화 순수 헬퍼 및 기준 데이터.
 * - 직접 네트워크 `fetch`를 수행하지 않으며 `StrategiesView`가 이미 보유한 `overview`·`datasets`·`rsiRuns`만 해석한다.
 * - 브라우저와 Node 단위 테스트 양쪽에서 결정론적으로 실행된다(Node 내장 모듈 비사용).
 * - 기존 E2E 전역 텍스트 매칭과 충돌할 수 있는 내부 사유 코드 원문은 정적 문구에 포함하지 않는다.
 */
import type {
  AutopilotStatusState,
  ExternalRsiRunEntry,
  ResearchArenaSessionRecord,
  ResearchDatasetId,
  ResearchDatasetSummary,
  ResearchOverviewResponse,
  ResearchRunRecord,
  ResearchRunState,
} from './research-api';
import type { StudioTabId } from './research-helpers';

/** 5단계 작업 진행 상태. */
export type PlaybookStageStatus = 'done' | 'in_progress' | 'pending';

/** 5단계 진도 항목 요약. */
export interface PlaybookStageSummary {
  step: 1 | 2 | 3 | 4 | 5;
  id: 'explore' | 'guardrails' | 'validate' | 'arena' | 'promote';
  title: string;
  shortTitle: string;
  status: PlaybookStageStatus;
  statusLabel: '완료' | '진행 중' | '대기';
  evidence: string;
  targetTab: StudioTabId;
}

/** 최근 `autopilot-` 접두사 정기 자동화 실행 감지 결과. */
export interface AutopilotRunDetection {
  detected: boolean;
  runId: string | null;
  idempotencyKey: string | null;
  state: ResearchRunState | null;
  updatedAt: string | null;
  datasetId: ResearchDatasetId | null;
  summaryText: string;
}

/** 실측 일봉 데이터셋(`observed-daily-local`) 연구·승격 준비도 요약. */
export interface ObservedReadinessSummary {
  datasetFound: boolean;
  tradingDays: number;
  requiredForResearch: 252;
  requiredForPromotion: 756;
  readyForResearch: boolean;
  readyForPromotion: boolean;
  tone: 'warn' | 'info' | 'teal';
  message: string;
}

/** 실시간 5단계 작업 진행과정 집계 스냅샷. */
export interface PlaybookLiveProgress {
  stages: readonly PlaybookStageSummary[];
  completedCount: number;
  totalCount: 5;
  currentStageStep: number;
  currentStageTitle: string;
  summaryLine: string;
  metrics: {
    completedRuns: number;
    activeRuns: number;
    trialsCumulative: number;
    arenaSessions: number;
    candidates: number;
    rsiRunsCount: number;
    genomes: number;
    seeds: number;
  };
  latestAutopilot: AutopilotRunDetection;
  observedReadiness: ObservedReadinessSummary;
}

/** 실전 기준 캠페인 대조표 행. */
export interface CampaignBenchmarkRow {
  id: string;
  rankLabel: string;
  strategyLabel: string;
  genomeShortId: string;
  arenaScore: string;
  totalReturn: string;
  sharpe: string;
  maxDrawdown: string;
  externalHoldout: string;
  note?: string;
}

/** 소유자 수동 재현 5단계 카드 데이터. */
export interface ManualPlaybookStep {
  step: 1 | 2 | 3 | 4 | 5;
  title: string;
  goal: string;
  uiActions: readonly string[];
  passStopCriteria: string;
  targetTab: StudioTabId;
  actionLabel: string;
}

/** 수동 CLI 실행 프리셋. */
export interface AutopilotCliPreset {
  id: string;
  title: string;
  description: string;
  command: string;
  warning?: string;
}

const REQUIRED_RESEARCH_DAYS = 252 as const;
const REQUIRED_PROMOTION_DAYS = 756 as const;

const RUN_STATE_SHORT_LABELS: Readonly<Record<ResearchRunState, string>> = {
  queued: '대기 중',
  running: '실행 중',
  paused: '일시정지',
  completed: '완료',
  cancelled: '중단됨',
  failed: '실패',
};

/** 2026-12-03 실전 기준 캠페인 실측 스냅샷 메타데이터 및 5행 성과 대조표. */
export const CAMPAIGN_BENCHMARK_SNAPSHOT = {
  measuredAt: '2026-12-03',
  datasetId: 'synthetic-regime-benchmark',
  datasetShaShort: '8e693055...',
  arenaId: 'arena-e0357593',
  ledgerShort: '3694d37f38cd',
  disclaimer:
    '기준 실측 스냅샷 (2026-12-03 · synthetic-regime-benchmark · datasetSha 8e693055... · arena-e0357593 · ledger 3694d37f38cd) — 연구 전용 합성 벤치마크 결과이며 실데이터 재검증 전 실데이터 승격 불가',
  rows: [
    {
      id: 'baseline-ema',
      rankLabel: '기준선',
      strategyLabel: '무제한 EMA 기준선',
      genomeShortId: '6b9a193c',
      arenaScore: '57.70',
      totalReturn: '+63.38%',
      sharpe: '0.77',
      maxDrawdown: '18.86%',
      externalHoldout: '외부 500일 미노출 HO 45.46',
    },
    {
      id: 'arena-rank-1',
      rankLabel: '🥇 Arena 1위',
      strategyLabel: 'Z-Score 평균회귀 + vol_target',
      genomeShortId: '09f84bb2',
      arenaScore: '89.01 (+31.31p)',
      totalReturn: '+34.05%',
      sharpe: '1.70',
      maxDrawdown: '3.12% (-83.5%)',
      externalHoldout: '외부 HO 46.24',
    },
    {
      id: 'arena-rank-2',
      rankLabel: '🥈 Arena 2위',
      strategyLabel: 'Clenow Top3 + atr_risk + 채권ETF 대피',
      genomeShortId: '76fe61e0',
      arenaScore: '86.69 (+28.99p)',
      totalReturn: '+73.83%',
      sharpe: '1.74',
      maxDrawdown: '8.64%',
      externalHoldout: '외부 HO 42.15 (종목 적합성 경고)',
      note: '내부 HO 80.76 · Sharpe 2.63',
    },
    {
      id: 'ext-ho-rank-1',
      rankLabel: '🏆 외부 미노출 4종목 1위',
      strategyLabel: 'Donchian 20/10 + vol_target 사이징·가드레일 (12회 RSI)',
      genomeShortId: 'a8b6b2be',
      arenaScore: '67.04',
      totalReturn: '+18.20%',
      sharpe: '0.96',
      maxDrawdown: '4.08%',
      externalHoldout: '외부 HO 50.09 (tailRisk 0.872)',
    },
    {
      id: 'ext-ho-rank-2',
      rankLabel: '🥈 외부 미노출 2위',
      strategyLabel: 'TS-Mom + 유도 trailing_chandelier + loss_streak_cooldown',
      genomeShortId: '1013eceb',
      arenaScore: '70.93',
      totalReturn: '+48.56%',
      sharpe: '1.15',
      maxDrawdown: '9.71%',
      externalHoldout: '외부 HO 47.17 (hoDsr 1위)',
    },
  ] as readonly CampaignBenchmarkRow[],
  lessons: [
    '누적 시행 수(nCumulative)가 늘어날수록 DSR이 하락함이 실측되었습니다 — 주 1회 절제된 탐색 예산 유지가 필수입니다.',
    '내장 레짐 필터와 채권 대피를 갖춘 포트폴리오는 무제한 유지가 우위이지만, 단일 추세 전략은 실패 기반 유도 가드레일이 낙폭과 꼬리위험을 대폭 개선합니다.',
    '인-유니버스(Arena)와 외부 미노출 종목(봉인 HO)의 2중 교차 검증으로 종목 적합성 편향을 반드시 확인해야 합니다.',
  ] as readonly string[],
} as const;

/** 소유자 수동 재현 5단계 가이드 카드 데이터. */
export const MANUAL_PLAYBOOK_STEPS: readonly ManualPlaybookStep[] = [
  {
    step: 1,
    title: '1단계 · 무제한 다중 패밀리 탐색',
    goal: '가드레일을 씌우기 전, 순수 신호·사이징만으로 패밀리별 기초 알파와 실패 패턴을 확보합니다.',
    uiActions: [
      '데이터셋 선택: 연구 전용 합성 벤치마크(synthetic-regime-benchmark) 또는 252일 이상 관측 일봉',
      '탐색 모드: 진화(evolution) · 예산 프리셋: 빠른(quick, 4회) 또는 표준(standard, 8회)',
      '재현 가능한 결정론 시드 입력 후 라운드를 실행하고 챔피언 게놈 ID를 기록합니다.',
    ],
    passStopCriteria: '합격: 완료 상태 도달 및 유효 거래 수·DSR 유지 / 중단: 누적 시행 과다로 DSR 급락 시 예산 축소',
    targetTab: 'evolution',
    actionLabel: '1단계 · 진화 랩 이동',
  },
  {
    step: 2,
    title: '2단계 · 실패 기반 적응형 가드레일 유도·설계',
    goal: '1단계 챔피언의 손실 구간을 부검해 필요한 리스크 규칙과 사이징만 선별적으로 결합합니다.',
    uiActions: [
      '게놈 빌더에서 1단계 챔피언 또는 추천 시작 게놈(Z-Score, Clenow Top3, Donchian, TS-Mom)의 신호·사이징 구성을 확인합니다.',
      '진화 랩 계통수에서 스테핑 스톤 노드를 선택한 뒤 탐색 모드 가드레일 유도(guardrail_induction), 예산 빠른(quick) 또는 표준(standard)으로 분기 실행합니다.',
      '필요 시 게놈 빌더에서 vol_target·atr_risk 사이징 또는 후보 가드레일 조합을 직접 비교(Diff)합니다.',
    ],
    passStopCriteria: '합격: 기준선 대비 MDD 감소 및 tail risk 개선 / 중단: 과도한 규칙 추가로 거래 빈도 급감 시 무제한(U) 유지',
    targetTab: 'genomes',
    actionLabel: '2단계 · 게놈 빌더 이동',
  },
  {
    step: 3,
    title: '3단계 · U/H/E Paired Ablation & LOO 제거 검증',
    goal: '무제한(U)·수동 프리셋(H)·자율 유도(E) 3팔 동시 비교로 가드레일의 순기여도를 통계적으로 증명합니다.',
    uiActions: [
      '가드레일 Ablation 탭에서 2단계 챔피언 게놈을 선택해 U/H/E 3팔 자산곡선과 95% 신뢰구간표를 확인합니다.',
      'LOO(규칙 하나씩 제거) 막대 차트에서 점수를 깎는 불필요한 가드레일이 없는지 점검합니다.',
    ],
    passStopCriteria: '합격: E − U 또는 E − H 블록 부트스트랩 우위 및 MDD 개선 / 중단: E가 U보다 열위면 해당 규칙 제거',
    targetTab: 'guardrails',
    actionLabel: '3단계 · 가드레일 Ablation 이동',
  },
  {
    step: 4,
    title: '4단계 · Purged WFO · DSR · 비용 스트레스 검증',
    goal: '표본 외 구간과 거래비용 2배·3배 극한 스트레스에서도 알파가 생존하는지 확인합니다.',
    uiActions: [
      '검증 랩에서 대상 게놈을 선택하고 Purged Expanding Walk-Forward 폴드별 OOS 성과표를 점검합니다.',
      '이중 DSR 민감도와 비용 ×1/×2/×3 스트레스 생존 여부를 확인합니다.',
    ],
    passStopCriteria: '합격: 비용 ×2 스트레스 생존 및 누적 시행 기준 DSR 유지 / 중단: 비용 ×2 붕괴 또는 OOS 음수 폴드 집중 시 탈락',
    targetTab: 'validation',
    actionLabel: '4단계 · 검증 랩 이동',
  },
  {
    step: 5,
    title: '5단계 · DEMO Shadow Arena 배치 토너먼트 & 승격 진단',
    goal: '최대 6개 전략을 동일 시장 테이프에서 경쟁시키고 승격 적격성과 외부 bwrap RSI 결과를 종합 판정합니다.',
    uiActions: [
      '아레나·승격 탭에서 기준선과 상위 챔피언 최대 6전략을 체크하고 배속 모드 배치(batch)로 Shadow Arena를 실행합니다.',
      '완료 후 리더보드 최종 원장 해시와 승격 진단 체크리스트(실데이터 일수 부족·합성 벤치마크 여부 포함)를 확인합니다.',
    ],
    passStopCriteria: '합격: 기준선 대비 Arena 점수·MDD 개선 및 756일 실데이터 충족 시 모의 수습 검토 / 중단: 전역 긴급정지 활성 시 즉시 중단',
    targetTab: 'arena',
    actionLabel: '5단계 · 아레나·승격 이동',
  },
] as const;

/** 정기 자동화 스케줄 및 안전 정책 상수. */
export const AUTOPILOT_SCHEDULE_INFO = {
  botName: 'bot:orca-optimizer',
  scheduleLabel: '권장 주간 자동화 구성 (매주 토요일 09:00 KST · bot:orca-optimizer)',
  planesLabel: 'Plane R + Plane A 전용',
  registrationNote: '실제 호스트 스케줄러 등록·활성 상태는 Orca 자동화 목록에서 별도 확인하세요.',
  safetyRules: [
    '4304 서버 미기동·활성 수동 실행 존재·전역 긴급정지 활성 시 즉시 자동 스킵 (Fail-Closed)',
    '실측 일봉이 252일 미만일 때 합성 데이터로 자동 폴백하지 않고 헬스·진단 리포트만 저장해 DSR 보호',
    'KIS 실전/모의 주문, 실거래 경로, 운영 서버 재기동은 코드 수준에서 절대 미실행',
  ] as readonly string[],
} as const;

/** 소유자 수동 실행용 CLI 3종. */
export const AUTOPILOT_CLI_PRESETS: readonly AutopilotCliPreset[] = [
  {
    id: 'dry-run',
    title: '1. 사전 점검 (클라이언트 쓰기·Ablation 0건)',
    description:
      '클라이언트 쓰기·Ablation 요청 0건 (GET /overview·GET /datasets 조회 전용; 서버 overview가 만료 고아 lease를 자체 정리할 수 있음)으로 데이터셋 일수·긴급정지·예산 통과 여부를 점검합니다.',
    command: 'npx tsx scripts/research-autopilot.ts --dry-run',
  },
  {
    id: 'weekly-auto',
    title: '2. 주간 표준 실행 (자동 데이터셋 정책)',
    description: '관측 일봉 252일 이상이면 실데이터 연구를 수행하고, 미만이면 DSR 보호 진단 리포트만 기록합니다.',
    command: 'npx tsx scripts/research-autopilot.ts --dataset auto --budget quick',
  },
  {
    id: 'synthetic-quick',
    title: '3. 합성 벤치마크 수동 실습',
    description: '연구 전용 합성 벤치마크로 진화 → 가드레일 유도 → Ablation → 배치 Arena 전 과정을 재현합니다.',
    command: 'npx tsx scripts/research-autopilot.ts --dataset synthetic-regime-benchmark --budget quick',
    warning:
      '주의: 전역 누적 시행 수(nCumulative)가 증가해 실데이터 DSR 기준이 엄격해지므로 실습 목적에만 절제 실행하세요.',
  },
] as const;

/** 장기 수정주가 일봉 수집 CLI 프리셋 (KIS 읽기 전용 시세 조회 · 주문 0건). */
export const ADJUSTED_DAILY_SYNC_CLI_PRESETS: readonly AutopilotCliPreset[] = [
  {
    id: 'sync-adjusted-dry-run',
    title: '1. 수집 대상 사전 점검 (쓰기 0건 · dry-run)',
    description:
      'KIS 읽기 전용 시세 조회 전 대상 종목·기간·달력 신선도를 점검합니다. 주문 경로는 전혀 호출하지 않습니다(주문 0건).',
    command: 'npx tsx scripts/sync-adjusted-daily.ts --dry-run',
  },
  {
    id: 'sync-adjusted-4y',
    title: '2. 4년 장기 수정주가 일봉 수집 (연구 252일 · 승격 756일 표본 확보)',
    description:
      'KIS 읽기 전용 시세 조회로 최근 4년 수정주가 일봉을 로컬 DB에 적재합니다. 주문 경로 미접근(주문 0건)을 보장합니다.',
    command: 'npx tsx scripts/sync-adjusted-daily.ts --years 4',
  },
] as const;

/** 정기 자동화 리포트 상태(`ok`/`missing`/`stale`/`error`) 표시 배지 정보. */
export function describeAutopilotStatusState(state: AutopilotStatusState): {
  label: string;
  tone: 'teal' | 'amber' | 'neutral';
} {
  if (state === 'ok') return { label: '정상', tone: 'teal' };
  if (state === 'stale') return { label: '오래됨 (>10일)', tone: 'amber' };
  if (state === 'error') return { label: '오류', tone: 'amber' };
  return { label: '미실행', tone: 'neutral' };
}

/** 0~1 비율을 퍼센트 문자열로 포맷한다. */
export function formatFeedbackRatioPct(ratio: number | null | undefined, digits = 1): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** bps 수치를 부호 포함 문자열로 포맷한다. */
export function formatFeedbackBps(bps: number | null | undefined): string {
  if (typeof bps !== 'number' || !Number.isFinite(bps)) return '—';
  const sign = bps > 0 ? '+' : '';
  return `${sign}${bps.toFixed(2)} bps`;
}

/** 원화 금액을 읽기 쉬운 문자열로 포맷한다. */
export function formatFeedbackWon(amount: number | null | undefined, signed = false): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const rounded = Math.round(amount);
  const sign = signed && rounded > 0 ? '+' : '';
  return `${sign}${rounded.toLocaleString('ko-KR')}원`;
}

/** `overview.recentRuns`(최신 10건) 중 `autopilot-` 접두사 최신 정기 자동화 실행을 감지한다. */
export function detectLatestAutopilotRun(
  recentRuns: readonly ResearchRunRecord[] | undefined | null,
): AutopilotRunDetection {
  if (!Array.isArray(recentRuns) || recentRuns.length === 0) {
    return {
      detected: false,
      runId: null,
      idempotencyKey: null,
      state: null,
      updatedAt: null,
      datasetId: null,
      summaryText:
        '최근 10건 실행 목록 내 자동화 이력 없음 — 권장 주간 자동화(토요일 09:00 KST) 또는 수동 CLI 실행 가능',
    };
  }

  const autopilotRuns = recentRuns
    .filter(r => typeof r.idempotencyKey === 'string' && r.idempotencyKey.startsWith('autopilot-'))
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '');
      const tb = Date.parse(b.updatedAt || b.createdAt || '');
      const safeA = Number.isFinite(ta) ? ta : 0;
      const safeB = Number.isFinite(tb) ? tb : 0;
      return safeB - safeA;
    });

  const latest = autopilotRuns[0];
  if (!latest) {
    return {
      detected: false,
      runId: null,
      idempotencyKey: null,
      state: null,
      updatedAt: null,
      datasetId: null,
      summaryText:
        '최근 10건 실행 목록 내 자동화 이력 없음 — 권장 주간 자동화(토요일 09:00 KST) 또는 수동 CLI 실행 가능',
    };
  }

  const stateKey: ResearchRunState = latest.state;
  const stateLabel = RUN_STATE_SHORT_LABELS[stateKey] ?? stateKey;
  const tsText = formatCompactKstTimestamp(latest.updatedAt || latest.createdAt);
  return {
    detected: true,
    runId: latest.id,
    idempotencyKey: latest.idempotencyKey,
    state: latest.state,
    updatedAt: latest.updatedAt || latest.createdAt,
    datasetId: latest.datasetId,
    summaryText: `최근 자동화 실행 ${latest.id} · ${stateLabel} · ${tsText}`,
  };
}

/** ISO 타임스탬프를 KST 기반 짧은 표시 문자열로 포맷한다. */
export function formatCompactKstTimestamp(iso: string | null | undefined): string {
  if (!iso) return '시각 미상';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    const formatter = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${formatter.format(new Date(parsed))} KST`;
  } catch {
    return iso;
  }
}

/** 관측 일봉 데이터셋(`observed-daily-local`)의 연구(252일)·승격(756일) 준비도를 계산한다. */
export function evaluateObservedReadiness(
  datasets: readonly ResearchDatasetSummary[] | undefined | null,
): ObservedReadinessSummary {
  const list = Array.isArray(datasets) ? datasets : [];
  const obs = list.find(d => d.id === 'observed-daily-local');
  const rawDays = obs && Number.isFinite(obs.tradingDays) ? Math.max(0, Math.floor(obs.tradingDays)) : 0;
  const tradingDays = obs?.available ? rawDays : rawDays;

  if (tradingDays < REQUIRED_RESEARCH_DAYS) {
    return {
      datasetFound: Boolean(obs),
      tradingDays,
      requiredForResearch: REQUIRED_RESEARCH_DAYS,
      requiredForPromotion: REQUIRED_PROMOTION_DAYS,
      readyForResearch: false,
      readyForPromotion: false,
      tone: 'warn',
      message: `현재 관측 일봉 ${tradingDays}일 / 연구 최소 252일 · 승격 최소 756일 — 주간 자동화는 DSR 보호를 위해 헬스·진단 리포트만 기록합니다`,
    };
  }

  if (tradingDays < REQUIRED_PROMOTION_DAYS) {
    return {
      datasetFound: true,
      tradingDays,
      requiredForResearch: REQUIRED_RESEARCH_DAYS,
      requiredForPromotion: REQUIRED_PROMOTION_DAYS,
      readyForResearch: true,
      readyForPromotion: false,
      tone: 'info',
      message: `현재 관측 일봉 ${tradingDays}일 / 연구 최소 252일 충족 · 승격 최소 756일 미달 — 실데이터 연구 실행 가능(실데이터 승격 불가)`,
    };
  }

  return {
    datasetFound: true,
    tradingDays,
    requiredForResearch: REQUIRED_RESEARCH_DAYS,
    requiredForPromotion: REQUIRED_PROMOTION_DAYS,
    readyForResearch: true,
    readyForPromotion: true,
    tone: 'teal',
    message: `현재 관측 일봉 ${tradingDays}일 / 연구 최소 252일 · 승격 최소 756일 모두 충족 — 주간 자동화가 실데이터 검증을 수행할 수 있습니다`,
  };
}

function statusToLabel(status: PlaybookStageStatus): '완료' | '진행 중' | '대기' {
  if (status === 'done') return '완료';
  if (status === 'in_progress') return '진행 중';
  return '대기';
}

/**
 * `overview`·`datasets`·`rsiRuns`·`arenaSessions`만으로 5단계 라이브 작업 진행과정, 최근 자동화 실행,
 * 관측 일봉 준비도를 실시간 계산한다(추가 네트워크 요청 0건).
 */
export function computePlaybookLiveProgress(input: {
  overview: ResearchOverviewResponse | null;
  datasets?: readonly ResearchDatasetSummary[];
  rsiRuns?: readonly ExternalRsiRunEntry[];
  arenaSessions?: readonly ResearchArenaSessionRecord[];
}): PlaybookLiveProgress {
  const { overview } = input;
  const counts = overview?.counts;
  const effectiveDatasets =
    input.datasets && input.datasets.length > 0 ? input.datasets : (overview?.datasets ?? []);
  const rsiList = Array.isArray(input.rsiRuns) ? input.rsiRuns : [];
  const loadedArenas = Array.isArray(input.arenaSessions) ? input.arenaSessions : [];
  const topGenomes = overview?.topGenomes ?? [];
  const recentRuns = overview?.recentRuns ?? [];

  const completedRuns = counts?.completedRuns ?? 0;
  const activeRuns = counts?.activeRuns ?? 0;
  const trialsCumulative = counts?.trialsCumulative ?? overview?.nCumulative ?? 0;
  const arenaSessionsCount = counts?.arenaSessions ?? 0;
  const candidates = counts?.candidates ?? 0;
  const genomes = counts?.genomes ?? 0;
  const seeds = counts?.seeds ?? 0;
  const verifiedRsiCount = rsiList.filter(r => r.verified === true).length;
  const rsiRunsCount = rsiList.length;

  // 1단계: recentRuns 중 mode === 'evolution' && state === 'completed' 존재 시에만 완료 (ablation 완료만 있으면 미완료)
  const hasCompletedEvolutionRun = recentRuns.some(
    r => r.mode === 'evolution' && r.state === 'completed',
  );
  const hasActiveEvolutionRun = recentRuns.some(
    r => r.mode === 'evolution' && (r.state === 'running' || r.state === 'queued'),
  );
  const stage1Done = hasCompletedEvolutionRun;
  const stage1Status: PlaybookStageStatus = stage1Done
    ? 'done'
    : hasActiveEvolutionRun || activeRuns > 0 || completedRuns >= 1
      ? 'in_progress'
      : 'pending';

  // 2단계: guardrail_induction 완료 라운드 또는 실제 가드레일 규칙 보유 게놈 존재
  const hasCompletedInductionRun = recentRuns.some(
    r => r.mode === 'guardrail_induction' && r.state === 'completed',
  );
  const hasActiveInductionRun = recentRuns.some(
    r => r.mode === 'guardrail_induction' && (r.state === 'running' || r.state === 'queued'),
  );
  const hasGuardedGenome = topGenomes.some(
    g => !g.unconstrained && Array.isArray(g.genome?.risk?.rules) && g.genome.risk.rules.length > 0,
  );
  const stage2Done = hasCompletedInductionRun || hasGuardedGenome;
  const stage2Status: PlaybookStageStatus = stage2Done
    ? 'done'
    : hasActiveInductionRun
      ? 'in_progress'
      : 'pending';

  // 3단계: ablation 완료 라운드 또는 ablation 리포트 보유 게놈 존재
  const hasCompletedAblationRun = recentRuns.some(
    r => r.mode === 'ablation' && r.state === 'completed',
  );
  const hasGenomeWithAblation = topGenomes.some(g => g.ablation !== null);
  const stage3Done = hasCompletedAblationRun || hasGenomeWithAblation;
  const stage3Status: PlaybookStageStatus = stage3Done
    ? 'done'
    : trialsCumulative > 0 || completedRuns >= 1
      ? 'in_progress'
      : 'pending';

  // 4단계: 실제 완료(state === 'completed') Arena 세션 확인 시에만 완료 (미로드/미완료 세션만으로 완료 단정 금지)
  const completedArenaCount = loadedArenas.filter(s => s.state === 'completed').length;
  const stage4Done = completedArenaCount >= 1;
  const stage4Status: PlaybookStageStatus = stage4Done
    ? 'done'
    : loadedArenas.length > 0 || arenaSessionsCount >= 1
      ? 'in_progress'
      : 'pending';
  const stage4Evidence = stage4Done
    ? `완료 아레나 세션 ${completedArenaCount}건 확인`
    : loadedArenas.length > 0
      ? `아레나 세션 ${loadedArenas.length}건 존재 · 완료 세션 0건`
      : arenaSessionsCount >= 1
        ? `세션 ${arenaSessionsCount}건 기록됨 — 아레나 탭에서 완료 상태 확인`
        : '아레나 세션 실행 대기';

  // 5단계: 승격 후보 진단과 검증 통과(verified === true) bwrap RSI를 개별 서브 증거로 분리 판정
  const hasCandidates = candidates >= 1;
  const hasVerifiedRsi = verifiedRsiCount >= 1;
  const stage5Status: PlaybookStageStatus =
    hasCandidates && hasVerifiedRsi ? 'done' : hasCandidates || hasVerifiedRsi ? 'in_progress' : 'pending';

  const stage5Evidence =
    hasCandidates && hasVerifiedRsi
      ? `후보 진단 ${candidates}건 완료 · 검증 통과 bwrap RSI ${verifiedRsiCount}건`
      : hasCandidates
        ? rsiRunsCount > 0
          ? `후보 진단 ${candidates}건 완료 · bwrap RSI 검증 통과 0/${rsiRunsCount}건`
          : `후보 진단 ${candidates}건 완료 · bwrap RSI 미실행`
        : hasVerifiedRsi
          ? `후보 진단 미실행 · 검증 통과 bwrap RSI ${verifiedRsiCount}건`
          : rsiRunsCount > 0
            ? `후보 진단 0건 · bwrap RSI 검증 통과 0/${rsiRunsCount}건`
            : '후보 진단 0건 · bwrap RSI 0건';

  const stages: PlaybookStageSummary[] = [
    {
      step: 1,
      id: 'explore',
      title: '1단계 · 무제한 다중 패밀리 탐색',
      shortTitle: '무제한 탐색',
      status: stage1Status,
      statusLabel: statusToLabel(stage1Status),
      evidence: stage1Done
        ? `진화 완료 확인 · 전체 완료 라운드 ${completedRuns}건 · 게놈 ${genomes}종(시드 ${seeds}종)`
        : activeRuns > 0
          ? `진행 중 라운드 ${activeRuns}건`
          : completedRuns >= 1
            ? `완료 라운드 ${completedRuns}건(최근 10건 내 무제한 진화 완료 미확인)`
            : '완료 라운드 없음',
      targetTab: 'evolution',
    },
    {
      step: 2,
      id: 'guardrails',
      title: '2단계 · 실패 기반 적응형 가드레일 유도',
      shortTitle: '가드레일 유도',
      status: stage2Status,
      statusLabel: statusToLabel(stage2Status),
      evidence: stage2Done
        ? hasCompletedInductionRun && hasGuardedGenome
          ? '가드레일 유도 완료 · 규칙 보유 게놈 확인'
          : hasCompletedInductionRun
            ? '가드레일 유도 라운드 완료 확인'
            : '가드레일 규칙 보유 게놈 확인'
        : stage2Status === 'in_progress'
          ? '가드레일 유도 라운드 실행 중'
          : '가드레일 유도 라운드 및 규칙 게놈 미확인',
      targetTab: 'genomes',
    },
    {
      step: 3,
      id: 'validate',
      title: '3단계 · LOO 제거·WFO/DSR 통계 검증',
      shortTitle: '통계·Ablation 검증',
      status: stage3Status,
      statusLabel: statusToLabel(stage3Status),
      evidence: stage3Done
        ? `Ablation 리포트 확인 · 누적 시행 ${trialsCumulative}회`
        : stage3Status === 'in_progress'
          ? `누적 시행 ${trialsCumulative}회 · Ablation 검증 리포트 미생성`
          : '누적 시행 0회 · Ablation 검증 대기',
      targetTab: 'guardrails',
    },
    {
      step: 4,
      id: 'arena',
      title: '4단계 · DEMO Shadow Arena 토너먼트',
      shortTitle: 'Shadow Arena',
      status: stage4Status,
      statusLabel: statusToLabel(stage4Status),
      evidence: stage4Evidence,
      targetTab: 'arena',
    },
    {
      step: 5,
      id: 'promote',
      title: '5단계 · 승격 진단 & 외부 bwrap RSI 검증',
      shortTitle: '승격·RSI 검증',
      status: stage5Status,
      statusLabel: statusToLabel(stage5Status),
      evidence: stage5Evidence,
      targetTab: 'arena',
    },
  ];

  const completedCount = stages.filter(s => s.status === 'done').length;
  const firstIncomplete = stages.find(s => s.status !== 'done') ?? null;
  const currentStageStep = firstIncomplete ? firstIncomplete.step : 5;
  const currentStageTitle = firstIncomplete ? firstIncomplete.shortTitle : '전 5단계 완료';
  const summaryLine = firstIncomplete
    ? `5단계 중 ${completedCount}단계 완료 · 다음: ${firstIncomplete.step}단계 ${firstIncomplete.shortTitle}`
    : '5단계 중 5단계 완료 · 주간 자동화 및 외부 재검증 유지 중';

  return {
    stages,
    completedCount,
    totalCount: 5,
    currentStageStep,
    currentStageTitle,
    summaryLine,
    metrics: {
      completedRuns,
      activeRuns,
      trialsCumulative,
      arenaSessions: arenaSessionsCount,
      candidates,
      rsiRunsCount,
      genomes,
      seeds,
    },
    latestAutopilot: detectLatestAutopilotRun(overview?.recentRuns),
    observedReadiness: evaluateObservedReadiness(effectiveDatasets),
  };
}
