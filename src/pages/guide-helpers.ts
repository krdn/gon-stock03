import {
  AUTOPILOT_PHASE_META,
  AUTOPILOT_SOCKET_OWNER_LABELS,
  AUTOPILOT_WS_MODE_META,
  readAutopilotSnapshot,
} from '../components/paper-autopilot-helpers';
import { phaseLabels } from '../components/ui';
import { DEFAULT_PAPER_MAX_QTY } from '../../shared/contracts';
import { won, type ConnectionState, type DataStatus, type PaperRiskSnapshot, type State } from '../../shared/model';
import { AUTOPILOT_LEDGER_BUY_CAP, AUTOPILOT_LEDGER_HARD_CAP } from '../../shared/paper-autopilot';
import type { RealtimeStatus } from '../../shared/realtime';

/** `/guide` 실시간 배지 및 게이트 상태 시각 톤. */
export type GuideTone = 'ok' | 'info' | 'warn' | 'danger' | 'neutral';

/** 상단 실시간 요약 보드 카드 항목. */
export interface GuideLiveBadge {
  id: string;
  label: string;
  value: string;
  badgeText: string;
  detail: string;
  tone: GuideTone;
  to: string;
  actionLabel: string;
}

/** Fail-Closed 8중 안전 게이트 카드 항목. */
export interface GuideGateItem {
  id: string;
  order: number;
  title: string;
  stateField: string;
  statusLabel: string;
  tone: GuideTone;
  summary: string;
  detail: string;
  to: string;
  actionLabel: string;
}

/** 현재 시점에서 주문·가동을 막고 있는 조건 자동 진단 항목. */
export interface GuideBlockerItem {
  id: string;
  severity: 'danger' | 'warn' | 'info';
  title: string;
  reason: string;
  field: string;
  to: string;
  actionLabel: string;
}

/** 6단계 실전 흐름의 단계별 실시간 상태. */
export interface GuideStepStatus {
  stepNumber: number;
  badgeLabel: string;
  tone: GuideTone;
  liveNote: string;
}

/** 6단계 실전 사용 흐름 정적 명세. */
export interface GuideStepSpec {
  number: number;
  id: string;
  shortTitle: string;
  title: string;
  summary: string;
  tasks: readonly string[];
  caution: string;
  links: readonly { label: string; to: string }[];
}

/** 트러블슈팅 점검표 분류. */
export type GuideTroubleshootCategory = 'all' | 'common' | 'kis' | 'autopilot' | 'limits' | 'demo';

/** 트러블슈팅 점검표 행. */
export interface GuideTroubleshootRow {
  id: string;
  category: Exclude<GuideTroubleshootCategory, 'all'>;
  symptom: string;
  field: string;
  action: string;
  to: string;
  linkLabel: string;
}

/** 16개 화면 지도 그룹 필터. */
export type GuideScreenGroup =
  | 'all'
  | '워크스페이스'
  | '매매'
  | '전략 연구'
  | '운영'
  | 'KIS 연결'
  | '프로젝트';

/** 16개 화면 지도 카드. */
export interface GuideScreenCard {
  id: string;
  title: string;
  path: string;
  group: Exclude<GuideScreenGroup, 'all'>;
  role: string;
  keyActions: string;
  nextFlow: string;
}

/** `buildGuideLiveSummary` 입력 컨텍스트 (`useWorkbench()` 파생, 추가 fetch 0건). */
export interface GuideLiveContext {
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  paperRisk?: PaperRiskSnapshot;
  realtime?: RealtimeStatus;
  available: boolean;
  serverNow: number;
}

/** `buildGuideLiveSummary` 출력 모델. */
export interface GuideLiveSummary {
  trustworthy: boolean;
  localPhaseLabel: string;
  localPhaseTone: GuideTone;
  observedAtLabel: string;
  serverNowLabel: string;
  summaryBadges: GuideLiveBadge[];
  gates: GuideGateItem[];
  blockers: GuideBlockerItem[];
  stepStatuses: GuideStepStatus[];
}

const KST_FORMATTER = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

/** 실시간 WebSocket 단계 한국어 라벨. */
const REALTIME_PHASE_LABELS: Record<RealtimeStatus['phase'], string> = {
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: 'REST 대조 필요',
  ready: '대조 완료',
  disconnected: '연결 끊김',
  error: '오류',
};

/** 5대 실행 주체 상호 배타(`409 MODE_CONFLICT`) 규칙 목록. */
export const GUIDE_MUTUAL_EXCLUSION_MODES = [
  {
    id: 'autopilot',
    title: '자율 모의매매 (Paper Autopilot)',
    path: '/paper',
    desc: '상단 관제판에서 가동(Arm). 가동 중에는 장전 승인·개별 KIS 전략·수동 WS 시작이 409 MODE_CONFLICT로 차단됩니다.',
  },
  {
    id: 'morning',
    title: '장전 승인 포트폴리오',
    path: '/portfolio?environment=kis-paper',
    desc: '개장 전 보고서 승인 시 당일 매매 감시가 활성화되며, 해제 또는 장마감 전까지 자율 모의매매와 동시 실행할 수 없습니다.',
  },
  {
    id: 'contract',
    title: '전용 단일 전략 계약',
    path: '/settings/trading/strategy/1',
    desc: 'KIS_STRATEGY_CONTRACT_FILE 전용 프로세스 실행 시 자율 모의매매는 restricted_disabled로 잠기고 고정 계약만 허용됩니다.',
  },
  {
    id: 'once',
    title: '1회 한정 수동 승인',
    path: '/settings/trading/once/1',
    desc: 'KIS_PAPER_APPROVAL_FILE 전용 실행은 1회 소비 직후 자동으로 긴급정지를 켜며 일반 동기화·자율 운용을 차단합니다.',
  },
  {
    id: 'manual-ws',
    title: '수동 실시간 WebSocket',
    path: '/paper',
    desc: '수동 실시간 구독이 소켓(socketOwner: manual)을 점유 중이면 먼저 정지해야 자율 모의매매를 가동할 수 있습니다.',
  },
] as const;

/** 6단계 실전 운영 워크플로우 정적 명세. */
export const GUIDE_WORKFLOW_STEPS: readonly GuideStepSpec[] = [
  {
    number: 1,
    id: 'connect',
    shortTitle: '연결·한도',
    title: '연결·계좌·안전 한도 확인',
    summary: 'Infisical 키 주입 상태, KIS 모의 토큰·잔고 전체 페이지 수신, 공통 주문 한도와 긴급정지 상태를 점검합니다.',
    tasks: [
      '/settings에서 필수 4키 주입(present)을 확인하고 모의 잔고 조회를 1회 실행합니다.',
      '/risk에서 1회 주문 한도·종목별 최대 투자금·일일 손실 한도와 긴급정지 꺼짐을 확인합니다.',
      '/settings/trading/general에서 KIS 수동 1회 최대 수량 한도를 점검합니다.',
    ],
    caution: '자율 모의매매 유효 한도는 min(공통 risk, 자율 policy)로 클램핑됩니다. 공통 한도가 더 낮으면 그 금액에서 먼저 차단됩니다.',
    links: [
      { label: '연결·설정 열기', to: '/settings' },
      { label: '위험관리 열기', to: '/risk' },
      { label: '일반 한도 설정', to: '/settings/trading/general' },
    ],
  },
  {
    number: 2,
    id: 'data',
    shortTitle: '데이터·종목',
    title: '시장 데이터·관심종목 준비',
    summary: 'KRX 공개 마스터와 KIS 저장 일봉의 거래일 달력 검증 상태를 확인하고 관찰 대상 종목을 정리합니다.',
    tasks: [
      '/data에서 공개 마스터, KIS 저장 일봉, 장후 동기화(post_close)의 달력 검증 통과 여부를 확인합니다.',
      '/market에서 국내 주식·ETF를 검색하고 현재 페이지 KIS 시세를 비교해 관심종목으로 등록합니다.',
      '/watchlist에서 등록 종목의 시세를 이어서 관찰합니다.',
    ],
    caution: 'KRX 운영 캘린더는 2026~2027년 기준이며 2028년 이후 및 미공지 특수개장일(2027-01-04·2027-11-18)은 자동 Fail-Closed 됩니다.',
    links: [
      { label: '데이터 상태 열기', to: '/data' },
      { label: '시장 탐색 열기', to: '/market' },
      { label: '관심종목 열기', to: '/watchlist' },
    ],
  },
  {
    number: 3,
    id: 'research',
    shortTitle: '검증·승격',
    title: '백테스트·전략 스튜디오 검증',
    summary: '저장 일봉 기준 백테스트와 격리 연구 DB(.local/research.sqlite) 기반 진화·Ablation·Shadow Arena로 승격 후보를 선별합니다.',
    tasks: [
      '/backtest에서 KIS 저장 일봉(다음 봉 시가 체결)으로 수수료·슬리피지 반영 재현을 확인합니다.',
      '/strategies 7탭(개요·진화 랩·게놈 빌더·가드레일 Ablation·검증 랩·아레나·운영 전략)에서 후보를 심사합니다.',
      'PromotionGuard를 통과한 후보는 /paper 자율 SignalBook에 읽기 전용으로 반영되거나 /settings/trading에서 개별 계약으로 고정합니다.',
    ],
    caution: '전략 스튜디오와 Plane R/A 연구 API는 주문 API를 절대 호출하지 않으며, Plane L(실거래)은 영구 잠금입니다.',
    links: [
      { label: '전략 스튜디오 열기', to: '/strategies' },
      { label: '백테스트 열기', to: '/backtest' },
    ],
  },
  {
    number: 4,
    id: 'execute',
    shortTitle: 'Shadow→모의',
    title: 'Shadow 검증 후 KIS 모의 실행',
    summary: '먼저 /paper 자율 관제판을 shadow 모드로 가동해 신호와 차단 사유를 검증한 뒤 live_paper 또는 수동·전용 계약으로 집행합니다.',
    tasks: [
      '/paper 상단 관제판에서 executionMode를 shadow로 저장·가동(Arm)해 SignalBook 후보·veto 사유·가상 신호 로그를 검증합니다.',
      '검증 완료 후 live_paper로 전환·확인 체크 후 가동하거나, /trade 시세 확인 뒤 /paper에서 수동 지정가 주문을 전송합니다.',
      '단일 전략 고정 실행은 /settings/trading/strategy/1, 장전 계획 승인은 /portfolio?environment=kis-paper에서 진행합니다.',
    ],
    caution: '자율 모의매매·장전 승인·전용 전략 계약·1회 승인·수동 WS는 상호 배타(409 MODE_CONFLICT)이며, 개장 후 첫 가동 시 개장 기준자산 미검증(baselineUnverified)으로 신규 매수가 보류됩니다.',
    links: [
      { label: 'KIS 모의 매매 열기', to: '/paper' },
      { label: '트레이딩 열기', to: '/trade' },
      { label: '매매 설정 열기', to: '/settings/trading' },
      { label: '포트폴리오 열기', to: '/portfolio?environment=kis-paper' },
    ],
  },
  {
    number: 5,
    id: 'monitor',
    shortTitle: '장중 관제',
    title: '장중 관제·주문 대조·불명 복구',
    summary: '읽기 전용 대시보드와 주문 원장·알림으로 체결 진행과 WS 상태를 감시하고, 이상 시 즉시 정지·복구합니다.',
    tasks: [
      '/dashboard에서 KIS 모의 총 평가자산·보유 상위 종목·오늘 할 일을 POST 0건으로 상시 점검합니다.',
      '/orders에서 KIS 현재/지난 원장과 단건 감사 타임라인, DEMO 미체결 정정·취소를 관리합니다.',
      '응답 불명(unknown) 주문이 발생하면 재전송하지 말고 /paper에서 계좌 대조 및 명시적 불명 복구를 완료합니다.',
    ],
    caution: 'unknown 또는 sending 주문이 1건이라도 남아 있으면 신규 KIS 주문·자율 가동·긴급정지 해제가 모두 서버에서 차단됩니다.',
    links: [
      { label: '대시보드 열기', to: '/dashboard' },
      { label: '주문·체결 열기', to: '/orders' },
      { label: '알림·이벤트 열기', to: '/alerts' },
    ],
  },
  {
    number: 6,
    id: 'postclose',
    shortTitle: '장후 마감',
    title: '장후 시세 동기화·매매일지 복기',
    summary: '장 마감 10분 이후(15:40 KST, 수능일 16:40 KST) 시세를 동기화하고 체결·판단 결과를 일지에 기록합니다.',
    tasks: [
      '/data에서 장후 시세 동기화(post_close) 결과와 달력 검증 상태를 확인합니다.',
      '자율 모의매매 autoPostClose가 켜져 있으면 장후 마감 요약과 일지 연동(dailyClose.journalId)을 확인합니다.',
      '/journal에 당일 진입·청산 판단 근거와 개선점을 남깁니다.',
    ],
    caution: '당일 시세 동기화는 정규장 마감 후 10분 버퍼가 지난 뒤에만 허용되며, 그 이전 요청은 BEFORE_CLOSE_BUFFER로 스킵됩니다.',
    links: [
      { label: '데이터 상태 열기', to: '/data' },
      { label: '매매일지 열기', to: '/journal' },
      { label: '주문·체결 열기', to: '/orders' },
    ],
  },
];

/** 증상별 트러블슈팅 점검표 카테고리 라벨. */
export const GUIDE_TROUBLESHOOT_CATEGORIES: readonly { id: GuideTroubleshootCategory; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'common', label: '공통·긴급정지' },
  { id: 'kis', label: 'KIS 연결·복구' },
  { id: 'autopilot', label: '자율 모의매매' },
  { id: 'limits', label: '한도·계약·달력' },
  { id: 'demo', label: 'DEMO 연습' },
];

/** "왜 주문이 안 나가지?" 증상별 즉시 점검표 (14건, 실제 라우트와 정확한 필드명 기준). */
export const GUIDE_TROUBLESHOOT_ROWS: readonly GuideTroubleshootRow[] = [
  {
    id: 'local-unready',
    category: 'common',
    symptom: '화면 전체의 주문·저장 버튼이 비활성화됨 ("최신 로컬 상태 확인 필요")',
    field: 'status.phase !== "ready" | status.complete === false',
    action: '로컬 API(4304) 동작을 확인하고 상단 다시 확인을 누르세요.',
    to: '/settings',
    linkLabel: '연결·설정',
  },
  {
    id: 'risk-halted',
    category: 'common',
    symptom: 'DEMO·KIS 수동·전략·자율 신규 주문이 전부 차단됨',
    field: 'risk.halted === true',
    action: '미해결 주문이 없음을 확인한 뒤 위험관리에서 긴급정지를 해제하세요.',
    to: '/risk',
    linkLabel: '위험관리',
  },
  {
    id: 'unresolved-order',
    category: 'kis',
    symptom: '긴급정지 해제나 신규 KIS 주문·자율 가동이 서버에서 거부됨',
    field: 'paperRisk.unresolvedCount > 0',
    action: '재전송하지 말고 KIS 계좌 대조 및 번호 없는 unknown 주문의 명시적 복구를 완료하세요.',
    to: '/paper',
    linkLabel: 'KIS 모의 매매',
  },
  {
    id: 'kis-unconfigured',
    category: 'kis',
    symptom: 'KIS 모의 주문 또는 자율 가동 시 "계좌 설정 필요" 오류',
    field: 'connection.configured === false | connection.injection.phase !== "present"',
    action: 'Infisical dev /kis 4종 키 주입과 토큰·잔고 조회 단계를 확인하세요.',
    to: '/settings',
    linkLabel: '연결·설정',
  },
  {
    id: 'autopilot-shadow',
    category: 'autopilot',
    symptom: '자율 모의매매를 켰는데 실제 KIS 주문이 전송되지 않고 로그만 쌓임',
    field: 'autopilot.policy.executionMode === "shadow"',
    action: 'Shadow 검증을 마쳤다면 /paper 관제판 정책을 live_paper로 변경·저장(확인 체크)하세요.',
    to: '/paper',
    linkLabel: 'KIS 모의 매매',
  },
  {
    id: 'autopilot-disarmed',
    category: 'autopilot',
    symptom: '자율 모의매매가 대기(disarmed) 또는 강제 정지(halted) 상태임',
    field: 'autopilot.armed === false | autopilot.phase | autopilot.haltReason',
    action: 'haltReason 원인을 해소한 뒤 관제판에서 명시적으로 가동(Arm)을 클릭하세요.',
    to: '/paper',
    linkLabel: 'KIS 모의 매매',
  },
  {
    id: 'autopilot-defense',
    category: 'autopilot',
    symptom: '자율 모의매매가 실행 중인데 신규 매수가 0건이고 보호매도만 동작함',
    field: 'autopilot.wsMode === "defense_only_rest" | realtime.phase !== "ready"',
    action: 'WebSocket 연결·KIS_HTS_ID·REST 대조 상태를 점검하세요. 연결 복구 전 신규 매수는 차단됩니다.',
    to: '/paper',
    linkLabel: 'KIS 모의 매매',
  },
  {
    id: 'autopilot-mode-conflict',
    category: 'autopilot',
    symptom: '자율 가동·장전 승인·KIS 전략 시작 시 409 MODE_CONFLICT 발생',
    field: 'autopilot.session.socketOwner !== null | strategies[].active === true',
    action: '동시 실행 중인 수동 WS, KIS 전략, 장전 승인을 먼저 정지하세요.',
    to: '/portfolio?environment=kis-paper',
    linkLabel: '포트폴리오',
  },
  {
    id: 'autopilot-buy-blocked',
    category: 'autopilot',
    symptom: '자율 모의매매가 가동 중인데 특정 종목 또는 전체 신규 매수가 보류됨',
    field: 'autopilot.lossLatch.locked | signalBook.candidates[].vetoed | effectiveLimits.ledgerBuyAllowed',
    action: '손실 래치, baselineUnverified(개장 후 첫 가동), ETF 노출도 미확정 veto, 원장 950건 도달 여부를 관제판에서 확인하세요.',
    to: '/paper',
    linkLabel: 'KIS 모의 매매',
  },
  {
    id: 'clamped-limit',
    category: 'limits',
    symptom: '자율 정책은 100만원인데 더 낮은 금액(예: 20만원)에서 1회 주문 한도 초과',
    field: 'risk.maxOrder < autopilot.policy.maxOrderAmount (effectiveLimits.maxOrderAmount)',
    action: '공통 위험 한도와 자율 정책 중 더 작은 값이 적용됩니다. 공통 maxOrder를 조정하세요.',
    to: '/settings/trading/general',
    linkLabel: '매매 설정(일반)',
  },
  {
    id: 'manual-qty-limit',
    category: 'limits',
    symptom: 'KIS 수동 모의 주문 수량이 한도 초과로 거부됨',
    field: 'paperManualMaxQty',
    action: '매매 설정 일반 한도에서 KIS 수동 1회 최대 수량을 확인·조정하세요.',
    to: '/settings/trading/general',
    linkLabel: '매매 설정(일반)',
  },
  {
    id: 'strategy-contract-required',
    category: 'limits',
    symptom: 'KIS 모의 저장 전략 시작 시 "별도 전략 계약이 필요합니다" 차단',
    field: 'strategies[].environment === "kis-paper" (KIS_STRATEGY_CONTRACT_FILE 필요)',
    action: '매매 설정의 다음 전략 계약 3단계에서 전용 원장과 계약 파일을 고정해 기동하세요.',
    to: '/settings/trading/strategy/1',
    linkLabel: '매매 설정(전략 계약)',
  },
  {
    id: 'calendar-stale',
    category: 'limits',
    symptom: '"KRX 거래일 달력 만료" 또는 "특별 개장일 공지 확인 필요"로 주문 차단',
    field: 'autopilot.calendarFresh === false | autopilot.calendarWarning',
    action: '데이터 상태에서 달력 검증 범위(2026~2027)와 특수일 공지(KRX_EXCHANGE_NOTICE)를 확인하세요.',
    to: '/data',
    linkLabel: '데이터 상태',
  },
  {
    id: 'demo-pending',
    category: 'demo',
    symptom: 'DEMO 지정가 주문이 접수·미체결 상태로 계속 남아 있음',
    field: 'playing === false | orders[].status === "pending"',
    action: 'DEMO 주문·체결에서 다음 데모 봉 재생을 누르거나 전략 스튜디오에서 자동 재생을 켜세요.',
    to: '/orders?view=demo',
    linkLabel: '주문·체결(DEMO)',
  },
];

/** 16개 화면 지도 그룹 필터 목록. */
export const GUIDE_SCREEN_GROUPS: readonly GuideScreenGroup[] = [
  'all',
  '워크스페이스',
  '매매',
  '전략 연구',
  '운영',
  'KIS 연결',
  '프로젝트',
];

/** 전체 16개 실제 화면 지도 (`screens` 15개 + `/settings/trading`). */
export const GUIDE_SCREEN_CARDS: readonly GuideScreenCard[] = [
  {
    id: 'dashboard',
    title: '대시보드',
    path: '/dashboard',
    group: '워크스페이스',
    role: 'KIS 모의 기본 65:35 히어로와 중복 제거 오늘 할 일을 100% 읽기 전용으로 확인하는 관제 홈.',
    keyActions: 'KIS↔DEMO 읽기 전용 전환, 오늘 할 일 확인, 로컬 진단 백업',
    nextFlow: '미연결→/settings · 대조/복구→/paper · 위험→/risk',
  },
  {
    id: 'market',
    title: '시장 탐색',
    path: '/market',
    group: '워크스페이스',
    role: 'KRX 공개 마스터에서 국내 주식·ETF를 검색하고 현재 페이지 최대 8종목의 KIS REST 시세를 조회합니다.',
    keyActions: '종목/시장 필터, 마스터 갱신, 수동 시세 조회, 별표 관심 등록',
    nextFlow: '관심 등록→/watchlist · 상세→/trade · 주문→/paper',
  },
  {
    id: 'watchlist',
    title: '관심종목',
    path: '/watchlist',
    group: '워크스페이스',
    role: 'SQLite에 저장된 관심 종목 목록의 실제 KIS 시세를 이어서 관찰합니다.',
    keyActions: '관심 목록 검색·시세 갱신·관심 해제·종목 상세 확인',
    nextFlow: '선택 코드 유지 이동→/paper?code=… 또는 /trade?code=…',
  },
  {
    id: 'trade',
    title: '트레이딩',
    path: '/trade',
    group: '매매',
    role: 'KIS 실제 현재가·수정 일봉·10단계 호가·분봉을 조회하고 ?mode=demo에서 합성 연습 주문을 실행합니다.',
    keyActions: '종목 코드 조회(15초 갱신), KIS↔DEMO 탭 전환, DEMO 지정가/시장가 주문',
    nextFlow: '실제 모의 주문→/paper · DEMO 접수 관리→/orders?view=demo',
  },
  {
    id: 'orders',
    title: '주문·체결',
    path: '/orders',
    group: '매매',
    role: 'KIS 저장 원장(현재·지난 실행)과 DEMO 연습 주문을 2축으로 분리해 상태·감사 타임라인을 추적합니다.',
    keyActions: '환경/상태/출처 필터, KIS 단건 감사 타임라인, DEMO 정정·취소, CSV/JSON 내보내기',
    nextFlow: 'KIS 주문·대조·불명 복구→/paper',
  },
  {
    id: 'portfolio',
    title: '포트폴리오',
    path: '/portfolio',
    group: '매매',
    role: 'KIS 모의와 DEMO의 현금·보유·비중을 분리 확인하고 장전 보고서 생성·승인·장후 마감을 수행합니다.',
    keyActions: 'KIS 잔고 새로고침, 보유 필터/정렬, 장전 스캔·보고서 작성·당일 계획 승인',
    nextFlow: '장전 승인 후 실시간 감시(자율 운용과 배타) · 상세→/trade',
  },
  {
    id: 'strategies',
    title: '전략 스튜디오',
    path: '/strategies',
    group: '전략 연구',
    role: '격리 연구 DB(.local/research.sqlite) 7탭 자율 전략·가드레일 진화와 DEMO/KIS 운영 전략을 통합 관리합니다.',
    keyActions: '진화 랩, 게놈 빌더, U/H/E Ablation, WFO/CPCV 검증, Shadow Arena, 운영 전략',
    nextFlow: '승격 후보→/paper 자율 SignalBook · 개별 KIS 계약→/settings/trading',
  },
  {
    id: 'backtest',
    title: '백테스트',
    path: '/backtest',
    group: '전략 연구',
    role: 'KIS 저장 일봉(다음 봉 시가) 또는 DEMO 합성 봉으로 비용·낙폭을 입력 SHA256 해시와 함께 검증·재현합니다.',
    keyActions: '수집 ID·기간·규칙·비용 설정, 실험 저장, 고정 입력 재현 검증',
    nextFlow: '검증 초안 전달→/strategies',
  },
  {
    id: 'risk',
    title: '위험관리',
    path: '/risk',
    group: '운영',
    role: 'DEMO와 KIS 모의에 공통 적용되는 주문·포지션·손실 한도와 전역 긴급정지(Kill Switch)를 제어합니다.',
    keyActions: '공통 한도 저장, 긴급정지 켜기/해제, 환경별 사용량 및 차단 이벤트 점검',
    nextFlow: '불명 주문 존재 시 재개 불가→/paper에서 복구 후 복귀',
  },
  {
    id: 'journal',
    title: '매매일지',
    path: '/journal',
    group: '운영',
    role: '거래 판단 이유와 복기 메모를 로컬 SQLite에 기록하고 종목코드·본문으로 검색합니다.',
    keyActions: '종목·메모 저장(최대 2,000자), 키워드 검색',
    nextFlow: '자율 모의매매 장후 마감 시 자동 일지 연동',
  },
  {
    id: 'alerts',
    title: '알림·이벤트',
    path: '/alerts',
    group: '운영',
    role: '주문·차단·대조·연결·위험 이벤트를 최대 1,000건까지 중요도별로 확인하고 원인 화면으로 이동합니다.',
    keyActions: '중요도/환경 필터, 모두 읽음 처리, 요청 ID 대조 및 원인 화면 바로가기',
    nextFlow: '각 이벤트의 원인 화면(/orders·/paper·/risk·/settings·/strategies)',
  },
  {
    id: 'data',
    title: '데이터 상태',
    path: '/data',
    group: '운영',
    role: '공개 마스터, KIS 저장 일봉, 장후 동기화 이력과 실시간 수신 신선도·달력 품질을 점검합니다.',
    keyActions: '수집 기록 필터, 거래일 누락/품질 상세 펼침, 수동·장후 시세 동기화',
    nextFlow: '품질 검증 완료 일봉→/backtest · /strategies · /paper',
  },
  {
    id: 'settings',
    title: '연결·설정',
    path: '/settings',
    group: '운영',
    role: '서버 4키 주입 → KIS 모의 토큰 발급 → 전체 잔고 조회의 3단계 연결 상태를 진단·복구합니다.',
    keyActions: '서버 상태 새로고침, KIS 모의 잔고 조회, Infisical 설정 안내',
    nextFlow: '연결 완료 후→/settings/trading · /paper · /portfolio',
  },
  {
    id: 'trading-settings',
    title: '매매 설정',
    path: '/settings/trading',
    group: '운영',
    role: 'KIS 수동 수량·위험 한도와 1회 한정 실행(/once)·단일 전략 계약(/strategy) 전용 원장 고정을 관리합니다.',
    keyActions: '일반 한도 설정, 3단계 Pre-flight 계약 고정, 전용 기동 명령 복사',
    nextFlow: '전용 원장 기동 후→/paper · /strategies',
  },
  {
    id: 'paper',
    title: 'KIS 모의 매매',
    path: '/paper',
    group: 'KIS 연결',
    role: '상단 자율 모의매매 관제판(shadow/live_paper)과 하단 KIS 수동 주문·원장 대조·명시적 불명 복구를 수행합니다.',
    keyActions: '자율 정책 저장·Arm/Disarm, 수동 주문 확인 모달, 계좌 대조, 불명 복구, WS 제어',
    nextFlow: '체결/감사 상세→/orders · 위험 해제→/risk',
  },
  {
    id: 'design',
    title: '설계실',
    path: '/design',
    group: '프로젝트',
    role: '15개 화면의 목표 계약, 주문 안전 흐름, 공식 KIS 출처(S1~S10), 프로젝트 지도 초안을 탐색합니다.',
    keyActions: '설계 주제 탭 탐색, 화면별 계약 확인, GitHub 이슈 피드백',
    nextFlow: '각 화면 상세에서 실제 화면 열기',
  },
];

/** ISO 시각 문자열을 KST `YYYY-MM-DD HH:mm:ss KST`로 포맷한다(기기 시계 미사용). */
export function formatGuideKst(value: string | null | undefined, fallback = '미확인'): string {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallback;
  return `${KST_FORMATTER.format(new Date(parsed))} KST`;
}

/** 서버 기준 `serverNow`(epoch ms)를 KST 문자열로 포맷한다. */
export function formatGuideServerNowKst(serverNow: number, fallback = '미확인'): string {
  if (!Number.isFinite(serverNow)) return fallback;
  return `${KST_FORMATTER.format(new Date(serverNow))} KST`;
}

/** 현재 워크벤치 로컬 스냅샷이 최신·완전해 실시간 판정에 신뢰할 수 있는지 반환한다. */
export function isStateTrustworthy(available: boolean, status: DataStatus): boolean {
  return available && status.phase === 'ready' && status.complete;
}

function unverifiedBadgeText(status: DataStatus): string {
  if (status.phase === 'loading') return '연결 대기';
  if (status.phase === 'stale') return '오래됨 · 미확인';
  if (status.phase === 'error') return '오류 · 미확인';
  return '미확인';
}

function unverifiedTone(status: DataStatus): GuideTone {
  if (status.phase === 'error') return 'danger';
  if (status.phase === 'stale' || status.phase === 'partial') return 'warn';
  return 'neutral';
}

/**
 * `useWorkbench()` 상태를 바탕으로 `/guide` 페이지의 실시간 상태 보드,
 * Fail-Closed 8중 안전 게이트, 현재 차단 사유 자동 요약, 6단계별 실시간 배지를 계산한다.
 *
 * - 추가 네트워크 요청이나 기기 시계(`Date.now()`)를 사용하지 않는 순수 함수다.
 * - 로컬 상태가 미확인/오프라인/오래됨/오류일 때는 어떤 항목도 녹색(`ok`)으로 오표시하지 않는다.
 */
export function buildGuideLiveSummary(ctx: GuideLiveContext): GuideLiveSummary {
  const { state, status, connection, paperRisk, realtime, available, serverNow } = ctx;
  const trustworthy = isStateTrustworthy(available, status);
  const autopilot = trustworthy ? readAutopilotSnapshot(state) : undefined;
  const hasPaperRisk = paperRisk !== undefined;
  const unresolvedCount = paperRisk?.unresolvedCount ?? null;
  const manualMaxQty = state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY;
  const activeDemoStrategies = state.strategies.filter(
    (s) => (s.environment ?? 'demo') === 'demo' && s.active,
  ).length;
  const activeKisStrategies = state.strategies.filter(
    (s) => s.environment === 'kis-paper' && s.active,
  ).length;

  const localPhaseLabel = trustworthy ? '정상 연결' : phaseLabels[status.phase];
  const localPhaseTone: GuideTone = trustworthy
    ? 'ok'
    : status.phase === 'loading'
      ? 'info'
      : status.phase === 'error'
        ? 'danger'
        : 'warn';

  const observedAtLabel = formatGuideKst(status.observedAt, '관측 전');
  const serverNowLabel = trustworthy ? formatGuideServerNowKst(serverNow, observedAtLabel) : '미확인';

  // 1) 로컬 상태가 비신뢰(오프라인/로딩/오래됨/오류)일 때 정직한 Fail-Closed 폴백 생성
  if (!trustworthy) {
    const fallbackBadge = unverifiedBadgeText(status);
    const fallbackTone = unverifiedTone(status);
    const fallbackDetail =
      status.error ??
      (status.phase === 'loading'
        ? '로컬 서버(/api/state) 응답을 기다리고 있습니다.'
        : '로컬 상태를 확인하지 못해 실시간 판정을 보류합니다. 아래 정적 가이드는 정상 이용할 수 있습니다.');

    const summaryBadges: GuideLiveBadge[] = [
      {
        id: 'local',
        label: '로컬 서버 상태',
        value: localPhaseLabel,
        badgeText: fallbackBadge,
        detail: fallbackDetail,
        tone: localPhaseTone,
        to: '/settings',
        actionLabel: '연결 점검',
      },
      {
        id: 'halt',
        label: '전역 긴급정지',
        value: '상태 미확인',
        badgeText: fallbackBadge,
        detail: '로컬 상태 확인 전에는 모든 신규 작업이 차단됩니다.',
        tone: fallbackTone,
        to: '/risk',
        actionLabel: '위험관리',
      },
      {
        id: 'kis',
        label: 'KIS 모의 연결',
        value: '상태 미확인',
        badgeText: fallbackBadge,
        detail: '로컬 API 연결 후 키 주입·토큰·잔고 상태를 확인합니다.',
        tone: fallbackTone,
        to: '/settings',
        actionLabel: '연결·설정',
      },
      {
        id: 'unresolved',
        label: '미해결(불명) 주문',
        value: '미확인',
        badgeText: fallbackBadge,
        detail: '원장 대조 전 미확정 주문 건수를 확정할 수 없습니다.',
        tone: fallbackTone,
        to: '/paper',
        actionLabel: '모의 매매',
      },
      {
        id: 'autopilot',
        label: '자율 모의매매',
        value: '상태 미확인',
        badgeText: fallbackBadge,
        detail: '가동 여부·shadow/live_paper 모드·달력 신선도를 확인할 수 없습니다.',
        tone: fallbackTone,
        to: '/paper',
        actionLabel: '관제판 열기',
      },
      {
        id: 'limits',
        label: '유효 한도 · DEMO',
        value: '미확인',
        badgeText: fallbackBadge,
        detail: '유효 1회 주문 한도와 DEMO 재생 상태를 확인할 수 없습니다.',
        tone: fallbackTone,
        to: '/settings/trading/general',
        actionLabel: '한도 설정',
      },
    ];

    const gates: GuideGateItem[] = [
      {
        id: 'gate-local',
        order: 1,
        title: '로컬 상태 신선도 · 서버 인스턴스',
        stateField: 'status.phase · status.complete · revision',
        statusLabel: fallbackBadge,
        tone: localPhaseTone,
        summary: fallbackDetail,
        detail: '브라우저는 3초마다 GET /api/state를 Zod 검증하며, 재시작·리비전 역행·지연 시 모든 POST를 Fail-Closed 차단합니다.',
        to: '/settings',
        actionLabel: '연결·설정',
      },
      {
        id: 'gate-halt',
        order: 2,
        title: '전역 긴급정지 (Kill Switch)',
        stateField: 'risk.halted',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '로컬 상태 미확인으로 긴급정지 상태를 확정할 수 없습니다.',
        detail: '긴급정지가 켜지면 DEMO·KIS 수동/전략/자율 신규 주문이 전면 차단됩니다. 기접수 주문은 별도 취소가 필요합니다.',
        to: '/risk',
        actionLabel: '위험관리',
      },
      {
        id: 'gate-mode',
        order: 3,
        title: '실행 모드 격리 · 실전 원천 차단',
        stateField: 'autopilot.policy.executionMode · connection.mode',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '모의 전용(VTS) 불변식은 코드 수준으로 고정되며 현재 실행 모드는 미확인입니다.',
        detail: '실전 TR(TTTC*)은 원천 차단되고, shadow 모드에서는 실제 KIS 주문을 보내지 않습니다. 5대 실행 주체는 409로 상호 배타입니다.',
        to: '/paper',
        actionLabel: 'KIS 모의 매매',
      },
      {
        id: 'gate-ledger',
        order: 4,
        title: 'KIS 자격증명 · 미해결 주문 · 원장 용량',
        stateField: 'connection.configured · paperRisk.unresolvedCount · effectiveLimits.ledgerOrderCount',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '계좌 주입 여부와 미해결(unknown/sending) 주문 건수가 미확인입니다.',
        detail: 'unknown/sending 주문이 1건이라도 있으면 신규 주문·자율 가동·긴급정지 해제가 차단됩니다. 자율 원장은 950건부터 보호매도 전용입니다.',
        to: '/paper',
        actionLabel: '원장 대조',
      },
      {
        id: 'gate-realtime',
        order: 5,
        title: '실시간 WebSocket 신선도 · REST 대조',
        stateField: 'realtime.phase · realtime.ordersAllowed · autopilot.wsMode',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '실시간 수신과 REST 대조 상태를 확인할 수 없습니다.',
        detail: '실시간 세션 이탈·5초 초과 지연·대조 미완료 시 신규 주문을 막고, 자율 운용은 defense_only_rest로 강등해 보호매도만 수행합니다.',
        to: '/paper',
        actionLabel: '실시간 점검',
      },
      {
        id: 'gate-calendar',
        order: 6,
        title: 'KRX 거래일 달력 · 특수개장일 공지',
        stateField: 'autopilot.calendarFresh · autopilot.calendarWarning',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '당일 KRX 거래일 달력 신선도를 확인할 수 없습니다.',
        detail: '2026~2027 공식 스냅샷 기준으로 동작하며 2028년 이후 및 미공지 특수일(2027-01-04·2027-11-18)은 자동 차단됩니다.',
        to: '/data',
        actionLabel: '데이터 상태',
      },
      {
        id: 'gate-contract',
        order: 7,
        title: '전략 계약 · 1회 승인 · 장전 계획',
        stateField: 'strategies[].active · autopilot.phase',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '활성 전략 및 전용 계약 상태를 확인할 수 없습니다.',
        detail: 'KIS 개별 전략은 전용 전략 계약 파일(KIS_STRATEGY_CONTRACT_FILE)과 전용 원장이 필요하며, 1회 승인은 1회 집행 후 자동 정지됩니다.',
        to: '/settings/trading',
        actionLabel: '매매 설정',
      },
      {
        id: 'gate-limits',
        order: 8,
        title: '유효 한도 · 손실 래치 · 기준자산 · 호가',
        stateField: 'risk.maxOrder · autopilot.effectiveLimits · autopilot.lossLatch.locked',
        statusLabel: fallbackBadge,
        tone: fallbackTone,
        summary: '공통 한도·손실 래치·기준자산 검증 상태를 확인할 수 없습니다.',
        detail: 'min(공통 한도, 정책 한도) 클램핑, 당일 영속 손실 래치, 개장 기준자산 검증, 2초 호가창·스프레드·예비현금(15%+)을 검사합니다.',
        to: '/settings/trading/general',
        actionLabel: '한도 설정',
      },
    ];

    const blockers: GuideBlockerItem[] = [
      {
        id: 'blocker-offline',
        severity: status.phase === 'error' ? 'danger' : 'warn',
        title: `로컬 상태 ${fallbackBadge}`,
        reason: fallbackDetail,
        field: `status.phase=${status.phase}, complete=${String(status.complete)}`,
        to: '/settings',
        actionLabel: '연결·설정에서 확인',
      },
    ];

    const stepStatuses: GuideStepStatus[] = GUIDE_WORKFLOW_STEPS.map((step) => ({
      stepNumber: step.number,
      badgeLabel: fallbackBadge,
      tone: fallbackTone,
      liveNote: '로컬 상태 확인 후 실시간 배지가 갱신됩니다.',
    }));

    return {
      trustworthy: false,
      localPhaseLabel,
      localPhaseTone,
      observedAtLabel,
      serverNowLabel,
      summaryBadges,
      gates,
      blockers,
      stepStatuses,
    };
  }

  // 2) 신뢰할 수 있는 최신 GET /api/state 기준 실시간 계산
  const kisReady = connection.connected && connection.status.phase === 'ready' && connection.status.complete;
  const kisInjected = connection.configured && connection.injection.phase === 'present';
  const kisBadgeText = !kisInjected
    ? '키 미주입'
    : kisReady
      ? '잔고 확인 완료'
      : connection.status.phase === 'disconnected'
        ? '잔고 미조회'
        : phaseLabels[connection.status.phase];
  const kisTone: GuideTone = !kisInjected ? 'danger' : kisReady ? 'ok' : 'warn';

  const autopilotPhaseMeta = autopilot ? AUTOPILOT_PHASE_META[autopilot.phase] : null;
  const autopilotWsMeta = autopilot ? AUTOPILOT_WS_MODE_META[autopilot.wsMode] : null;
  const autopilotModeLabel = autopilot
    ? autopilot.policy.executionMode === 'live_paper'
      ? 'LIVE_PAPER'
      : 'SHADOW'
    : '미확인';
  const autopilotDanger = Boolean(
    autopilot &&
      (autopilot.phase === 'halted' ||
        !autopilot.calendarFresh ||
        autopilot.lossLatch.locked ||
        (state.risk.halted && autopilot.armed)),
  );
  const autopilotWarn = Boolean(
    autopilot &&
      !autopilotDanger &&
      (autopilot.phase === 'restricted_disabled' ||
        autopilot.phase === 'protective_only' ||
        autopilot.protectiveOnlyLatch ||
        autopilot.wsMode === 'defense_only_rest' ||
        !autopilot.effectiveLimits.ledgerBuyAllowed ||
        Boolean(autopilot.calendarWarning)),
  );
  const autopilotBadgeTone: GuideTone = !autopilot
    ? 'neutral'
    : autopilotDanger
      ? 'danger'
      : autopilotWarn
        ? 'warn'
        : autopilot.armed
          ? autopilot.policy.executionMode === 'live_paper'
            ? 'ok'
            : 'info'
          : 'neutral';
  const autopilotBadgeText = !autopilot
    ? '미확인'
    : autopilot.phase === 'halted'
      ? '강제 정지'
      : !autopilot.calendarFresh
        ? '달력 만료'
        : autopilot.lossLatch.locked
          ? '손실 래치 잠금'
          : state.risk.halted && autopilot.armed
            ? '긴급정지 차단'
            : autopilot.phase === 'restricted_disabled'
              ? '전용실행 비활성'
              : autopilot.phase === 'protective_only' || autopilot.protectiveOnlyLatch
                ? '보호 전용 재개'
                : autopilot.wsMode === 'defense_only_rest'
                ? '방어 전용 REST'
                : !autopilot.effectiveLimits.ledgerBuyAllowed
                  ? '신규 매수 보류'
                  : autopilot.calendarWarning
                    ? '달력 만료 임박'
                    : autopilot.armed
                      ? autopilotWsMeta!.label
                      : '비활성(Disarmed)';
  const step4BadgeLabel = !autopilot
    ? '미확인'
    : autopilot.phase === 'halted'
      ? '강제 정지'
      : !autopilot.calendarFresh
        ? '달력 만료'
        : autopilot.lossLatch.locked
          ? '손실 래치 잠금'
          : state.risk.halted && autopilot.armed
            ? '긴급정지 차단'
            : autopilot.phase === 'restricted_disabled'
              ? '전용실행 잠금'
              : autopilot.phase === 'protective_only' || autopilot.protectiveOnlyLatch
                ? '보호 전용 재개'
                : autopilot.wsMode === 'defense_only_rest'
                ? '방어 전용 REST'
                : !autopilot.effectiveLimits.ledgerBuyAllowed
                  ? '신규 매수 보류'
                  : autopilot.calendarWarning
                    ? '달력 주의'
                    : autopilot.armed
                      ? `${autopilotModeLabel} 가동`
                      : `${autopilotModeLabel} 대기`;

  const effectiveMaxOrder = autopilot ? autopilot.effectiveLimits.maxOrderAmount : state.risk.maxOrder;
  const isOrderLimitClamped = Boolean(autopilot && state.risk.maxOrder < autopilot.policy.maxOrderAmount);

  const summaryBadges: GuideLiveBadge[] = [
    {
      id: 'local',
      label: '로컬 서버 상태',
      value: `리비전 #${state.revision}`,
      badgeText: '정상',
      detail: `관측 ${observedAtLabel} · 추가 POST 0건`,
      tone: 'ok',
      to: '/settings',
      actionLabel: '연결 상세',
    },
    {
      id: 'halt',
      label: '전역 긴급정지',
      value: state.risk.halted ? '정지 켜짐' : '정지 꺼짐',
      badgeText: state.risk.halted ? '신규 주문 차단' : '허용',
      detail: state.risk.halted
        ? 'DEMO·KIS 신규 주문과 전략이 모두 차단되어 있습니다.'
        : '공통 긴급정지가 꺼져 있습니다(개별 게이트 별도 적용).',
      tone: state.risk.halted ? 'danger' : 'ok',
      to: '/risk',
      actionLabel: '위험관리',
    },
    {
      id: 'kis',
      label: 'KIS 모의 연결',
      value: kisInjected ? '모의(VTS) 주입' : '미주입',
      badgeText: kisBadgeText,
      detail: kisReady
        ? `잔고 최종 성공 ${formatGuideKst(connection.status.lastSuccessAt)}`
        : connection.message,
      tone: kisTone,
      to: '/settings',
      actionLabel: '연결·설정',
    },
    {
      id: 'unresolved',
      label: '미해결(불명) 주문',
      value: unresolvedCount === null ? '미확인' : `${unresolvedCount}건`,
      badgeText: unresolvedCount === null ? '미확인' : unresolvedCount > 0 ? '복구 필요' : '없음',
      detail:
        unresolvedCount === null
          ? '서버 응답에 paperRisk 스냅샷이 없어 미해결 주문 건수를 확정할 수 없습니다.'
          : unresolvedCount > 0
            ? 'unknown/sending 주문 복구 전까지 신규 KIS 주문과 긴급정지 해제가 차단됩니다.'
            : '응답 불명 또는 전송 중 주문이 없습니다.',
      tone: unresolvedCount === null ? 'neutral' : unresolvedCount > 0 ? 'danger' : 'ok',
      to: '/paper',
      actionLabel: '원장 대조',
    },
    {
      id: 'autopilot',
      label: '자율 모의매매',
      value: autopilot ? `${autopilotPhaseMeta!.label} · ${autopilotModeLabel}` : '미확인',
      badgeText: autopilotBadgeText,
      detail: autopilot
        ? `달력 ${autopilot.calendarFresh ? (autopilot.calendarWarning ? '만료 임박' : '정상') : '만료'} · 손실 래치 ${autopilot.lossLatch.locked ? '잠금' : '정상'} · 신규매수 ${autopilot.effectiveLimits.ledgerBuyAllowed ? '허용' : '보류'} · 원장 ${autopilot.effectiveLimits.ledgerOrderCount}/${AUTOPILOT_LEDGER_HARD_CAP}건`
        : '자율 모의매매 스냅샷이 응답에 포함되지 않아 상태를 확정할 수 없습니다.',
      tone: autopilotBadgeTone,
      to: '/paper',
      actionLabel: '관제판 열기',
    },
    {
      id: 'limits',
      label: '유효 1회 한도 · DEMO',
      value: `${won(effectiveMaxOrder)}원`,
      badgeText: state.playing ? 'DEMO 재생 중' : 'DEMO 정지',
      detail: `${isOrderLimitClamped ? `공통 한도(${won(state.risk.maxOrder)}원)로 클램핑됨` : `공통 한도 ${won(state.risk.maxOrder)}원`} · KIS 수동 최대 ${manualMaxQty}주`,
      tone: isOrderLimitClamped ? 'warn' : 'info',
      to: '/settings/trading/general',
      actionLabel: '한도 설정',
    },
  ];

  // 자동 차단 사유 수집
  const blockers: GuideBlockerItem[] = [];
  if (state.risk.halted) {
    blockers.push({
      id: 'risk-halted',
      severity: 'danger',
      title: '전역 긴급정지가 켜져 있습니다',
      reason: 'DEMO·KIS 수동·전략·자율 모의매매 신규 주문과 가동이 전면 차단됩니다.',
      field: 'risk.halted = true',
      to: '/risk',
      actionLabel: '위험관리에서 확인',
    });
  }
  if (unresolvedCount === null) {
    blockers.push({
      id: 'paper-risk-missing',
      severity: 'info',
      title: '미해결 주문 스냅샷(paperRisk) 미수신',
      reason: '서버 응답에 paperRisk가 없어 응답 불명·전송 중 주문 건수를 확정할 수 없습니다. 원장을 직접 확인하세요.',
      field: 'paperRisk = undefined',
      to: '/paper',
      actionLabel: '원장 확인',
    });
  } else if (unresolvedCount > 0) {
    blockers.push({
      id: 'unresolved-orders',
      severity: 'danger',
      title: `미해결(불명·전송 중) KIS 주문 ${unresolvedCount}건`,
      reason: '계좌 대조 및 명시적 불명 복구를 마치기 전까지 신규 KIS 주문과 긴급정지 해제가 차단됩니다.',
      field: `paperRisk.unresolvedCount = ${unresolvedCount}`,
      to: '/paper',
      actionLabel: '모의 매매에서 복구',
    });
  }
  if (!kisInjected) {
    blockers.push({
      id: 'kis-unconfigured',
      severity: 'danger',
      title: 'KIS 모의 계좌 4종 키가 주입되지 않았습니다',
      reason:
        connection.injection.missing.length > 0
          ? `누락 키: ${connection.injection.missing.join(', ')}`
          : 'Infisical dev /kis 설정을 확인한 뒤 서버를 재시작해야 합니다.',
      field: `connection.configured = ${String(connection.configured)}, injection.phase = "${connection.injection.phase}"`,
      to: '/settings',
      actionLabel: '연결·설정 점검',
    });
  } else if (!kisReady) {
    blockers.push({
      id: 'kis-balance-unverified',
      severity: 'warn',
      title: `KIS 모의 잔고가 아직 최신 확인 전입니다 (${kisBadgeText})`,
      reason: connection.message,
      field: `connection.connected = false, connection.status.phase = "${connection.status.phase}"`,
      to: '/settings',
      actionLabel: '모의 잔고 조회',
    });
  }

  if (realtime?.required && (!realtime.ordersAllowed || realtime.phase !== 'ready')) {
    blockers.push({
      id: 'realtime-blocked',
      severity: 'warn',
      title: `실시간 대조 미완료로 신규 주문이 차단되어 있습니다 (${REALTIME_PHASE_LABELS[realtime.phase]})`,
      reason: realtime.message || '실시간 WebSocket 수신 및 REST 대조가 완료되기 전까지 신규 주문이 차단됩니다.',
      field: `realtime.required = true, phase = "${realtime.phase}", ordersAllowed = ${String(realtime.ordersAllowed)}`,
      to: '/paper',
      actionLabel: '실시간 대조 확인',
    });
  }

  if (!autopilot) {
    blockers.push({
      id: 'autopilot-missing',
      severity: 'info',
      title: '자율 모의매매 스냅샷 미수신',
      reason: '서버 응답에 autopilot 필드가 없어 자율 운용 모드·매수 허용 여부·KRX 달력 신선도를 확인할 수 없습니다.',
      field: 'autopilot = undefined',
      to: '/paper',
      actionLabel: '관제판 확인',
    });
  }

  if (autopilot) {
    if (!autopilot.calendarFresh) {
      blockers.push({
        id: 'calendar-stale',
        severity: 'danger',
        title: 'KRX 거래일 달력 스냅샷이 만료되었습니다',
        reason: autopilot.calendarWarning ?? '달력 갱신 전까지 자율 모의매매와 수동 주문이 Fail-Closed 차단됩니다.',
        field: 'autopilot.calendarFresh = false',
        to: '/data',
        actionLabel: '데이터 상태 확인',
      });
    } else if (autopilot.calendarWarning) {
      blockers.push({
        id: 'calendar-warning',
        severity: 'warn',
        title: 'KRX 거래일 달력 스냅샷 만료가 임박했습니다',
        reason: autopilot.calendarWarning,
        field: 'autopilot.calendarWarning',
        to: '/data',
        actionLabel: '달력 상태 확인',
      });
    }
    if (autopilot.phase === 'restricted_disabled') {
      blockers.push({
        id: 'restricted-mode',
        severity: 'warn',
        title: '전용 실행 모드(1회 승인 또는 전략 계약) 활성 중',
        reason: '전용 실행 중에는 자율 모의매매 정책 변경·가동과 일반 시세 동기화가 차단됩니다.',
        field: 'autopilot.phase = "restricted_disabled"',
        to: '/settings/trading',
        actionLabel: '매매 설정 확인',
      });
    }
    if (autopilot.phase === 'halted') {
      blockers.push({
        id: 'autopilot-halted',
        severity: 'danger',
        title: `자율 모의매매 강제 정지 (${autopilot.haltReason ?? '사유 확인 필요'})`,
        reason: autopilot.message,
        field: `autopilot.phase = "halted", haltReason = ${JSON.stringify(autopilot.haltReason)}`,
        to: '/paper',
        actionLabel: '관제판에서 원인 확인',
      });
    }
    if (autopilot.lossLatch.locked) {
      blockers.push({
        id: 'loss-latch',
        severity: 'danger',
        title: '자율 모의매매 일일 손실 래치가 잠겼습니다',
        reason: `당일 손실 한도(${won(autopilot.lossLatch.dailyLossLimit)}원) 도달로 신규 매수가 영구 차단되었습니다(보호매도만 허용).`,
        field: 'autopilot.lossLatch.locked = true',
        to: '/paper',
        actionLabel: '관제판 확인',
      });
    }
    if (autopilot.policy.executionMode === 'shadow') {
      blockers.push({
        id: 'shadow-mode',
        severity: 'info',
        title: '자율 모의매매가 Shadow(가상 신호 기록) 모드입니다',
        reason: '실제 KIS 모의 주문을 전송하지 않고 신호·감사 이벤트만 기록합니다.',
        field: 'autopilot.policy.executionMode = "shadow"',
        to: '/paper',
        actionLabel: '모드 전환 확인',
      });
    }
    if (!autopilot.armed && autopilot.phase !== 'halted' && autopilot.phase !== 'restricted_disabled') {
      blockers.push({
        id: 'autopilot-disarmed',
        severity: 'info',
        title: '자율 모의매매가 비활성(Disarmed) 대기 상태입니다',
        reason: '명시적 가동(Arm) 전에는 자율 주문을 전송하지 않습니다.',
        field: `autopilot.armed = false, phase = "${autopilot.phase}"`,
        to: '/paper',
        actionLabel: '관제판에서 가동',
      });
    }
    if (autopilot.wsMode === 'defense_only_rest') {
      blockers.push({
        id: 'defense-only-rest',
        severity: 'warn',
        title: '자율 모의매매가 방어 전용 REST 모드로 강등되었습니다',
        reason: '실시간 WebSocket 이탈 또는 대조 미완료로 신규 매수가 0건 차단되고 보유 보호매도 감시만 유지됩니다.',
        field: 'autopilot.wsMode = "defense_only_rest"',
        to: '/paper',
        actionLabel: '실시간 상태 확인',
      });
    }
    if (autopilot.effectiveLimits.ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP) {
      blockers.push({
        id: 'ledger-cap',
        severity: 'warn',
        title: `KIS 주문 원장 용량 보호 작동 (${autopilot.effectiveLimits.ledgerOrderCount}/${AUTOPILOT_LEDGER_HARD_CAP}건)`,
        reason: '950건 이상에서는 보호매도 전용 예비 슬롯만 허용되며 신규 매수가 차단됩니다.',
        field: `autopilot.effectiveLimits.ledgerOrderCount = ${autopilot.effectiveLimits.ledgerOrderCount}`,
        to: '/orders',
        actionLabel: '주문·체결 확인',
      });
    }
    if (
      autopilot.armed &&
      autopilot.policy.executionMode === 'live_paper' &&
      !autopilot.effectiveLimits.ledgerBuyAllowed &&
      !state.risk.halted &&
      !autopilot.lossLatch.locked
    ) {
      blockers.push({
        id: 'buy-blocked',
        severity: 'warn',
        title: '자율 모의매매 신규 매수가 보류되어 있습니다 (보호매도 전용)',
        reason: `서버 매수 허용 판정(ledgerBuyAllowed=false)으로 신규 진입이 차단되었습니다. 안내: ${autopilot.message}`,
        field: 'autopilot.effectiveLimits.ledgerBuyAllowed = false',
        to: '/paper',
        actionLabel: '관제판에서 확인',
      });
    }
    if (isOrderLimitClamped) {
      blockers.push({
        id: 'clamped-max-order',
        severity: 'warn',
        title: `공통 1회 주문 한도(${won(state.risk.maxOrder)}원)가 자율 정책(${won(autopilot.policy.maxOrderAmount)}원)보다 낮습니다`,
        reason: `실제 적용되는 유효 1회 주문 한도는 두 값 중 작은 ${won(effectiveMaxOrder)}원입니다.`,
        field: `risk.maxOrder = ${state.risk.maxOrder} < autopilot.policy.maxOrderAmount = ${autopilot.policy.maxOrderAmount}`,
        to: '/settings/trading/general',
        actionLabel: '공통 한도 조정',
      });
    }
    const vetoedCount = autopilot.signalBook?.candidates.filter((c) => c.vetoed).length ?? 0;
    const totalCandidates = autopilot.signalBook?.candidates.length ?? 0;
    if (totalCandidates > 0 && vetoedCount > 0) {
      blockers.push({
        id: 'signalbook-veto',
        severity: 'info',
        title: `당일 SignalBook 후보 ${totalCandidates}종목 중 ${vetoedCount}종목이 안전 규칙으로 보류(veto)됨`,
        reason: 'ETF 기초 노출도 미확정, 업종 한도, 거래 조건 미충족 등으로 신규 진입이 제외된 종목이 있습니다.',
        field: `autopilot.signalBook.candidates (vetoed ${vetoedCount}/${totalCandidates})`,
        to: '/paper',
        actionLabel: '후보 사유 보기',
      });
    }
  }

  // Fail-Closed 8중 안전 게이트 실시간 평가
  const realtimePhase = realtime?.phase ?? 'stopped';
  const realtimeBlocked = Boolean(realtime?.required && (!realtime.ordersAllowed || realtime.phase !== 'ready'));
  const realtimeTone: GuideTone =
    autopilot?.wsMode === 'defense_only_rest'
      ? 'warn'
      : realtimePhase === 'error' || realtimePhase === 'disconnected'
        ? 'danger'
        : realtimeBlocked
          ? 'warn'
          : realtimePhase === 'ready' && realtime?.fresh
            ? 'ok'
            : realtimePhase === 'reconciling' || realtimePhase === 'connecting'
              ? 'warn'
              : 'neutral';

  const socketOwnerLabel = autopilot?.session.socketOwner
    ? AUTOPILOT_SOCKET_OWNER_LABELS[autopilot.session.socketOwner]
    : '점유 없음';

  const gateLedgerStatusLabel = !kisInjected
    ? '키 미주입'
    : !hasPaperRisk
      ? '원장 미확인'
      : (unresolvedCount ?? 0) > 0
        ? `불명 ${unresolvedCount}건 차단`
        : !autopilot
          ? '원장 용량 미확인'
          : autopilot.effectiveLimits.ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP
            ? '950건 보호매도 전용'
            : !autopilot.effectiveLimits.ledgerBuyAllowed
              ? '신규 매수 보류'
              : '통과';

  const gateLedgerTone: GuideTone = !kisInjected || (unresolvedCount ?? 0) > 0
    ? 'danger'
    : !hasPaperRisk || !autopilot
      ? 'neutral'
      : autopilot.effectiveLimits.ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP ||
          !autopilot.effectiveLimits.ledgerBuyAllowed
        ? 'warn'
        : 'ok';

  const gates: GuideGateItem[] = [
    {
      id: 'gate-local',
      order: 1,
      title: '로컬 상태 신선도 · 서버 인스턴스',
      stateField: 'status.phase · status.complete · revision · instanceId',
      statusLabel: '통과 (정상)',
      tone: 'ok',
      summary: `리비전 #${state.revision} · 관측 ${observedAtLabel}`,
      detail: '3초 폴링 응답을 Zod로 검증하며 서버 재시작·리비전 역행·10초 초과 지연 시 모든 POST를 즉시 차단합니다.',
      to: '/settings',
      actionLabel: '연결·설정',
    },
    {
      id: 'gate-halt',
      order: 2,
      title: '전역 긴급정지 (Kill Switch)',
      stateField: 'risk.halted',
      statusLabel: state.risk.halted ? '차단 중 (ON)' : '해제됨 (OFF)',
      tone: state.risk.halted ? 'danger' : 'ok',
      summary: state.risk.halted
        ? '모든 신규 주문·전략·자율 가동이 정지되어 있습니다.'
        : '전역 긴급정지가 꺼져 있습니다. 전송 직전(beforeDispatch)에도 재검사합니다.',
      detail: '해제 시 paperRisk.unresolvedCount가 0건이어야 서버가 허용하며, 이미 접수된 주문은 자동 취소되지 않습니다.',
      to: '/risk',
      actionLabel: '위험관리',
    },
    {
      id: 'gate-mode',
      order: 3,
      title: '실행 모드 격리 · 실전 원천 차단',
      stateField: 'connection.mode · autopilot.policy.executionMode · session.socketOwner',
      statusLabel: !autopilot
        ? '미확인'
        : autopilot.phase === 'restricted_disabled'
          ? '전용 실행 잠금'
          : autopilot.policy.executionMode === 'live_paper'
            ? 'VTS · LIVE_PAPER'
            : 'VTS · SHADOW',
      tone: !autopilot
        ? 'neutral'
        : autopilot.phase === 'restricted_disabled'
          ? 'warn'
          : autopilot.policy.executionMode === 'live_paper'
            ? 'ok'
            : 'info',
      summary: autopilot
        ? `모의 전용(mode=${connection.mode}) · 소켓 점유: ${socketOwnerLabel}`
        : `모의 전용(mode=${connection.mode}) · 자율 모의매매 스냅샷 미수신`,
      detail: '실전 도메인·TR(TTTC*)·실전 WS는 코드에서 원천 차단됩니다. 자율/장전/전략계약/1회승인/수동WS는 409로 상호 배타입니다.',
      to: '/paper',
      actionLabel: 'KIS 모의 매매',
    },
    {
      id: 'gate-ledger',
      order: 4,
      title: 'KIS 자격증명 · 미해결 주문 · 원장 용량',
      stateField: 'connection.configured · paperRisk.unresolvedCount · effectiveLimits.ledgerBuyAllowed',
      statusLabel: gateLedgerStatusLabel,
      tone: gateLedgerTone,
      summary: `키 주입 ${kisInjected ? '완료' : '필요'} · 미해결 ${unresolvedCount === null ? '미확인' : `${unresolvedCount}건`} · 원장 ${autopilot ? `${autopilot.effectiveLimits.ledgerOrderCount}/${AUTOPILOT_LEDGER_HARD_CAP}건 (매수 ${autopilot.effectiveLimits.ledgerBuyAllowed ? '허용' : '보류'})` : '미확인'}`,
      detail: 'unknown/sending 주문이 있으면 추가 주문을 막고, 자율 원장 950건 도달·기준자산 미검증·손실래치 등에서는 신규 매수를 보류합니다.',
      to: '/paper',
      actionLabel: '원장 대조',
    },
    {
      id: 'gate-realtime',
      order: 5,
      title: '실시간 WebSocket 신선도 · REST 대조',
      stateField: 'realtime.phase · realtime.ordersAllowed · realtime.fresh · autopilot.wsMode',
      statusLabel:
        autopilot?.wsMode === 'defense_only_rest'
          ? '방어 전용 REST'
          : realtimeBlocked
            ? `${REALTIME_PHASE_LABELS[realtimePhase]} · 차단`
            : `${REALTIME_PHASE_LABELS[realtimePhase]}${realtime?.ordersAllowed ? ' · 허용' : ''}`,
      tone: realtimeTone,
      summary: realtime?.message ?? '실시간 미연결 · 자동 시작 없음',
      detail: '실시간 시작 후 연결 끊김·5초 초과 지연·REST 대조 미완료 시 신규 주문을 차단하고 자율 운용은 보호매도만 유지합니다.',
      to: '/paper',
      actionLabel: '실시간 점검',
    },
    {
      id: 'gate-calendar',
      order: 6,
      title: 'KRX 거래일 달력 · 특수개장일 공지',
      stateField: 'autopilot.calendarFresh · autopilot.calendarWarning · KRX_OPERATIONAL_YEARS',
      statusLabel: !autopilot ? '미확인' : autopilot.calendarFresh ? (autopilot.calendarWarning ? '달력 만료 임박' : '달력 정상 (2026~2027)') : '달력 만료 차단',
      tone: !autopilot ? 'neutral' : autopilot.calendarFresh ? (autopilot.calendarWarning ? 'warn' : 'ok') : 'danger',
      summary: !autopilot
        ? '자율 모의매매 스냅샷 미수신으로 당일 KRX 달력 신선도를 확인할 수 없습니다.'
        : autopilot.calendarWarning ?? '2026~2027 공식 KRX 달력 유효 (2028년 이후 자동 Fail-Closed).',
      detail: '정규장(09:00~15:30 KST) 외 시간 및 공지 미주입 특수개장일(2027-01-04·2027-11-18)은 주문을 자동 차단합니다.',
      to: '/data',
      actionLabel: '데이터 상태',
    },
    {
      id: 'gate-contract',
      order: 7,
      title: '전략 계약 · 1회 승인 · 장전 계획',
      stateField: 'strategies[].active · autopilot.phase · KIS_STRATEGY_CONTRACT_FILE',
      statusLabel:
        activeKisStrategies > 0
          ? `KIS 전략 ${activeKisStrategies}개 활성`
          : activeDemoStrategies > 0
            ? `DEMO 전략 ${activeDemoStrategies}개 활성`
            : '개별 전략 대기',
      tone: activeKisStrategies > 0 ? 'info' : 'neutral',
      summary: `저장 전략 ${state.strategies.length}개 (KIS 활성 ${activeKisStrategies} · DEMO 활성 ${activeDemoStrategies})`,
      detail: 'KIS 개별 전략은 전용 원장·계약 파일이 필요하며, 1회 한정 승인은 1회 소비 직후 자동으로 긴급정지를 켭니다.',
      to: '/settings/trading',
      actionLabel: '매매 설정',
    },
    {
      id: 'gate-limits',
      order: 8,
      title: '유효 한도 · 손실 래치 · 기준자산 · 호가',
      stateField: 'risk.maxOrder · autopilot.effectiveLimits · autopilot.lossLatch.locked',
      statusLabel: autopilot?.lossLatch.locked
        ? '손실 래치 잠금'
        : isOrderLimitClamped
          ? `클램핑 (${won(effectiveMaxOrder)}원)`
          : `${won(effectiveMaxOrder)}원 한도`,
      tone: autopilot?.lossLatch.locked ? 'danger' : isOrderLimitClamped ? 'warn' : 'ok',
      summary: `유효 1회 ${won(effectiveMaxOrder)}원 · 종목 최대 ${won(autopilot ? autopilot.effectiveLimits.maxPositionAmount : state.risk.maxPosition)}원 · 일일 손실 ${won(autopilot ? autopilot.effectiveLimits.dailyLossLimit : state.risk.dailyLoss)}원`,
      detail: '전송 직전 2초 이내 실시간 호가·스프레드·슬리피지·최소 예비현금(15%+)·개장 기준자산 검증을 모두 통과해야 주문됩니다.',
      to: '/settings/trading/general',
      actionLabel: '한도 설정',
    },
  ];

  // 6단계 실전 흐름별 실시간 상태 배지
  const stepStatuses: GuideStepStatus[] = [
    {
      stepNumber: 1,
      badgeLabel: state.risk.halted ? '긴급정지 ON' : kisReady ? '연결·한도 정상' : kisInjected ? '잔고 미조회' : '키 미주입',
      tone: state.risk.halted || !kisInjected ? 'danger' : kisReady ? 'ok' : 'warn',
      liveNote: `키 주입 ${kisInjected ? '완료' : '필요'} · 잔고 ${kisBadgeText} · 긴급정지 ${state.risk.halted ? '켜짐' : '꺼짐'}`,
    },
    {
      stepNumber: 2,
      badgeLabel: !autopilot
        ? `관심 ${state.watchlist.length} · 달력 미확인`
        : !autopilot.calendarFresh
          ? '달력 만료'
          : autopilot.calendarWarning
            ? '달력 만료 임박'
            : `관심 ${state.watchlist.length}종목`,
      tone: !autopilot ? 'neutral' : !autopilot.calendarFresh ? 'danger' : autopilot.calendarWarning ? 'warn' : 'ok',
      liveNote: `관심종목 ${state.watchlist.length}개 · KRX 달력 ${autopilot ? (autopilot.calendarFresh ? (autopilot.calendarWarning ? '만료 임박' : '유효(2026~2027)') : '만료') : '미확인'}`,
    },
    {
      stepNumber: 3,
      badgeLabel: `저장 전략 ${state.strategies.length}개`,
      tone: 'info',
      liveNote: `저장 전략 ${state.strategies.length}개 · 스튜디오 반영 후보 ${autopilot?.signalBook?.studioCandidatesUsed ?? 0}건`,
    },
    {
      stepNumber: 4,
      badgeLabel: step4BadgeLabel,
      tone: autopilotBadgeTone,
      liveNote: autopilot
        ? `자율 단계: ${autopilotPhaseMeta!.label} · 실행 모드: ${autopilotModeLabel} · 매수: ${autopilot.effectiveLimits.ledgerBuyAllowed ? '허용' : '보류'} · WS: ${autopilotWsMeta!.label}`
        : '자율 모의매매 스냅샷 미수신',
    },
    {
      stepNumber: 5,
      badgeLabel: unresolvedCount === null
        ? '원장 미확인'
        : unresolvedCount > 0
          ? `불명 ${unresolvedCount}건`
          : realtimeBlocked
            ? '실시간 대조 필요'
            : `미읽음 알림 ${state.events.filter((e) => !e.read).length}건`,
      tone: unresolvedCount === null
        ? 'neutral'
        : unresolvedCount > 0
          ? 'danger'
          : realtimeBlocked
            ? 'warn'
            : 'ok',
      liveNote: `미해결 KIS 주문 ${unresolvedCount === null ? '미확인' : `${unresolvedCount}건`} · 실시간 ${REALTIME_PHASE_LABELS[realtimePhase]}`,
    },
    {
      stepNumber: 6,
      badgeLabel: autopilot?.dailyClose ? '당일 마감 완료' : `일지 ${state.journal.length}건`,
      tone: autopilot?.dailyClose ? 'ok' : 'neutral',
      liveNote: autopilot?.dailyClose
        ? `당일 장후 마감 완료 (${autopilot.dailyClose.completeness === 'complete' ? '완전' : '부분'})`
        : `매매일지 ${state.journal.length}건 보관 · 장후 동기화는 15:40 KST 이후 허용`,
    },
  ];

  return {
    trustworthy: true,
    localPhaseLabel,
    localPhaseTone,
    observedAtLabel,
    serverNowLabel,
    summaryBadges,
    gates,
    blockers,
    stepStatuses,
  };
}

/** 트러블슈팅 점검표 카테고리 + 텍스트 검색 순수 필터. */
export function filterTroubleshootRows(
  rows: readonly GuideTroubleshootRow[],
  category: GuideTroubleshootCategory,
  query: string,
): GuideTroubleshootRow[] {
  const normalized = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (category !== 'all' && row.category !== category) return false;
    if (!normalized) return true;
    const haystack = `${row.symptom} ${row.field} ${row.action} ${row.linkLabel}`.toLowerCase();
    return haystack.includes(normalized);
  });
}

/** 16개 화면 지도 그룹 + 텍스트 검색 순수 필터. */
export function filterScreenCards(
  cards: readonly GuideScreenCard[],
  group: GuideScreenGroup,
  query: string,
): GuideScreenCard[] {
  const normalized = query.trim().toLowerCase();
  return cards.filter((card) => {
    if (group !== 'all' && card.group !== group) return false;
    if (!normalized) return true;
    const haystack = `${card.title} ${card.path} ${card.group} ${card.role} ${card.keyActions} ${card.nextFlow}`.toLowerCase();
    return haystack.includes(normalized);
  });
}
