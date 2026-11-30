import {
  won,
  type ConnectionState,
  type DataStatus,
  type PaperRiskSnapshot,
  type State,
} from '../../shared/model.ts';
import type { RealtimeStatus } from '../../shared/realtime.ts';
import { screens, sources, type ScreenSpec } from '../specs.ts';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 4자리 연도(`9999-12-31 23:59:59.999 KST`) 상한을 보장하는 `serverNow` 최대 epoch ms. */
export const MAX_VALID_SERVER_NOW_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999) - KST_OFFSET_MS;

/** KST 날짜·시각 표준 포맷터 (`YYYY-MM-DD HH:mm:ss`). */
const KST_DATETIME_FMT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

/** 설계실 4탭 WAI-ARIA 도움말 탭 식별자. */
export type DesignHelpTabId = 'start' | 'architecture' | 'verification' | 'boundary';

/** 설계실 4탭 WAI-ARIA 도움말 탭 목록(Fast Refresh 호환을 위해 헬퍼 모듈에 배치). */
export const DESIGN_HELP_TABS: readonly { id: DesignHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'architecture', label: '16화면 아키텍처·데이터 경계 사전' },
  { id: 'verification', label: '검증·수용·장중 실증 경계 사전' },
  { id: 'boundary', label: '읽기 전용 경계·명세 백업·FAQ' },
];

/** 설계실 화면 그룹 순서. */
export const DESIGN_SCREEN_GROUPS = [
  '워크스페이스',
  '매매',
  '전략 연구',
  '운영',
  '프로젝트',
  'KIS 연결',
] as const;

/** 설계실 개발 단계 목록. */
export const DESIGN_STAGES = [
  '00 기준선',
  '01 기반',
  '02 데이터·조회',
  '03 조회·주문 계약',
  '04 주문·위험',
  '05 자동매매',
  '06 장중 실증',
] as const;

/** 데이터 조회 단계 한국어 라벨. */
export const DESIGN_DATA_PHASE_LABELS: Record<DataStatus['phase'], string> = {
  disconnected: '미연결',
  loading: '로딩',
  ready: '정상',
  stale: '오래됨',
  partial: '부분실패',
  error: '오류',
};

/** 실시간 WebSocket 단계 한국어 라벨. */
export const DESIGN_REALTIME_PHASE_LABELS: Record<RealtimeStatus['phase'], string> = {
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: 'REST 대조 필요',
  ready: 'REST 대조 완료',
  disconnected: '수신 중단',
  error: '오류',
};

/** 로컬 설계 진단 백업에서 설계상 제외되는 민감·자유 오류 분류 목록. */
export const DESIGN_DIAGNOSTIC_EXCLUDED_CATEGORIES = [
  'secrets',
  'tokens',
  'accountNumbers',
  'brokerId',
  'requestId',
  'rawErrorText',
] as const;

/**
 * `useWorkbench().serverNow`에서 유효한 양수 유한 epoch ms만 추출한다.
 * 브라우저 기기 시계 폴백 없이 무효값·음수·NaN·Infinity 및
 * 4자리 KST 연도 상한 초과값을 차단한다.
 */
export function getValidServerNow(serverNow: unknown): number | null {
  return (
    typeof serverNow === 'number'
    && Number.isFinite(serverNow)
    && serverNow > 0
    && serverNow <= MAX_VALID_SERVER_NOW_MS
  )
    ? serverNow
    : null;
}

/** ISO 시각 문자열을 안전하게 파싱해 ECMA+KST 범위 내 epoch ms 또는 null을 반환한다. */
export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms + KST_OFFSET_MS) <= 8.64e15 ? ms : null;
}

/** 유효한 `serverNow`를 `YYYY-MM-DD HH:mm:ss KST`로, 무효 시 `'기준 시각 미확인'`으로 변환한다. */
export function formatServerNowKst(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return '기준 시각 미확인';
  return `${KST_DATETIME_FMT.format(new Date(safeNow))} KST`;
}

/** 유효한 `serverNow`를 백업 파일명용 KST `YYYYMMDD-HHmmss`로, 무효 시 `'undated'`로 변환한다. */
export function formatServerFileStamp(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return 'undated';
  const iso = new Date(safeNow + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** ISO 시각 문자열을 `YYYY-MM-DD HH:mm:ss KST`로 변환한다. */
export function formatIsoKst(value: string | null | undefined, fallback = '미확인'): string {
  const ms = parseIsoMs(value);
  if (ms === null) return fallback;
  return `${KST_DATETIME_FMT.format(new Date(ms))} KST`;
}

/** 화면별 읽기/쓰기 안전 경계 분류. */
export type SafetyBoundaryKind = 'read-only' | 'explicit-write';

/** 16개 화면(기본 15화면 + `/settings/trading` 매매 설정) v2 업그레이드·안전 경계 메타데이터. */
export interface DesignScreenCatalogEntry {
  id: string;
  specId: string | null;
  title: string;
  path: string;
  group: string;
  stage: string;
  subtitle: string;
  purpose: string;
  api: readonly string[];
  acceptanceFirst: string;
  feedbackIssue: number;
  workIssue: number;
  v2Prs: readonly number[];
  helpComponent: string;
  safetyBoundary: SafetyBoundaryKind;
  safetyBoundaryLabel: '읽기 전용' | '명시적 쓰기';
  safetyNote: string;
  keywords: readonly string[];
}

export interface ScreenUpgradeMeta {
  v2Prs: readonly number[];
  helpComponent: string;
  feedbackIssue: number;
  safetyBoundary: SafetyBoundaryKind;
  safetyNote: string;
  keywords: readonly string[];
}

/** 기본 15개 레지스트리 화면별 v2 업그레이드·도움말·안전 경계 메타맵. */
export const SCREEN_V2_META: Readonly<Record<string, ScreenUpgradeMeta>> = {
  dashboard: {
    v2Prs: [284, 298],
    helpComponent: 'src/components/DashboardHelpPanel.tsx',
    feedbackIssue: 150,
    safetyBoundary: 'explicit-write',
    safetyNote: '조회·HUD·진단 백업은 읽기 전용(KIS 자동 호출 0건). 관심종목 별표 토글 및 장전 운용 계획 버튼 클릭 시에만 명시적 쓰기 수행.',
    keywords: ['관제', '계좌', '자산', '알림', '장전', 'HUD', 'DEMO', 'KIS'],
  },
  market: {
    v2Prs: [289, 298],
    helpComponent: 'src/components/MarketHelpPanel.tsx',
    feedbackIssue: 161,
    safetyBoundary: 'explicit-write',
    safetyNote: '현재 페이지 최대 8종목 시세 조회 전용. 관심 등록/해제(POST /api/watchlist)와 마스터 갱신만 명시적 쓰기.',
    keywords: ['마스터', '종목', 'KOSPI', 'KOSDAQ', 'ETF', '현재가', '검색'],
  },
  watchlist: {
    v2Prs: [296, 298],
    helpComponent: 'src/components/WatchlistHelpPanel.tsx',
    feedbackIssue: 169,
    safetyBoundary: 'explicit-write',
    safetyNote: '현재 페이지 최대 8종목 시세 조회 전용. 빠른 추가·관심 해제·되돌리기(POST /api/watchlist)와 마스터 갱신만 명시적 쓰기.',
    keywords: ['관심', '평단', '괴리', '위생', '섹터', 'SQLite'],
  },
  trade: {
    v2Prs: [261],
    helpComponent: 'src/components/TradeHelpPanel.tsx',
    feedbackIssue: 158,
    safetyBoundary: 'explicit-write',
    safetyNote: '기본 /trade는 KIS 시세·일봉 조회 전용이며 KIS 주문은 /paper로 분리. mode=demo 확인 다이얼로그에서만 DEMO 주문 접수.',
    keywords: ['차트', '일봉', '호가', '지정가', '매수', '매도', 'DEMO'],
  },
  orders: {
    v2Prs: [263],
    helpComponent: 'src/components/OrdersHelpPanel.tsx',
    feedbackIssue: 151,
    safetyBoundary: 'explicit-write',
    safetyNote: 'KIS 저장 원장 읽기는 로컬 GET 전용. DEMO 주문 취소·다음 봉 재생 및 KIS 실시간 시작/정지/대조만 명시적 실행.',
    keywords: ['미체결', '체결', '원장', '취소', '대조', '불명'],
  },
  portfolio: {
    v2Prs: [265],
    helpComponent: 'src/components/PortfolioHelpPanel.tsx',
    feedbackIssue: 174,
    safetyBoundary: 'explicit-write',
    safetyNote: '기본 화면 조회는 읽기 전용이며, 수동 KIS 잔고 조회(POST /api/kis/check) 클릭 시에만 KIS 잔고 조회와 로컬 연결 상태·이벤트 저장을 수행합니다(주문·한도 변경 없음).',
    keywords: ['잔고', '보유', '비중', '손익', '예수금', '완전성'],
  },
  strategies: {
    v2Prs: [254],
    helpComponent: 'src/components/research/ResearchHelpPanel.tsx',
    feedbackIssue: 175,
    safetyBoundary: 'explicit-write',
    safetyNote: '전략 저장(POST /api/strategies) 및 환경별 시작·정지 시 명시적 쓰기. KIS 전략은 실시간 REST 대조·별도 계약·공통 한도 통과 필수.',
    keywords: ['자동매매', '규칙', '이동평균', '교차', '실행', '차단'],
  },
  backtest: {
    v2Prs: [254],
    helpComponent: 'src/components/research/ResearchHelpPanel.tsx',
    feedbackIssue: 180,
    safetyBoundary: 'explicit-write',
    safetyNote: '저장 일봉·DEMO 합성 실험 실행 및 실험 저장/재현 검증(POST /api/backtest/*) 수행. 실제 주문 전송 없음.',
    keywords: ['실험', '재현', '일봉', '수수료', '슬리피지', 'MDD', 'SHA256'],
  },
  risk: {
    v2Prs: [267],
    helpComponent: 'src/components/RiskHelpPanel.tsx',
    feedbackIssue: 168,
    safetyBoundary: 'explicit-write',
    safetyNote: '공통 1회 주문·종목·일일 손실 한도 저장(POST /api/risk) 및 긴급정지/재개(POST /api/risk/halt). 불명 주문 존재 시 서버 재개 차단.',
    keywords: ['한도', '긴급정지', '손실', '예약액', '차단', '재개'],
  },
  journal: {
    v2Prs: [269],
    helpComponent: 'src/components/JournalHelpPanel.tsx',
    feedbackIssue: 182,
    safetyBoundary: 'explicit-write',
    safetyNote: '종목·메모를 로컬 SQLite에 텍스트로 저장(POST /api/journal). HTML 실행 차단 및 주문·KIS 호출 없음.',
    keywords: ['일지', '메모', '복기', '기록', 'SQLite'],
  },
  alerts: {
    v2Prs: [271],
    helpComponent: 'src/components/AlertsHelpPanel.tsx',
    feedbackIssue: 179,
    safetyBoundary: 'explicit-write',
    safetyNote: '운영·감사 이벤트 조회는 읽기 전용(KIS 호출 0건). 읽음 처리(POST /api/events/read)만 로컬 상태 갱신.',
    keywords: ['알림', '이벤트', '감사', '중요도', '읽음'],
  },
  data: {
    v2Prs: [273],
    helpComponent: 'src/components/DataInventoryHelpPanel.tsx',
    feedbackIssue: 173,
    safetyBoundary: 'read-only',
    safetyNote: '공개 마스터·저장 KIS 일봉·DEMO 합성의 수집 범위·품질·실시간 신선도만 읽기 전용 조회(수집·주문 자동 실행 없음).',
    keywords: ['품질', '마스터', '일봉', '누락', '수정주가', '신선도'],
  },
  settings: {
    v2Prs: [259, 275],
    helpComponent: 'src/components/SettingsHelpPanel.tsx',
    feedbackIssue: 162,
    safetyBoundary: 'explicit-write',
    safetyNote: '기본 화면 조회는 읽기 전용이며, 수동 KIS 잔고 조회(POST /api/kis/check) 클릭 시에만 KIS 잔고 조회와 로컬 연결 상태·이벤트 저장을 수행합니다(주문·한도 변경 없음). 비밀값은 Infisical → 서버 프로세스에만 주입됩니다.',
    keywords: ['Infisical', '토큰', '인증', '연결', '잔고', '모의'],
  },
  design: {
    v2Prs: [300],
    helpComponent: 'src/components/DesignHelpPanel.tsx',
    feedbackIssue: 185,
    safetyBoundary: 'read-only',
    safetyNote: '진입·새로고침·6탭 전환·도움말·검색·필터·로컬 명세 백업 전 과정 비-GET 요청 0건, KIS 업무 API 호출 0건.',
    keywords: ['설계', '아키텍처', '주문흐름', '로드맵', 'API', '계약', '백업'],
  },
  paper: {
    v2Prs: [280, 282],
    helpComponent: 'src/components/PaperHelpPanel.tsx',
    feedbackIssue: 166,
    safetyBoundary: 'explicit-write',
    safetyNote: 'KIS 모의 주문 접수·원장 대조·불명 복구·실시간 시작/정지의 유일한 소유 화면. 실전 전송·웹 정정취소(409) 영구 차단.',
    keywords: ['모의주문', 'VTS', '불명복구', '멱등', '실시간', '원장'],
  },
};

/** `/settings/trading` 16번째 매매 설정 화면 항목. */
const TRADING_SETTINGS_ENTRY: DesignScreenCatalogEntry = {
  id: 'trading-settings',
  specId: 'settings',
  title: '매매 설정',
  path: '/settings/trading',
  group: '운영',
  stage: '04 주문·위험',
  subtitle: '일반 주문·위험 한도와 다음 한정 실행·전략 계약을 단계별로 설정',
  purpose: '일반 주문·위험 한도와 KIS 모의 다음 한정 실행(1회 승인)·다음 전략 계약(기간·횟수·누적금액)을 분리 관리한다.',
  api: ['GET /api/state', 'POST /api/risk', 'GET/POST /api/trading/settings (일반·한정·전략 계약)'],
  acceptanceFirst: '일반 한도·1회 한정 승인·전략 계약이 서로 혼용되지 않고 저장·재시작 후 유지된다.',
  feedbackIssue: 152,
  workIssue: 11,
  v2Prs: [277, 282],
  helpComponent: 'src/components/TradingSettingsHelpPanel.tsx',
  safetyBoundary: 'explicit-write',
  safetyBoundaryLabel: '명시적 쓰기',
  safetyNote: '일반 한도 저장·다음 한정 실행·다음 전략 계약 설정 시 명시적 쓰기 수행. 폴링 중 사용자 편집 보존.',
  keywords: ['매매설정', '한정실행', '전략계약', '일반한도', '승인', '/settings/trading'],
};

/** `SCREEN_V2_META` 미등록 화면에 적용하는 fail-closed 기본 메타데이터. */
const UNREGISTERED_SCREEN_META: ScreenUpgradeMeta = {
  v2Prs: [],
  helpComponent: '',
  feedbackIssue: 0,
  safetyBoundary: 'explicit-write',
  safetyNote: '메타데이터 미등록 화면 — 안전 경계 확인 전 명시적 쓰기 주의 대상으로 분류',
  keywords: [],
};

/**
 * 기본 레지스트리 화면 명세 목록(`specs`)과 `/settings/trading` 매매 설정을 결합해 통합 카탈로그를 생성한다.
 * `SCREEN_V2_META`에 미등록된 화면은 fail-closed(`explicit-write`)로 안전 분류한다.
 */
export function buildDesignScreenCatalog(
  specs: readonly ScreenSpec[] = screens,
  metaMap: Readonly<Record<string, ScreenUpgradeMeta>> = SCREEN_V2_META,
): DesignScreenCatalogEntry[] {
  return [
    ...specs.map((s: ScreenSpec): DesignScreenCatalogEntry => {
      const meta = Object.hasOwn(metaMap, s.id) ? metaMap[s.id] : UNREGISTERED_SCREEN_META;
      return {
        id: s.id,
        specId: s.id,
        title: s.title,
        path: `/${s.id}`,
        group: s.group,
        stage: s.work.stage,
        subtitle: s.subtitle,
        purpose: s.purpose,
        api: s.api,
        acceptanceFirst: s.acceptance[0] ?? '',
        feedbackIssue: meta.feedbackIssue,
        workIssue: s.work.issue,
        v2Prs: meta.v2Prs,
        helpComponent: meta.helpComponent,
        safetyBoundary: meta.safetyBoundary,
        safetyBoundaryLabel: meta.safetyBoundary === 'read-only' ? '읽기 전용' : '명시적 쓰기',
        safetyNote: meta.safetyNote,
        keywords: meta.keywords,
      };
    }),
    TRADING_SETTINGS_ENTRY,
  ];
}

/** 15개 기본 레지스트리 화면 + `/settings/trading` 매매 설정 = 16개 전체 화면 통합 카탈로그. */
export const DESIGN_SCREEN_CATALOG: readonly DesignScreenCatalogEntry[] = buildDesignScreenCatalog(screens);

/** 특정 화면 ID(`screens`의 id 또는 `'trading-settings'`)의 카탈로그 메타를 조회한다. */
export function getDesignScreenCatalogEntry(id: string): DesignScreenCatalogEntry | undefined {
  return DESIGN_SCREEN_CATALOG.find(item => item.id === id);
}

/** 16화면 전체의 총 API 계약 항목 수. */
export const TOTAL_API_CONTRACT_COUNT = DESIGN_SCREEN_CATALOG.reduce(
  (sum, item) => sum + item.api.length,
  0,
);

/** KIS 연결 신선도 6분기 + 오프라인 unknown 판정 결과. */
export type DesignKisFreshnessKind =
  | 'ready'
  | 'stale'
  | 'loading'
  | 'error'
  | 'partial'
  | 'none'
  | 'unknown';

export interface DesignKisFreshness {
  available: boolean;
  isCurrent: boolean;
  hasBalance: boolean;
  freshness: DesignKisFreshnessKind;
  phase: DataStatus['phase'] | 'unknown';
  phaseLabel: string;
  lastSuccessAtKst: string;
  note: string;
}

/**
 * 로컬 가용성(`available`)과 `connection`으로부터 KIS 연결·잔고 신선도 6분기
 * (`ready` / `stale` / `loading` / `error` / `partial` / `none`) 및 오프라인(`unknown`)을 판정한다.
 * 최신 전체 성공이 아닌 상태에서 이전 잔고가 남아 있으면 반드시 `'이전 전체 성공값 · 최신 아님'`을 표기한다.
 */
export function evaluateDesignKisFreshness(
  available: boolean,
  connection: ConnectionState,
): DesignKisFreshness {
  if (!available) {
    return {
      available: false,
      isCurrent: false,
      hasBalance: false,
      freshness: 'unknown',
      phase: 'unknown',
      phaseLabel: '미확인',
      lastSuccessAtKst: '미확인',
      note: '로컬 서버 오프라인 · 미확인',
    };
  }

  const phase = connection.status.phase;
  const phaseLabel = DESIGN_DATA_PHASE_LABELS[phase] ?? '미확인';
  const lastSuccessAtKst = formatIsoKst(connection.status.lastSuccessAt, '없음');
  const hasBalance = Boolean(connection.balance);
  const isCurrent = Boolean(
    connection.connected
    && phase === 'ready'
    && connection.status.complete
    && hasBalance,
  );

  if (isCurrent) {
    return {
      available: true,
      isCurrent: true,
      hasBalance: true,
      freshness: 'ready',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: '최신 전체 성공',
    };
  }

  if (phase === 'stale') {
    return {
      available: true,
      isCurrent: false,
      hasBalance,
      freshness: 'stale',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: hasBalance ? '이전 전체 성공값 · 최신 아님 (오래됨)' : '잔고 만료 · 재조회 필요',
    };
  }

  if (phase === 'loading') {
    return {
      available: true,
      isCurrent: false,
      hasBalance,
      freshness: 'loading',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: hasBalance ? '이전 전체 성공값 · 최신 아님 (로딩)' : '조회 중 · 전체 확인 전',
    };
  }

  if (phase === 'error') {
    return {
      available: true,
      isCurrent: false,
      hasBalance,
      freshness: 'error',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: hasBalance ? '이전 전체 성공값 · 최신 아님 (오류)' : '연결 오류 · 미확인',
    };
  }

  if (phase === 'partial' || (phase === 'ready' && !connection.status.complete)) {
    return {
      available: true,
      isCurrent: false,
      hasBalance,
      freshness: 'partial',
      phase,
      phaseLabel: phase === 'partial' ? phaseLabel : '부분실패',
      lastSuccessAtKst,
      note: hasBalance ? '이전 전체 성공값 · 최신 아님 (부분실패)' : '부분실패 · 전체 확인 전',
    };
  }

  return {
    available: true,
    isCurrent: false,
    hasBalance,
    freshness: 'none',
    phase,
    phaseLabel,
    lastSuccessAtKst,
    note: hasBalance ? `이전 전체 성공값 · 최신 아님 (${phaseLabel})` : '미연결 · 잔고 조회 전',
  };
}

/** 관제 HUD 카드 톤. */
export type DesignHudTone = 'ok' | 'warn' | 'danger' | 'neutral';

/** 설계실 4카드 통합 관제 HUD 항목. */
export interface DesignHudCard {
  id: 'coverage' | 'runtime' | 'contracts' | 'verification';
  label: string;
  sourceLabel: string;
  tone: DesignHudTone;
  value: string;
  sub: string;
}

/** 설계실 실시간 HUD·상세·백업 계산 입력. */
export interface DesignRuntimeInput {
  available: boolean;
  validServerNow: number | null;
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  realtime?: RealtimeStatus;
  paperRisk?: PaperRiskSnapshot;
}

/** 16화면 통합 설계·운영 관제 HUD 4카드를 생성한다. */
export function buildDesignHudCards(input: DesignRuntimeInput): DesignHudCard[] {
  const totalScreens = DESIGN_SCREEN_CATALOG.length;
  const v2CompletedCount = DESIGN_SCREEN_CATALOG.filter(item => item.v2Prs.length > 0).length;
  const readOnlyCount = DESIGN_SCREEN_CATALOG.filter(item => item.safetyBoundary === 'read-only').length;
  const explicitWriteCount = totalScreens - readOnlyCount;

  const groupSummary = DESIGN_SCREEN_GROUPS.map(group => {
    const count = DESIGN_SCREEN_CATALOG.filter(item => item.group === group).length;
    return `${group} ${count}`;
  }).join(' · ');

  const coverageCard: DesignHudCard = {
    id: 'coverage',
    label: '전 화면 커버리지 · v2 완성',
    sourceLabel: '15 기본 + 매매 설정',
    tone: 'ok',
    value: `${v2CompletedCount}/${totalScreens} 화면 v2`,
    sub: `${groupSummary} (4탭 도움말·진단 허브 전 화면 완료)`,
  };

  const kisFreshness = evaluateDesignKisFreshness(input.available, input.connection);
  const runtimeCard: DesignHudCard = (() => {
    if (!input.available) {
      return {
        id: 'runtime',
        label: '실시간 아키텍처·보안 경계',
        sourceLabel: '로컬 오프라인 · 미확인',
        tone: 'warn',
        value: '미확인',
        sub: '로컬 서버 연결 전/단절 · KIS 연결 미확인 · 긴급정지 미확인 · Infisical 서버 전용 주입',
      };
    }

    const localLabel = DESIGN_DATA_PHASE_LABELS[input.status.phase] ?? '미확인';
    const haltLabel = input.state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐';
    const injectionLabel = input.connection.injection.phase === 'present'
      ? '필수 환경변수 감지(서버 전용)'
      : input.connection.injection.phase === 'missing'
        ? `미주입 ${input.connection.injection.missing.length}건`
        : input.connection.injection.phase === 'invalid'
          ? '형식 점검 필요'
          : '주입 미확인';

    const tone: DesignHudTone = input.state.risk.halted
      ? 'danger'
      : kisFreshness.freshness === 'error' || kisFreshness.freshness === 'partial' || kisFreshness.freshness === 'stale'
        ? 'warn'
        : kisFreshness.freshness === 'ready'
          ? 'ok'
          : 'neutral';

    return {
      id: 'runtime',
      label: '실시간 아키텍처·보안 경계',
      sourceLabel: `로컬 ${localLabel} · 읽기 전용`,
      tone,
      value: `KIS ${kisFreshness.phaseLabel} · ${haltLabel}`,
      sub: `${kisFreshness.note} · Infisical: ${injectionLabel}`,
    };
  })();

  const contractsCard: DesignHudCard = {
    id: 'contracts',
    label: '공식 조사 · API 계약 현황',
    sourceLabel: `공식 자료 S1–S${sources.length}`,
    tone: 'neutral',
    value: `${sources.length}건 조사 · ${TOTAL_API_CONTRACT_COUNT}개 계약`,
    sub: `읽기 전용 ${readOnlyCount}화면 · 명시적 쓰기 ${explicitWriteCount}화면 · A2UI 금지 구역 준수`,
  };

  const verificationCard: DesignHudCard = {
    id: 'verification',
    label: '검증 단계 · 장중 실증 경계',
    sourceLabel: '00–06 · 7단계 로드맵',
    tone: 'neutral',
    value: `${DESIGN_STAGES.length}단계 · 격리 검증 완료`,
    sub: '단위·격리 E2E·브라우저 실측 완료 / #25 종결(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외) · #197(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용) 장중 운용 수용 대기',
  };

  return [coverageCard, runtimeCard, contractsCard, verificationCard];
}

/** 16화면 통합 검색·필터 조건. */
export interface DesignScreenFilterOptions {
  query: string;
  group: string;
  stage: string;
  boundary: 'all' | SafetyBoundaryKind;
}

/** 검색어·그룹·개발 단계·읽기/쓰기 경계 조건으로 16화면 카탈로그를 필터링한다. */
export function filterDesignScreens(
  options: DesignScreenFilterOptions,
  catalog: readonly DesignScreenCatalogEntry[] = DESIGN_SCREEN_CATALOG,
): DesignScreenCatalogEntry[] {
  const needle = options.query.trim().toLowerCase();

  return catalog.filter(item => {
    if (options.group !== 'all' && item.group !== options.group) return false;
    if (options.stage !== 'all' && item.stage !== options.stage) return false;
    if (options.boundary !== 'all' && item.safetyBoundary !== options.boundary) return false;
    if (!needle) return true;

    const haystack = [
      item.id,
      item.title,
      item.path,
      item.group,
      item.stage,
      item.subtitle,
      item.purpose,
      item.safetyBoundaryLabel,
      item.safetyNote,
      `#${item.feedbackIssue}`,
      `#${item.workIssue}`,
      ...item.v2Prs.map(pr => `#${pr}`),
      ...item.api,
      ...item.keywords,
    ].join(' ').toLowerCase();

    return haystack.includes(needle);
  });
}

/** API 계약 지도 행 타입. */
export interface ApiContractRow {
  id: string;
  specId: string | null;
  title: string;
  group: string;
  api: readonly string[];
  acceptanceFirst: string;
  safetyBoundaryLabel: '읽기 전용' | '명시적 쓰기';
}

/** 기본 15화면(및 확장) API 계약 지도 필터링. */
export function filterApiContractRows(
  rows: readonly ApiContractRow[],
  query: string,
  group: string,
): ApiContractRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(row => {
    if (group !== 'all' && row.group !== group) return false;
    if (!needle) return true;
    const haystack = [
      row.title,
      row.group,
      row.safetyBoundaryLabel,
      row.acceptanceFirst,
      ...row.api,
    ].join(' ').toLowerCase();
    return haystack.includes(needle);
  });
}

/** 화면별 상세(`screens` 탭) 실시간 연관 맥락 요약(자유 오류 원문·비밀값 0바이트). */
export interface ScreenRuntimeContext {
  available: boolean;
  tone: DesignHudTone;
  statusLabel: string;
  summary: string;
  kisNote: string | null;
}

/** 선택된 화면 ID에 대해 `useWorkbench()` 읽기 전용 실시간 맥락을 안전하게 요약한다. */
export function buildScreenRuntimeContext(
  screenId: string,
  input: DesignRuntimeInput,
): ScreenRuntimeContext {
  if (!input.available) {
    return {
      available: false,
      tone: 'warn',
      statusLabel: '미확인',
      summary: '로컬 서버 오프라인 상태이므로 실시간 지표를 표시하지 않습니다 (미확인).',
      kisNote: 'KIS 연결·잔고 신선도 미확인',
    };
  }

  const kisFreshness = evaluateDesignKisFreshness(true, input.connection);
  const kisBalancePrefix = kisFreshness.hasBalance && !kisFreshness.isCurrent
    ? `이전 전체 성공값 · 최신 아님 (${kisFreshness.phaseLabel}, 기준 ${kisFreshness.lastSuccessAtKst})`
    : `${kisFreshness.note}${kisFreshness.lastSuccessAtKst !== '없음' ? ` (기준 ${kisFreshness.lastSuccessAtKst})` : ''}`;

  const demoHoldings = input.state.positions.filter(p => p.qty > 0).length;
  const demoPending = input.state.orders.filter(o => o.status === 'pending').length;
  const kisHoldings = input.connection.balance?.positions.filter(p => p.qty > 0).length ?? 0;
  const activeStrategies = input.state.strategies.filter(s => s.active).length;
  const unreadEvents = input.state.events.filter(e => !e.read).length;
  const unresolvedCount = input.paperRisk?.unresolvedCount ?? 0;
  const realtimeLabel = input.realtime
    ? DESIGN_REALTIME_PHASE_LABELS[input.realtime.phase]
    : '미연결';
  const haltText = input.state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐';

  switch (screenId) {
    case 'dashboard':
      return {
        available: true,
        tone: input.state.risk.halted ? 'danger' : kisFreshness.isCurrent ? 'ok' : 'neutral',
        statusLabel: haltText,
        summary: `DEMO 보유 ${demoHoldings}종목 · 미체결 ${demoPending}건 · 실행 전략 ${activeStrategies}/${input.state.strategies.length}개 · 미읽음 알림 ${unreadEvents}건`,
        kisNote: `KIS 잔고: ${kisBalancePrefix}`,
      };
    case 'market':
    case 'watchlist':
      return {
        available: true,
        tone: 'ok',
        statusLabel: `관심 ${input.state.watchlist.length}종목`,
        summary: `저장 관심종목 ${input.state.watchlist.length}종목 · DEMO 합성 종목 ${input.state.instruments.length}개 · DEMO 보유 ${demoHoldings}종목`,
        kisNote: `KIS 잔고 맥락: ${kisBalancePrefix}`,
      };
    case 'trade':
      return {
        available: true,
        tone: input.state.risk.halted ? 'danger' : 'ok',
        statusLabel: haltText,
        summary: `DEMO 현금 ${won(input.state.cash)}원 · 미체결 ${demoPending}건 · 1회 한도 ${won(input.state.risk.maxOrder)}원`,
        kisNote: `KIS 주문은 /paper 분리 · 실시간 ${realtimeLabel}`,
      };
    case 'orders':
      return {
        available: true,
        tone: unresolvedCount > 0 ? 'warn' : 'ok',
        statusLabel: `DEMO 미체결 ${demoPending} · 불명 ${unresolvedCount}`,
        summary: `DEMO 전체 주문 ${input.state.orders.length}건(미체결 ${demoPending}건) · KIS 불명/전송 중 ${unresolvedCount}건 · 실시간 ${realtimeLabel}`,
        kisNote: `KIS 계좌: ${kisBalancePrefix}`,
      };
    case 'portfolio':
      return {
        available: true,
        tone: kisFreshness.hasBalance && !kisFreshness.isCurrent ? 'warn' : 'ok',
        statusLabel: `DEMO ${demoHoldings} · KIS ${kisFreshness.hasBalance ? `${kisHoldings}종목` : '미조회'}`,
        summary: `DEMO 현금 ${won(input.state.cash)}원 · 보유 ${demoHoldings}종목${kisFreshness.hasBalance ? ` · KIS 보유 ${kisHoldings}종목` : ''}`,
        kisNote: `KIS 잔고 신선도: ${kisBalancePrefix}`,
      };
    case 'strategies':
      return {
        available: true,
        tone: input.state.risk.halted ? 'danger' : activeStrategies > 0 ? 'ok' : 'neutral',
        statusLabel: `활성 ${activeStrategies}/${input.state.strategies.length}`,
        summary: `등록 전략 ${input.state.strategies.length}개 중 실행 중 ${activeStrategies}개 · 자동 재생 ${input.state.playing ? '켜짐' : '정지'} · 실시간 ${realtimeLabel}`,
        kisNote: `공통 안전: ${haltText}`,
      };
    case 'backtest':
      return {
        available: true,
        tone: 'neutral',
        statusLabel: `DEMO 틱 #${input.state.tick}`,
        summary: `저장 일봉 실험과 DEMO 합성(${input.state.instruments.length}종목) 분리 · 등록 전략 ${input.state.strategies.length}개`,
        kisNote: '백테스트는 주문 전송 0건',
      };
    case 'risk':
      return {
        available: true,
        tone: input.state.risk.halted || unresolvedCount > 0 ? 'danger' : 'ok',
        statusLabel: haltText,
        summary: `1회 한도 ${won(input.state.risk.maxOrder)}원 · 종목 한도 ${won(input.state.risk.maxPosition)}원 · 일일 손실 한도 ${won(input.state.risk.dailyLoss)}원 · 불명 ${unresolvedCount}건`,
        kisNote: `KIS 상태: ${kisBalancePrefix}`,
      };
    case 'journal':
      return {
        available: true,
        tone: 'ok',
        statusLabel: `저장 ${input.state.journal.length}건`,
        summary: `로컬 SQLite 매매일지 ${input.state.journal.length}건 보관 중 (설계실 요약에는 본문 원문 미표시)`,
        kisNote: '주문·KIS API 호출 0건',
      };
    case 'alerts':
      return {
        available: true,
        tone: unreadEvents > 0 ? 'warn' : 'ok',
        statusLabel: `미읽음 ${unreadEvents}/${input.state.events.length}`,
        summary: `최근 이벤트 ${input.state.events.length}건 중 미읽음 ${unreadEvents}건 · 실시간 ${realtimeLabel}`,
        kisNote: `공통 상태: ${haltText}`,
      };
    case 'data':
      return {
        available: true,
        tone: 'ok',
        statusLabel: `실시간 ${realtimeLabel}`,
        summary: `로컬 상태 ${DESIGN_DATA_PHASE_LABELS[input.status.phase]} · 합성 종목 ${input.state.instruments.length}개 · 실시간 ${realtimeLabel}`,
        kisNote: `KIS 잔고 기준: ${kisBalancePrefix}`,
      };
    case 'settings':
      return {
        available: true,
        tone: kisFreshness.isCurrent ? 'ok' : kisFreshness.freshness === 'error' || kisFreshness.freshness === 'partial' ? 'warn' : 'neutral',
        statusLabel: `KIS ${kisFreshness.phaseLabel}`,
        summary: `환경변수 단계 ${input.connection.injection.phase} · 인증 단계 ${input.connection.authentication.phase} · 잔고 ${input.connection.status.pages}페이지`,
        kisNote: `KIS 잔고 신선도: ${kisBalancePrefix}`,
      };
    case 'paper':
      return {
        available: true,
        tone: input.state.risk.halted || unresolvedCount > 0 ? 'danger' : kisFreshness.isCurrent ? 'ok' : 'warn',
        statusLabel: unresolvedCount > 0 ? `불명 ${unresolvedCount}건 차단` : haltText,
        summary: `불명/전송 중 ${unresolvedCount}건 · 실시간 ${realtimeLabel} · 수동 최대 수량 ${input.state.paperManualMaxQty ?? '기본'}`,
        kisNote: `KIS 계좌: ${kisBalancePrefix}`,
      };
    default:
      return {
        available: true,
        tone: 'ok',
        statusLabel: `로컬 ${DESIGN_DATA_PHASE_LABELS[input.status.phase]}`,
        summary: `설계실 읽기 전용 대조 중 (비-GET 0건 · KIS 자동 호출 0건) · 리비전 r${input.state.revision}`,
        kisNote: `KIS 계좌: ${kisBalancePrefix}`,
      };
  }
}

/** 시스템 구조(`architecture` 탭) 5대 보안·격리 불변식 정의. */
export interface SecurityInvariantItem {
  id: string;
  title: string;
  layer: string;
  rule: string;
  evidence: string;
}

export const SECURITY_INVARIANTS: readonly SecurityInvariantItem[] = [
  {
    id: 'zero-secret',
    title: '비밀값 0바이트 (브라우저·HTML·로컬 백업)',
    layer: 'Infisical → 로컬 API',
    rule: 'KIS 앱키·시크릿·계좌번호·access token은 서버 프로세스 메모리에서만 사용하며 브라우저 번들·응답·로그·로컬 백업에 0바이트 포함합니다.',
    evidence: 'docs/INFISICAL.md · src/pages/design-helpers.ts 화이트리스트 백업',
  },
  {
    id: 'fs-deny',
    title: 'server.fs.deny 로컬 파일 격리',
    layer: 'Vite 개발·정적 서빙',
    rule: '정적/개발 서버는 .env, SQLite DB 파일, 비밀 설정 디렉터리 접근을 원천 차단하고 127.0.0.1 루프백에만 바인딩합니다.',
    evidence: 'vite.config.ts server.fs.deny · tests/static-http.test.ts',
  },
  {
    id: 'single-kis-lock',
    title: '단일 KIS 세션 잠금 · 조회 직렬화',
    layer: '로컬 API → KIS 모의',
    rule: '토큰 재사용·만료 갱신과 GET 재시도 1회 상한을 유지하며, 응답 불명 주문은 자동 재전송하지 않고 REST 대조 전 신규 주문을 차단합니다.',
    evidence: 'shared/contracts.ts · tests/kis.test.ts · tests/paper.test.ts',
  },
  {
    id: 'block-live-order',
    title: '실전(Real) 주문 전송 영구 차단',
    layer: '로컬 API · 매매 경로',
    rule: '모의투자 VTS(VTTC*) TR만 허용하며 실전 도메인·TR 전환 경로 및 자동 폴백을 제공하지 않습니다.',
    evidence: 'src/specs.ts S3 · tests/kis.test.ts',
  },
  {
    id: 'cancel-revise-409',
    title: '웹 정정·취소 409 Conflict 차단 유지',
    layer: '로컬 API · /paper',
    rule: 'KIS 웹 정정·취소 API 경로는 409로 차단 상태를 유지하고, /paper에서 명시적 저장 원장 대조 및 유일 후보 불명 복구만 허용합니다.',
    evidence: 'src/specs.ts paper · tests/paper.test.ts',
  },
];

/** 시스템 구조(`architecture` 탭) 4개 계층 실시간 상태 요약. */
export interface ArchitectureLayerStatus {
  id: 'browser' | 'api' | 'sqlite' | 'kis';
  name: string;
  tone: DesignHudTone;
  badge: string;
  detail: string;
}

/** 4개 아키텍처 계층의 현재 읽기 전용 상태를 요약한다(오프라인 시 로컬 API·저장·KIS 모두 `미확인` 분리). */
export function buildArchitectureLayerStatuses(input: DesignRuntimeInput): ArchitectureLayerStatus[] {
  if (!input.available) {
    return [
      {
        id: 'browser',
        name: '브라우저 UI',
        tone: 'neutral',
        badge: '실행 중 (읽기 전용)',
        detail: '설계실 정적 카탈로그 16화면·공식 자료 10건 표시 중. 비-GET 요청 0건.',
      },
      {
        id: 'api',
        name: '로컬 API (127.0.0.1)',
        tone: 'warn',
        badge: '미확인',
        detail: '로컬 서버 응답 전 또는 오프라인 상태입니다 (미확인).',
      },
      {
        id: 'sqlite',
        name: '로컬 저장 (SQLite)',
        tone: 'warn',
        badge: '미확인',
        detail: '서버 연결이 확인되기 전에는 저장 리비전·한도를 미확인으로 분리합니다.',
      },
      {
        id: 'kis',
        name: 'KIS 모의 (REST / WS)',
        tone: 'warn',
        badge: '미확인',
        detail: '로컬 상태 미확인으로 KIS 잔고·실시간 상태를 미확인으로 유지합니다.',
      },
    ];
  }

  const kisFreshness = evaluateDesignKisFreshness(true, input.connection);
  const realtimeLabel = input.realtime
    ? DESIGN_REALTIME_PHASE_LABELS[input.realtime.phase]
    : '미연결';

  return [
    {
      id: 'browser',
      name: '브라우저 UI',
      tone: 'ok',
      badge: '정상 · 읽기 전용',
      detail: `서버 기준 시각 ${formatServerNowKst(input.validServerNow)} · 비밀값 0바이트`,
    },
    {
      id: 'api',
      name: '로컬 API (127.0.0.1)',
      tone: input.state.risk.halted ? 'danger' : 'ok',
      badge: `로컬 ${DESIGN_DATA_PHASE_LABELS[input.status.phase]}`,
      detail: `${input.state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'} · 1회 한도 ${won(input.state.risk.maxOrder)}원 · 불명 ${input.paperRisk?.unresolvedCount ?? 0}건`,
    },
    {
      id: 'sqlite',
      name: '로컬 저장 (SQLite)',
      tone: 'ok',
      badge: `리비전 r${input.state.revision}`,
      detail: `관심 ${input.state.watchlist.length} · 주문 ${input.state.orders.length} · 전략 ${input.state.strategies.length} · 일지 ${input.state.journal.length}건`,
    },
    {
      id: 'kis',
      name: 'KIS 모의 (REST / WS)',
      tone: kisFreshness.isCurrent
        ? 'ok'
        : kisFreshness.freshness === 'none'
          ? 'neutral'
          : 'warn',
      badge: `REST ${kisFreshness.phaseLabel} · WS ${realtimeLabel}`,
      detail: `${kisFreshness.note}${kisFreshness.lastSuccessAtKst !== '없음' ? ` · 최종 전체 성공 ${kisFreshness.lastSuccessAtKst}` : ''}`,
    },
  ];
}

/** 주문 흐름(`flow` 탭) 5단계별 DEMO 합성 vs KIS 모의 대조 정보. */
export interface OrderStepComparison {
  stepIndex: number;
  title: string;
  demoBehavior: string;
  kisBehavior: string;
  guardRule: string;
}

export const ORDER_STEP_COMPARISONS: readonly OrderStepComparison[] = [
  {
    stepIndex: 0,
    title: '입력·확인',
    demoBehavior: '/trade?mode=demo에서 합성 8종목의 지정가·수량을 고정하고 확인 다이얼로그에서 로컬 요청 ID를 발급합니다.',
    kisBehavior: '/paper에서 숫자 6자리 종목코드·가격·수량을 수동 확인하고 탭 저장소에 요청 내용과 고유 requestId를 보존합니다.',
    guardRule: '영문 포함 코드 주문 제한, 빈 값·소수 수량·범위 초과 즉시 거부, 자동 주문 전송 0건.',
  },
  {
    stepIndex: 1,
    title: '서버 위험 검사',
    demoBehavior: '합성 현금·보유수량에서 미체결 매수 예약액(0.015% 예상 수수료 포함)·매도 예약 수량을 차감한 뒤 공통 한도를 검사합니다.',
    kisBehavior: 'KIS 최신 전체 성공 잔고와 60초 이내 주문 대조, 불명/전송 중 0건, 공통 한도·긴급정지·수동 최대 수량을 서버에서 검사합니다.',
    guardRule: '클라이언트 사전 검증과 무관하게 서버 API 진입점에서 동일한 공통 위험 규칙을 강제합니다.',
  },
  {
    stepIndex: 2,
    title: '접수 기록',
    demoBehavior: 'SQLite에 DEMO 주문(pending)과 이벤트를 원자적으로 기록하고 즉시 예약액·예약 수량을 반영합니다.',
    kisBehavior: 'KIS 모의 order-cash 응답의 증권사 주문번호(brokerId)와 내부 requestId를 로컬 원장·감사(paper_audit)에 함께 저장합니다.',
    guardRule: '응답이 불명확(unknown)하면 자동 재전송하지 않으며, 동일 requestId는 서버 멱등성으로 중복 접수를 차단합니다.',
  },
  {
    stepIndex: 3,
    title: '체결·취소',
    demoBehavior: '다음 합성 봉 재생 시 지정가 도달 여부를 평가해 체결하며, 미체결 주문은 /orders에서 즉시 취소해 예약을 반환합니다.',
    kisBehavior: 'REST 일별 주문 체결(inquire-daily-ccld)과 잔고 연속조회로 대조합니다. 웹 정정·취소 경로는 409 차단 상태를 유지합니다.',
    guardRule: '같은 원주문의 부분체결 직후 잔량 취소는 장중 미관측 1건 예외(#25 종결 · 2026-11-20 기록). 실시간 통보 수신 후에도 REST 원장 재확인이 필요합니다.',
  },
  {
    stepIndex: 4,
    title: '잔고·이벤트 반영',
    demoBehavior: '체결가·수량·수수료로 DEMO 현금과 보유수량을 즉시 갱신하고 원인 전략과 이벤트를 기록합니다.',
    kisBehavior: '전체 페이지 잔고 성공(complete=true)과 주문 대조 시각을 보존하며, 재시작 시 모든 실행 전략을 정지하고 대조 전 재개를 막습니다.',
    guardRule: '불명·전송 중 건이 남아 있으면 서버가 위험관리 긴급정지 해제 및 신규 KIS 주문을 차단합니다.',
  },
];

/** 주문 흐름(`flow` 탭) 현재 위험 한도·긴급정지 실시간 맥락. */
export interface FlowRiskContext {
  available: boolean;
  halted: boolean | null;
  haltedLabel: string;
  maxOrderText: string;
  maxPositionText: string;
  dailyLossText: string;
  unresolvedText: string;
}

/** 현재 로컬 위험 한도와 긴급정지 상태를 읽기 전용으로 포맷한다(오프라인 시 전부 `미확인`). */
export function buildFlowRiskContext(input: DesignRuntimeInput): FlowRiskContext {
  if (!input.available) {
    return {
      available: false,
      halted: null,
      haltedLabel: '미확인 (로컬 오프라인)',
      maxOrderText: '미확인',
      maxPositionText: '미확인',
      dailyLossText: '미확인',
      unresolvedText: '미확인',
    };
  }

  return {
    available: true,
    halted: input.state.risk.halted,
    haltedLabel: input.state.risk.halted ? '긴급정지 켜짐 (신규 주문 차단)' : '긴급정지 꺼짐',
    maxOrderText: `${won(input.state.risk.maxOrder)}원`,
    maxPositionText: `${won(input.state.risk.maxPosition)}원`,
    dailyLossText: `${won(input.state.risk.dailyLoss)}원`,
    unresolvedText: `${input.paperRisk?.unresolvedCount ?? 0}건`,
  };
}

/** 개발 단계(`roadmap` 탭) 최근 완료 마일스톤 항목. */
export interface RoadmapMilestone {
  id: string;
  title: string;
  rangeLabel: string;
  status: string;
  summary: string;
  referenceUrl: string;
}

const REPOSITORY_URL = 'https://github.com/krdn/gon-stock03';

export const RECENT_MILESTONES: readonly RoadmapMilestone[] = [
  {
    id: 'strategy-studio',
    title: '전략 스튜디오 1–5단계 고도화',
    rangeLabel: '#231–#254',
    status: '완료',
    summary: '규칙 빌더·자산배분 포트폴리오 규칙·청산 오버레이·저장 일봉 실험 재현 및 연구 도움말 통합을 완료했습니다.',
    referenceUrl: `${REPOSITORY_URL}/pull/254`,
  },
  {
    id: 'ui-v2-sweep',
    title: '전 화면 AGI UI/UX v2 업그레이드',
    rangeLabel: '#259–#300',
    status: '16/16 완성',
    summary: '기본 15화면과 /settings/trading 매매 설정에 4탭 WAI-ARIA 도움말, 관제 HUD, 진단 허브, 0바이트 보안 백업을 일관 적용했습니다.',
    referenceUrl: `${REPOSITORY_URL}/pull/300`,
  },
  {
    id: 'infisical-ci',
    title: 'Infisical CI 비밀값 스캔 강화',
    rangeLabel: '#286',
    status: '완료',
    summary: '비밀값·토큰·계좌번호 유출 방지 자동 검증과 환경변수 주입 경계 감사를 CI 파이프라인에 통합했습니다.',
    referenceUrl: `${REPOSITORY_URL}/pull/286`,
  },
  {
    id: 'dynamic-e2e-port',
    title: '동적 E2E 포트 격리 인프라',
    rangeLabel: '#291',
    status: '완료',
    summary: 'E2E_PORT 동적 포트 할당으로 운영 포트(4303/4304)와 무충돌 병렬 브라우저 테스트 환경을 확립했습니다.',
    referenceUrl: `${REPOSITORY_URL}/pull/291`,
  },
];

/**
 * 로컬 설계·아키텍처 진단 스냅샷 화이트리스트 JSON 계약.
 * 비밀값·토큰·계좌번호·주문번호(`brokerId`·`requestId`)·자유 오류 원문(`rawErrorText`)·검색어 원문을 0바이트 제외한다.
 */
export interface DesignDiagnosticPayload {
  schema: 'gon-stock03.design-diagnostic.v1';
  exportedAtKst: string;
  clockValid: boolean;
  available: boolean;
  coverage: {
    totalScreens: number;
    baseRegistryScreens: number;
    linkedSubScreens: number;
    v2CompletedScreens: number;
    readOnlyScreens: number;
    explicitWriteScreens: number;
    officialSourcesCount: number;
    roadmapStagesCount: number;
    totalApiContracts: number;
    groups: Record<string, number>;
  };
  runtime: {
    localStatusPhase: DataStatus['phase'] | 'unknown';
    halted: boolean | null;
    limits: {
      maxOrder: number;
      maxPosition: number;
      dailyLoss: number;
    } | null;
    realtimePhase: RealtimeStatus['phase'] | 'unknown';
    unresolvedOrderCount: number | null;
    kis: {
      available: boolean;
      isCurrent: boolean;
      hasBalance: boolean;
      freshness: DesignKisFreshnessKind;
      phase: DataStatus['phase'] | 'unknown';
      lastSuccessAtKst: string;
    };
    counts: {
      watchlist: number;
      demoPositions: number;
      demoPendingOrders: number;
      strategies: number;
      activeStrategies: number;
      journal: number;
      unreadEvents: number;
    } | null;
  };
  activeView: {
    tab: string;
    selectedScreenId: string | null;
    screenSearchActive: boolean;
    screenGroupFilter: string;
    screenStageFilter: string;
    screenBoundaryFilter: 'all' | SafetyBoundaryKind;
    filteredScreenCount: number;
    apiSearchActive: boolean;
    apiGroupFilter: string;
    filteredApiCount: number;
  };
  securityBoundary: {
    whitelistOnly: true;
    excludedCategories: readonly (typeof DESIGN_DIAGNOSTIC_EXCLUDED_CATEGORIES)[number][];
  };
}

/** 로컬 진단 백업 생성 입력. */
export interface DesignDiagnosticInput extends DesignRuntimeInput {
  tab: string;
  selectedScreenId: string | null;
  screenSearchQuery: string;
  screenGroupFilter: string;
  screenStageFilter: string;
  screenBoundaryFilter: 'all' | SafetyBoundaryKind;
  filteredScreenCount: number;
  apiSearchQuery: string;
  apiGroupFilter: string;
  filteredApiCount: number;
}

const VALID_DESIGN_TABS = new Set(['overview', 'screens', 'architecture', 'flow', 'roadmap', 'sources']);
const VALID_GROUPS = new Set<string>(['all', ...DESIGN_SCREEN_GROUPS]);
const VALID_STAGES = new Set<string>(['all', ...DESIGN_STAGES]);
const VALID_SCREEN_IDS = new Set<string>(DESIGN_SCREEN_CATALOG.map(s => s.id));

/**
 * 화이트리스트 필드만으로 설계실 로컬 진단 JSON 페이로드를 생성한다.
 * 오프라인(`!available`) 시 실시간 필드를 `null`/`"unknown"`으로 분리하고
 * 비밀값·토큰·계좌번호·주문번호·자유 오류 원문·검색어 원문을 0바이트 제외한다.
 */
export function buildDesignDiagnosticPayload(input: DesignDiagnosticInput): DesignDiagnosticPayload {
  const groups: Record<string, number> = {};
  for (const group of DESIGN_SCREEN_GROUPS) {
    groups[group] = DESIGN_SCREEN_CATALOG.filter(item => item.group === group).length;
  }

  const totalScreens = DESIGN_SCREEN_CATALOG.length;
  const readOnlyScreens = DESIGN_SCREEN_CATALOG.filter(item => item.safetyBoundary === 'read-only').length;
  const kisFreshness = evaluateDesignKisFreshness(input.available, input.connection);

  const safeTab = VALID_DESIGN_TABS.has(input.tab) ? input.tab : 'overview';
  const safeScreenId = input.selectedScreenId && VALID_SCREEN_IDS.has(input.selectedScreenId)
    ? input.selectedScreenId
    : null;
  const safeScreenGroup = VALID_GROUPS.has(input.screenGroupFilter) ? input.screenGroupFilter : 'all';
  const safeScreenStage = VALID_STAGES.has(input.screenStageFilter) ? input.screenStageFilter : 'all';
  const safeApiGroup = VALID_GROUPS.has(input.apiGroupFilter) ? input.apiGroupFilter : 'all';

  return {
    schema: 'gon-stock03.design-diagnostic.v1',
    exportedAtKst: formatServerNowKst(input.validServerNow),
    clockValid: input.validServerNow !== null,
    available: input.available,
    coverage: {
      totalScreens,
      baseRegistryScreens: screens.length,
      linkedSubScreens: totalScreens - screens.length,
      v2CompletedScreens: DESIGN_SCREEN_CATALOG.filter(item => item.v2Prs.length > 0).length,
      readOnlyScreens,
      explicitWriteScreens: totalScreens - readOnlyScreens,
      officialSourcesCount: sources.length,
      roadmapStagesCount: DESIGN_STAGES.length,
      totalApiContracts: TOTAL_API_CONTRACT_COUNT,
      groups,
    },
    runtime: input.available
      ? {
        localStatusPhase: input.status.phase,
        halted: input.state.risk.halted,
        limits: {
          maxOrder: input.state.risk.maxOrder,
          maxPosition: input.state.risk.maxPosition,
          dailyLoss: input.state.risk.dailyLoss,
        },
        realtimePhase: input.realtime?.phase ?? 'stopped',
        unresolvedOrderCount: input.paperRisk?.unresolvedCount ?? 0,
        kis: {
          available: true,
          isCurrent: kisFreshness.isCurrent,
          hasBalance: kisFreshness.hasBalance,
          freshness: kisFreshness.freshness,
          phase: kisFreshness.phase,
          lastSuccessAtKst: kisFreshness.lastSuccessAtKst,
        },
        counts: {
          watchlist: input.state.watchlist.length,
          demoPositions: input.state.positions.filter(p => p.qty > 0).length,
          demoPendingOrders: input.state.orders.filter(o => o.status === 'pending').length,
          strategies: input.state.strategies.length,
          activeStrategies: input.state.strategies.filter(s => s.active).length,
          journal: input.state.journal.length,
          unreadEvents: input.state.events.filter(e => !e.read).length,
        },
      }
      : {
        localStatusPhase: 'unknown',
        halted: null,
        limits: null,
        realtimePhase: 'unknown',
        unresolvedOrderCount: null,
        kis: {
          available: false,
          isCurrent: false,
          hasBalance: false,
          freshness: 'unknown',
          phase: 'unknown',
          lastSuccessAtKst: '미확인',
        },
        counts: null,
      },
    activeView: {
      tab: safeTab,
      selectedScreenId: safeScreenId,
      screenSearchActive: input.screenSearchQuery.trim().length > 0,
      screenGroupFilter: safeScreenGroup,
      screenStageFilter: safeScreenStage,
      screenBoundaryFilter: input.screenBoundaryFilter,
      filteredScreenCount: input.filteredScreenCount,
      apiSearchActive: input.apiSearchQuery.trim().length > 0,
      apiGroupFilter: safeApiGroup,
      filteredApiCount: input.filteredApiCount,
    },
    securityBoundary: {
      whitelistOnly: true,
      excludedCategories: [...DESIGN_DIAGNOSTIC_EXCLUDED_CATEGORIES],
    },
  };
}

/** 화이트리스트 설계실 진단 페이로드로부터 0바이트 비밀·오류 원문 차단 Markdown 요약을 생성한다. */
export function buildDesignDiagnosticMarkdown(payload: DesignDiagnosticPayload): string {
  const kisLine = !payload.available
    ? '- KIS 모의 계좌 신선도: 미확인 (로컬 서버 오프라인)'
    : payload.runtime.kis.isCurrent
      ? `- KIS 모의 계좌 신선도: 최신 전체 성공 (단계 ${DESIGN_DATA_PHASE_LABELS[payload.runtime.kis.phase as DataStatus['phase']]}, 기준 ${payload.runtime.kis.lastSuccessAtKst})`
      : payload.runtime.kis.hasBalance
        ? `- KIS 모의 계좌 신선도: 이전 전체 성공값 · 최신 아님 (신선도 ${payload.runtime.kis.freshness}, 기준 ${payload.runtime.kis.lastSuccessAtKst})`
        : `- KIS 모의 계좌 신선도: 잔고 조회 전 또는 미확인 (신선도 ${payload.runtime.kis.freshness})`;

  const runtimeLine = !payload.available || !payload.runtime.limits || !payload.runtime.counts
    ? '- 실시간 런타임 상태: 미확인 (로컬 서버 오프라인)'
    : `- 실시간 런타임 상태: 로컬 ${DESIGN_DATA_PHASE_LABELS[payload.runtime.localStatusPhase as DataStatus['phase']]} · ${payload.runtime.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'} · 실시간 ${DESIGN_REALTIME_PHASE_LABELS[payload.runtime.realtimePhase as RealtimeStatus['phase']]} · 불명 ${payload.runtime.unresolvedOrderCount}건 · 한도(1회 ${won(payload.runtime.limits.maxOrder)}원 / 종목 ${won(payload.runtime.limits.maxPosition)}원 / 일손실 ${won(payload.runtime.limits.dailyLoss)}원)`;

  const countsLine = !payload.available || !payload.runtime.counts
    ? '- 로컬 집계 요약: 미확인'
    : `- 로컬 집계 요약: 관심 ${payload.runtime.counts.watchlist}종목 · DEMO 보유 ${payload.runtime.counts.demoPositions}종목 · 미체결 ${payload.runtime.counts.demoPendingOrders}건 · 전략 ${payload.runtime.counts.activeStrategies}/${payload.runtime.counts.strategies}개 · 일지 ${payload.runtime.counts.journal}건 · 미읽음 알림 ${payload.runtime.counts.unreadEvents}건`;

  return [
    '# GON Stock 설계실(/design) 진단 요약',
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    `- 로컬 서버 가용성: ${payload.available ? '정상 연결' : '오프라인 (미확인)'}`,
    `- 전 화면 커버리지: ${payload.coverage.v2CompletedScreens}/${payload.coverage.totalScreens} 화면 v2 완성 (기본 레지스트리 ${payload.coverage.baseRegistryScreens} + 매매 설정 ${payload.coverage.linkedSubScreens})`,
    `- 안전 경계 분포: 읽기 전용 ${payload.coverage.readOnlyScreens}화면 · 명시적 쓰기 ${payload.coverage.explicitWriteScreens}화면 · 공식 조사 S1–S${payload.coverage.officialSourcesCount} · 총 API 계약 ${payload.coverage.totalApiContracts}개`,
    runtimeLine,
    kisLine,
    countsLine,
    `- 현재 설계실 뷰: 탭 ${payload.activeView.tab} · 화면 필터 결과 ${payload.activeView.filteredScreenCount}/${payload.coverage.totalScreens} · API 지도 결과 ${payload.activeView.filteredApiCount}건`,
    '- 읽기 전용 경계: 설계실 진입·6탭 전환·도움말·검색·필터·로컬 백업 전 과정 비-GET 요청 0건, KIS 업무 API 자동 호출 0건',
    '- 검증 경계: 오프라인 단위·격리 E2E·브라우저 실측 완료 범위와 #25 종결(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외) · #197(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용) 장중 운용 수용 대기를 분리합니다.',
    '- 보안 경계: 화이트리스트 필드만 직렬화 (비밀값·토큰·계좌번호·주문번호(brokerId·requestId)·자유 오류 원문 0바이트 제외)',
  ].join('\n');
}
