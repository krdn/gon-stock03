import { calcDemoFee } from '../../shared/contracts.ts';
import {
  equity,
  won,
  type ConnectionState,
  type DataStatus,
  type Event,
  type Instrument,
  type PaperRiskSnapshot,
  type State,
} from '../../shared/model.ts';
import {
  reportApprovalBlocked,
  type MorningApprovalState,
  type MorningCloseWarning,
  type MorningReport,
} from '../../shared/morning.ts';
import { portfolioValue, resolveKisCashBreakdown } from '../../shared/portfolio.ts';
import type { RealtimeStatus } from '../../shared/realtime.ts';
import { BALANCE_STALE_MS } from '../../shared/status.ts';
import { REALTIME_PHASE_LABELS } from '../lib/realtime-phase-labels.ts';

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

/** DEMO 지정가 예상 수수료(0.015% 올림) 계산 — `shared/contracts.ts` 단일 구현 재수출. */
export { calcDemoFee };

/** 자산 배분 세그먼트 색상 팔레트. */
export const DASH_ALLOC_COLORS = ['#2f62ad', '#3e8476', '#b6802e', '#765aa6', '#b23b44', '#397b91'] as const;

/** 실시간 WebSocket 단계 한국어 라벨 (공용 SSOT 재노출). */
export { REALTIME_PHASE_LABELS };

/** 데이터 조회 단계 한국어 라벨. */
export const DATA_PHASE_LABELS: Record<DataStatus['phase'], string> = {
  disconnected: '미연결',
  loading: '로딩',
  ready: '정상',
  stale: '오래됨',
  partial: '부분실패',
  error: '오류',
};

/**
 * `useWorkbench().serverNow`에서 유효한 양수 유한 epoch ms만 추출한다.
 * 기기 시계 폴백 없이 무효값·음수·NaN·Infinity 및 4자리 KST 연도 상한 초과값을 차단한다.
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

/** 밀리초 경과 시간을 한국어 시·분·초로 포맷한다. 음수·비유한·null은 `'신선도 미확인'` 반환. */
export function formatDurationKorean(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '신선도 미확인';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days}일 ${hours}시간` : `${days}일`;
  if (hours > 0) return minutes > 0 ? `${hours}시간 ${minutes}분` : `${hours}시간`;
  if (minutes > 0) return seconds > 0 ? `${minutes}분 ${seconds}초` : `${minutes}분`;
  return `${seconds}초`;
}

/** 금액을 원 단위 문자열로 포맷한다(`null`/비유한은 `'평가 불가'`). */
export function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '평가 불가';
  return `${won(value)}원`;
}

/** 부호 있는 손익 금액을 `-0원` 없이 포맷한다. */
export function formatSignedWon(value: number | null | undefined): { text: string; tone: '' | 'up' | 'down' } {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { text: '평가 불가', tone: '' };
  }
  const rounded = Math.round(value);
  if (rounded > 0) return { text: `+${won(rounded)}원`, tone: 'up' };
  if (rounded < 0) return { text: `${won(rounded)}원`, tone: 'down' };
  return { text: '0원', tone: '' };
}

/** 백분율 수익률을 `-0.00%` 없이 포맷한다. */
export function formatSignedPct(
  value: number | null | undefined,
  fallback = '계산 불가',
): { text: string; tone: '' | 'up' | 'down' } {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { text: fallback, tone: '' };
  }
  const normalized = Math.abs(value) < 0.005 ? 0 : value;
  if (normalized > 0) return { text: `+${normalized.toFixed(2)}%`, tone: 'up' };
  if (normalized < 0) return { text: `${normalized.toFixed(2)}%`, tone: 'down' };
  return { text: '0.00%', tone: '' };
}

/** 비중(%) 포맷 (`null`/비유한 시 `'산출 불가'`). */
export function formatWeight(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '산출 불가';
  return `${value.toFixed(1)}%`;
}

/** 중복 압축된 중요 알림 항목. */
export interface DedupedImportantAlert {
  key: string;
  event: Event;
  count: number;
  levelLabel: '오류' | '경고';
  envLabel: 'KIS 모의' | '공통 위험' | 'DEMO';
  targetPath: string;
}

/** 이벤트의 원인 화면 이동 경로를 계산한다. */
export function resolveEventTargetPath(event: Pick<Event, 'environment' | 'target'>): string {
  if (event.target === 'strategies') {
    return `/strategies?environment=${event.environment === 'kis-paper' ? 'kis-paper' : 'demo'}`;
  }
  return event.target ? `/${event.target}` : '/alerts';
}

/**
 * `level !== 'info'`인 중요 알림을 `(level, environment, target, title)` 기준으로 압축하고
 * 최신 1건과 반복 건수(`count`)를 보존한다. `error` 우선 + 최신 시각순으로 정렬한다.
 */
export function dedupeImportantAlerts(events: readonly Event[]): DedupedImportantAlert[] {
  interface Bucket {
    key: string;
    event: Event;
    count: number;
    latestMs: number | null;
    firstIndex: number;
  }

  const map = new Map<string, Bucket>();
  let seen = 0;

  for (const event of events) {
    if (event.level === 'info') continue;
    const envKey = event.environment ?? 'demo';
    const targetKey = event.target ?? '';
    const key = `${event.level}\0${envKey}\0${targetKey}\0${event.title}`;
    const eventMs = parseIsoMs(event.time);
    const existing = map.get(key);

    if (!existing) {
      map.set(key, {
        key,
        event,
        count: 1,
        latestMs: eventMs,
        firstIndex: seen++,
      });
    } else {
      existing.count += 1;
      const shouldReplace = (
        eventMs !== null
        && (existing.latestMs === null || eventMs > existing.latestMs)
      );
      if (shouldReplace) {
        existing.event = event;
        existing.latestMs = eventMs;
      }
    }
  }

  const buckets = [...map.values()];
  buckets.sort((a, b) => {
    const levelDiff = (a.event.level === 'error' ? 0 : 1) - (b.event.level === 'error' ? 0 : 1);
    if (levelDiff !== 0) return levelDiff;
    if (a.latestMs !== null && b.latestMs !== null && a.latestMs !== b.latestMs) {
      return b.latestMs - a.latestMs;
    }
    if (a.latestMs === null && b.latestMs !== null) return 1;
    if (a.latestMs !== null && b.latestMs === null) return -1;
    return a.firstIndex - b.firstIndex;
  });

  return buckets.map(bucket => ({
    key: bucket.key,
    event: bucket.event,
    count: bucket.count,
    levelLabel: bucket.event.level === 'error' ? '오류' : '경고',
    envLabel: bucket.event.environment === 'kis-paper'
      ? 'KIS 모의'
      : bucket.event.environment === 'shared'
        ? '공통 위험'
        : 'DEMO',
    targetPath: resolveEventTargetPath(bucket.event),
  }));
}

/** 실시간 WebSocket 게이트 판정 결과(`RealtimeStatus.tsx`와 동일한 `serverNow` 기준). */
export interface RealtimeGateSummary {
  ready: boolean;
  fresh: boolean;
  quoteAgeMs: number | null;
  quoteSeconds: number;
  clockMissing: boolean;
  phaseLabel: string;
}

/** `serverNow` 단조 시계를 사용해 KIS 실시간 입력 신선도와 주문 허용 여부를 판정한다. */
export function evaluateRealtimeGate(
  available: boolean,
  realtime: RealtimeStatus | undefined,
  validServerNow: number | null,
): RealtimeGateSummary {
  const quoteSeconds = realtime?.quoteSeconds ?? 5;
  const lastQuoteMs = parseIsoMs(realtime?.lastQuoteAt);
  const quoteAgeMs = validServerNow !== null && lastQuoteMs !== null ? validServerNow - lastQuoteMs : null;
  const fresh = Boolean(
    available
    && validServerNow !== null
    && realtime
    && realtime.fresh
    && quoteAgeMs !== null
    && quoteAgeMs >= 0
    && quoteAgeMs <= quoteSeconds * 1000,
  );
  const ready = Boolean(fresh && realtime?.ordersAllowed);
  const clockMissing = available && Boolean(realtime) && validServerNow === null;
  const phaseLabel = !available || !realtime
    ? '상태 미확인'
    : REALTIME_PHASE_LABELS[realtime.phase] ?? '상태 미확인';

  return { ready, fresh, quoteAgeMs, quoteSeconds, clockMissing, phaseLabel };
}

/** KIS 당일 주문 60초 유효성 및 불명·전송 중 건수 판정 결과. */
export interface OrdersFreshnessSummary {
  ordersKnown: boolean;
  ordersAgeMs: number | null;
  pendingCount: number | null;
  unresolvedCount: number | null;
  clockMissing: boolean;
}

/** `BALANCE_STALE_MS`(60초)와 `validServerNow` 기준으로 KIS 주문 대조 유효성을 판정한다. */
export function evaluateOrdersFreshness(
  available: boolean,
  paperRisk: PaperRiskSnapshot | undefined,
  validServerNow: number | null,
): OrdersFreshnessSummary {
  const observedMs = parseIsoMs(paperRisk?.orders?.observedAt);
  const ordersAgeMs = validServerNow !== null && observedMs !== null ? validServerNow - observedMs : null;
  const ordersKnown = Boolean(
    available
    && validServerNow !== null
    && paperRisk?.orders
    && ordersAgeMs !== null
    && ordersAgeMs >= 0
    && ordersAgeMs < BALANCE_STALE_MS,
  );
  const pendingCount = ordersKnown && paperRisk?.orders
    ? paperRisk.orders.rows.filter(o => !o.cancelled && o.remaining > 0).length
    : null;
  const unresolvedCount = available && paperRisk ? paperRisk.unresolvedCount : null;
  const clockMissing = available && Boolean(paperRisk?.orders) && validServerNow === null;

  return { ordersKnown, ordersAgeMs, pendingCount, unresolvedCount, clockMissing };
}

/** 포트폴리오 가치 계산 결과 타입. */
export type PortfolioValuation = ReturnType<typeof portfolioValue>;

/** 종목별 한도 대비 최대 노출 집계 결과. */
export interface ExposureSummary {
  status: 'ok' | 'empty' | 'unavailable' | 'unknown';
  text: string;
  maxSymbolName: string | null;
  maxAmount: number | null;
  pct: number | null;
}

/** DEMO 계좌의 종목별 최대 노출(보유 평가액 + 미체결 매수 예약액)을 집계한다. */
export function computeDemoExposure(
  available: boolean,
  state: State,
  demoPortfolio: PortfolioValuation,
): ExposureSummary {
  if (!available) {
    return { status: 'unknown', text: '미확인 (로컬 서버 오프라인)', maxSymbolName: null, maxAmount: null, pct: null };
  }
  const maxPos = state.risk.maxPosition;
  const activeBuyOrders = state.orders.filter(o => o.status === 'pending' && o.side === 'buy');
  const codes = [...new Set([...demoPortfolio.positions.map(p => p.code), ...activeBuyOrders.map(o => o.code)])];

  if (codes.length === 0) {
    return { status: 'empty', text: `한도 ${won(maxPos)}원 · 보유·예약 없음`, maxSymbolName: null, maxAmount: 0, pct: 0 };
  }
  if (!Number.isFinite(maxPos) || maxPos <= 0) {
    return { status: 'unavailable', text: `한도 ${won(maxPos)}원 · 노출 산출 불가`, maxSymbolName: null, maxAmount: null, pct: null };
  }

  const entries = codes.map(code => {
    const pos = demoPortfolio.positions.find(p => p.code === code);
    const held = pos ? (pos.qty === 0 ? 0 : pos.value) : 0;
    const buys = activeBuyOrders.filter(o => o.code === code);
    const pendingBuy = buys.some(o => o.price <= 0)
      ? null
      : buys.reduce((sum, o) => sum + o.qty * o.price, 0);
    const used = held === null || pendingBuy === null ? null : held + pendingBuy;
    const name = state.instruments.find(inst => inst.code === code)?.name ?? code;
    return { code, name, used };
  });

  if (entries.some(e => e.used === null)) {
    return { status: 'unavailable', text: `한도 ${won(maxPos)}원 · 노출 산출 불가`, maxSymbolName: null, maxAmount: null, pct: null };
  }
  const top = entries.reduce((best, item) => (item.used! > best.used! ? item : best));
  const pct = Math.round((top.used! / maxPos) * 100);
  return {
    status: 'ok',
    text: `${top.name} ${won(top.used!)}원 / 한도 ${won(maxPos)}원 (${pct}%)`,
    maxSymbolName: top.name,
    maxAmount: top.used!,
    pct,
  };
}

/** KIS 모의 계좌의 종목별 최대 노출(보유 평가액 + 미체결 매수 예약액)을 집계한다. */
export function computeKisExposure(
  available: boolean,
  state: State,
  connection: ConnectionState,
  kisPortfolio: PortfolioValuation | null,
  paperRisk: PaperRiskSnapshot | undefined,
  ordersKnown: boolean,
): ExposureSummary {
  if (!available) {
    return { status: 'unknown', text: '미확인 (로컬 서버 오프라인)', maxSymbolName: null, maxAmount: null, pct: null };
  }
  const maxPos = state.risk.maxPosition;
  const currentBalance = connection.connected && connection.status.phase === 'ready' && connection.status.complete && Boolean(connection.balance);
  if (!currentBalance || !kisPortfolio || !ordersKnown) {
    return { status: 'unknown', text: `한도 ${won(maxPos)}원 · 노출 미확인 (잔고·주문 대조 필요)`, maxSymbolName: null, maxAmount: null, pct: null };
  }
  if (!paperRisk || paperRisk.unresolvedCount > 0) {
    return { status: 'unknown', text: `한도 ${won(maxPos)}원 · 노출 미확인 (불명·전송 중 주문 대조 필요)`, maxSymbolName: null, maxAmount: null, pct: null };
  }
  const activeBuyOrders = (paperRisk.orders?.rows ?? []).filter(o => !o.cancelled && o.remaining > 0 && o.side === 'buy');
  const codes = [...new Set([...kisPortfolio.positions.map(p => p.code), ...activeBuyOrders.map(o => o.code)])];

  if (codes.length === 0) {
    return { status: 'empty', text: `한도 ${won(maxPos)}원 · 보유·예약 없음`, maxSymbolName: null, maxAmount: 0, pct: 0 };
  }
  if (!Number.isFinite(maxPos) || maxPos <= 0) {
    return { status: 'unavailable', text: `한도 ${won(maxPos)}원 · 노출 산출 불가`, maxSymbolName: null, maxAmount: null, pct: null };
  }

  const entries = codes.map(code => {
    const pos = kisPortfolio.positions.find(p => p.code === code);
    const held = pos ? (pos.qty === 0 ? 0 : pos.value) : 0;
    const buys = activeBuyOrders.filter(o => o.code === code);
    const pendingBuy = buys.some(o => o.price <= 0)
      ? null
      : buys.reduce((sum, o) => sum + o.remaining * o.price, 0);
    const used = held === null || pendingBuy === null ? null : held + pendingBuy;
    const name = pos?.name
      ?? connection.balance?.positions.find(p => p.code === code)?.name
      ?? state.instruments.find(inst => inst.code === code)?.name
      ?? code;
    return { code, name, used };
  });

  if (entries.some(e => e.used === null)) {
    return { status: 'unavailable', text: `한도 ${won(maxPos)}원 · 노출 산출 불가`, maxSymbolName: null, maxAmount: null, pct: null };
  }
  const top = entries.reduce((best, item) => (item.used! > best.used! ? item : best));
  const pct = Math.round((top.used! / maxPos) * 100);
  return {
    status: 'ok',
    text: `${top.name} ${won(top.used!)}원 / 한도 ${won(maxPos)}원 (${pct}%)`,
    maxSymbolName: top.name,
    maxAmount: top.used!,
    pct,
  };
}

/** DEMO 위험·예약 자금 지표. */
export interface DemoRiskMetrics {
  pendingCount: number;
  filledCount: number;
  pendingBuyReserved: number;
  availableCash: number;
  dailyLossUsed: number;
  dailyLossPct: number | null;
  dailyLossBarPct: number | null;
  dailyLossHit: boolean;
}

/** DEMO 가용 현금(예약액 제외) 및 일일 손실 소진율(`dailyLoss > 0` 가드)을 계산한다. */
export function computeDemoRiskMetrics(available: boolean, state: State): DemoRiskMetrics {
  const pendingOrders = state.orders.filter(o => o.status === 'pending');
  const filledCount = state.orders.filter(o => o.status === 'filled').length;
  const pendingBuyReserved = pendingOrders
    .filter(o => o.side === 'buy')
    .reduce((sum, o) => sum + o.qty * o.price + calcDemoFee(o.qty * o.price), 0);
  const availableCash = Math.max(0, state.cash - pendingBuyReserved);
  const dailyLossUsed = Math.max(0, state.startingEquity - equity(state));
  const limit = state.risk.dailyLoss;
  const validLimit = available && Number.isFinite(limit) && limit > 0;
  const dailyLossPct = validLimit ? Math.round((dailyLossUsed / limit) * 100) : null;
  const dailyLossBarPct = dailyLossPct === null ? null : Math.min(100, Math.max(0, dailyLossPct));
  const dailyLossHit = validLimit && dailyLossUsed >= limit;

  return {
    pendingCount: pendingOrders.length,
    filledCount,
    pendingBuyReserved,
    availableCash,
    dailyLossUsed,
    dailyLossPct,
    dailyLossBarPct,
    dailyLossHit,
  };
}

/** 전략 집계 요약. */
export interface StrategySummary {
  demoTotal: number;
  demoActive: number;
  kisTotal: number;
  kisActive: number;
  blockedLatestCount: number;
  unknownLatestCount: number;
  demoBlockedLatestCount: number;
  kisBlockedLatestCount: number;
}

/** DEMO/KIS 전략 활성 수와 최근 평가 차단·불명 건수를 집계한다. */
export function computeStrategySummary(state: State): StrategySummary {
  const demoStrategies = state.strategies.filter(s => s.environment !== 'kis-paper');
  const kisStrategies = state.strategies.filter(s => s.environment === 'kis-paper');
  let demoBlockedLatestCount = 0;
  let kisBlockedLatestCount = 0;
  let unknownLatestCount = 0;

  for (const strategy of demoStrategies) {
    const latest = strategy.evaluations?.[0];
    if (latest?.status === 'blocked') demoBlockedLatestCount += 1;
    if (latest?.status === 'unknown') unknownLatestCount += 1;
  }
  for (const strategy of kisStrategies) {
    const latest = strategy.evaluations?.[0];
    if (latest?.status === 'blocked') kisBlockedLatestCount += 1;
    if (latest?.status === 'unknown') unknownLatestCount += 1;
  }

  return {
    demoTotal: demoStrategies.length,
    demoActive: demoStrategies.filter(s => s.active).length,
    kisTotal: kisStrategies.length,
    kisActive: kisStrategies.filter(s => s.active).length,
    blockedLatestCount: demoBlockedLatestCount + kisBlockedLatestCount,
    unknownLatestCount,
    demoBlockedLatestCount,
    kisBlockedLatestCount,
  };
}

/** HUD 카드 톤. */
export type HudTone = 'ok' | 'warn' | 'danger' | 'neutral';

/** 관제 HUD 카드 항목. */
export interface DashboardHudCard {
  id: 'connectivity' | 'risk' | 'strategies' | 'activity';
  label: string;
  sourceLabel: string;
  tone: HudTone;
  value: string;
  sub: string;
  barPct?: number | null;
  barLabel?: string;
}

/** 통합 관제 HUD 계산 입력. */
export interface DashboardHudInput {
  available: boolean;
  validServerNow: number | null;
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  realtime?: RealtimeStatus;
  paperRisk?: PaperRiskSnapshot;
  realtimeGate: RealtimeGateSummary;
  ordersFresh: OrdersFreshnessSummary;
  demoRisk: DemoRiskMetrics;
  demoExposure: ExposureSummary;
  kisExposure: ExposureSummary;
  strategySummary: StrategySummary;
  dedupedAlerts: readonly DedupedImportantAlert[];
  totalImportantCount: number;
}

/** 통합 관제 HUD 4카드를 계산한다. 오프라인 시 모든 카드를 정직하게 `'미확인'`으로 분리한다. */
export function buildDashboardHud(input: DashboardHudInput): DashboardHudCard[] {
  const {
    available,
    validServerNow,
    state,
    connection,
    realtimeGate,
    ordersFresh,
    demoRisk,
    demoExposure,
    kisExposure,
    strategySummary,
    dedupedAlerts,
    totalImportantCount,
  } = input;

  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;

  // 1) 연결·신선도
  const connectivityCard: DashboardHudCard = (() => {
    if (!available) {
      return {
        id: 'connectivity',
        label: '연결·신선도',
        sourceLabel: '로컬 원장 · KIS REST',
        tone: 'neutral',
        value: '미확인',
        sub: '로컬 서버 응답 확인 전 · 잔고·주문 60초 대조·실시간 미확인',
      };
    }
    if (validServerNow === null) {
      return {
        id: 'connectivity',
        label: '연결·신선도',
        sourceLabel: '로컬 원장 · KIS REST',
        tone: 'warn',
        value: '신선도 미확인',
        sub: `기준 시각 미확인 · KIS 잔고 ${DATA_PHASE_LABELS[connection.status.phase]} · 실시간 ${realtimeGate.phaseLabel}`,
      };
    }
    const orderText = ordersFresh.ordersKnown
      ? `주문 대조 유효 (${formatDurationKorean(ordersFresh.ordersAgeMs)} 경과)`
      : '주문 대조 60초 만료·미확인';
    const rtText = realtimeGate.ready ? '실시간 준비' : `실시간 ${realtimeGate.phaseLabel}`;
    const tone: HudTone = currentBalance && ordersFresh.ordersKnown
      ? 'ok'
      : connection.status.phase === 'error' || connection.status.phase === 'partial'
        ? 'danger'
        : 'warn';
    const value = currentBalance
      ? ordersFresh.ordersKnown ? '로컬·KIS 대조 정상' : 'KIS 잔고 정상 · 주문 미확인'
      : `로컬 정상 · KIS ${DATA_PHASE_LABELS[connection.status.phase]}`;

    return {
      id: 'connectivity',
      label: '연결·신선도',
      sourceLabel: '로컬 원장 · KIS REST',
      tone,
      value,
      sub: `${orderText} · ${rtText}`,
    };
  })();

  // 2) 위험·한도 제어
  const riskCard: DashboardHudCard = (() => {
    if (!available) {
      return {
        id: 'risk',
        label: '위험·한도 제어',
        sourceLabel: '공통 한도',
        tone: 'neutral',
        value: '미확인',
        sub: '긴급정지 · 1회 한도 · 일일 손실 소진율 · 최대 노출 미확인',
        barPct: null,
      };
    }
    const lossText = demoRisk.dailyLossPct !== null
      ? `DEMO 손실 ${won(demoRisk.dailyLossUsed)}원 (${demoRisk.dailyLossPct}%)`
      : 'DEMO 손실 한도 미설정';
    const expShort = kisExposure.status === 'ok'
      ? `KIS 노출 ${kisExposure.pct}%`
      : demoExposure.status === 'ok'
        ? `DEMO 노출 ${demoExposure.pct}%`
        : demoExposure.status === 'empty'
          ? 'DEMO 노출 0%'
          : '노출 미확인';
    const tone: HudTone = state.risk.halted || demoRisk.dailyLossHit
      ? 'danger'
      : (demoRisk.dailyLossPct !== null && demoRisk.dailyLossPct >= 70)
        ? 'warn'
        : 'ok';
    const value = state.risk.halted
      ? '긴급정지 켜짐'
      : demoRisk.dailyLossHit
        ? 'DEMO 일일 손실 도달'
        : `긴급정지 꺼짐 · 1회 ${won(state.risk.maxOrder)}원`;

    return {
      id: 'risk',
      label: '위험·한도 제어',
      sourceLabel: '공통 한도',
      tone,
      value,
      sub: `${lossText} · ${expShort}`,
      barPct: demoRisk.dailyLossBarPct,
      barLabel: demoRisk.dailyLossPct !== null ? `DEMO 일일 손실 한도 소진율 ${demoRisk.dailyLossPct}%` : undefined,
    };
  })();

  // 3) 전략·자동매매
  const strategiesCard: DashboardHudCard = (() => {
    if (!available) {
      return {
        id: 'strategies',
        label: '전략·자동매매',
        sourceLabel: '로컬 원장',
        tone: 'neutral',
        value: '미확인',
        sub: 'DEMO·KIS 활성 전략 및 최근 평가 차단·불명 건수 미확인',
      };
    }
    const activeSum = strategySummary.demoActive + strategySummary.kisActive;
    const totalSum = strategySummary.demoTotal + strategySummary.kisTotal;
    const tone: HudTone = strategySummary.unknownLatestCount > 0
      ? 'danger'
      : strategySummary.blockedLatestCount > 0
        ? 'warn'
        : activeSum > 0
          ? 'ok'
          : 'neutral';
    return {
      id: 'strategies',
      label: '전략·자동매매',
      sourceLabel: '로컬 원장',
      tone,
      value: `활성 ${activeSum} / 전체 ${totalSum}개`,
      sub: `DEMO ${strategySummary.demoActive}/${strategySummary.demoTotal} · KIS ${strategySummary.kisActive}/${strategySummary.kisTotal} · 차단 ${strategySummary.blockedLatestCount} · 불명 ${strategySummary.unknownLatestCount}`,
    };
  })();

  // 4) 알림·체결·복기
  const activityCard: DashboardHudCard = (() => {
    if (!available) {
      return {
        id: 'activity',
        label: '알림·체결·복기',
        sourceLabel: '로컬 원장',
        tone: 'neutral',
        value: '미확인',
        sub: '중요 경보 · 미읽음 · 체결·미체결 · 매매일지 미확인',
      };
    }
    const errorCount = dedupedAlerts.filter(a => a.event.level === 'error').length;
    const unreadCount = state.events.filter(e => !e.read).length;
    const kisPendingText = ordersFresh.ordersKnown ? `KIS 미체결 ${ordersFresh.pendingCount}건` : 'KIS 미체결 미확인';
    const tone: HudTone = errorCount > 0 ? 'danger' : dedupedAlerts.length > 0 ? 'warn' : 'ok';
    return {
      id: 'activity',
      label: '알림·체결·복기',
      sourceLabel: '로컬 원장',
      tone,
      value: dedupedAlerts.length > 0
        ? `경보 ${dedupedAlerts.length}종 (전체 ${totalImportantCount}건)`
        : `경보 0건 · 미읽음 ${unreadCount}건`,
      sub: `DEMO 체결 ${demoRisk.filledCount}·미체결 ${demoRisk.pendingCount} · ${kisPendingText} · 일지 ${state.journal.length}건`,
    };
  })();

  return [connectivityCard, riskCard, strategiesCard, activityCard];
}

/** 액션 레이더 심각도. */
export type RadarSeverity = 'urgent' | 'warn' | 'info' | 'ok';

/** 액션 레이더 단일 조치 항목. */
export interface ActionRadarItem {
  id: string;
  severity: RadarSeverity;
  severityLabel: '긴급' | '주의' | '안내' | '정상';
  env: 'demo' | 'kis-paper' | 'shared';
  envLabel: 'DEMO' | 'KIS 모의' | '공통';
  title: string;
  detail: string;
  to: string;
  linkLabel: string;
}

const SEVERITY_ORDER: Record<RadarSeverity, number> = {
  urgent: 0,
  warn: 1,
  info: 2,
  ok: 3,
};

/**
 * 현재 실측 상태 기반으로 결정론적 우선순위 조치 큐(Next Best Action)를 생성한다.
 * 오프라인일 때는 정상을 위장하지 않고 `미확인` 안내 항목만 반환한다.
 */
export function buildActionRadar(input: DashboardHudInput): ActionRadarItem[] {
  const {
    available,
    validServerNow,
    state,
    connection,
    paperRisk,
    realtimeGate,
    ordersFresh,
    demoRisk,
    strategySummary,
    dedupedAlerts,
    totalImportantCount,
  } = input;

  if (!available) {
    return [
      {
        id: 'offline-local',
        severity: 'warn',
        severityLabel: '주의',
        env: 'shared',
        envLabel: '공통',
        title: '로컬 서버 상태 미확인',
        detail: '로컬 서버 응답을 확인하기 전까지 계좌·주문·위험 상태를 정상으로 단정하지 않습니다. 연결을 먼저 점검하세요.',
        to: '/settings',
        linkLabel: '연결·설정 점검',
      },
    ];
  }

  const items: ActionRadarItem[] = [];
  const currentBalance = connection.connected && connection.status.phase === 'ready' && connection.status.complete;
  const kisLoss = paperRisk?.baselineEquity != null && connection.balance?.totalEquity != null
    ? Math.max(0, paperRisk.baselineEquity - connection.balance.totalEquity)
    : null;
  const kisLossHit = currentBalance
    && ordersFresh.ordersKnown
    && paperRisk?.unresolvedCount === 0
    && kisLoss !== null
    && Number.isFinite(state.risk.dailyLoss)
    && state.risk.dailyLoss > 0
    && kisLoss >= state.risk.dailyLoss;

  if (state.risk.halted) {
    items.push({
      id: 'risk-halted',
      severity: 'urgent',
      severityLabel: '긴급',
      env: 'shared',
      envLabel: '공통',
      title: '긴급정지 켜짐 · 신규 주문 차단',
      detail: 'DEMO와 KIS 모의 신규 주문 및 전략 자동 실행이 모두 정지되어 있습니다. 원인 확인 후 해제 여부를 판단하세요.',
      to: '/risk',
      linkLabel: '위험관리 화면 열기',
    });
  }

  if (ordersFresh.unresolvedCount !== null && ordersFresh.unresolvedCount > 0) {
    items.push({
      id: 'kis-unresolved',
      severity: 'urgent',
      severityLabel: '긴급',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: `불명·전송 중 KIS 주문 ${ordersFresh.unresolvedCount}건`,
      detail: '응답 불명 또는 전송 중 주문이 남아 신규 모의 주문이 차단됩니다. 계좌·당일 주문을 대조해 복구하세요.',
      to: '/paper',
      linkLabel: '모의 매매 원장 복구',
    });
  }

  if (demoRisk.dailyLossHit) {
    items.push({
      id: 'demo-daily-loss',
      severity: 'urgent',
      severityLabel: '긴급',
      env: 'demo',
      envLabel: 'DEMO',
      title: 'DEMO 일일 손실 한도 도달',
      detail: `기준자산 대비 손실 ${won(demoRisk.dailyLossUsed)}원이 일일 한도 ${won(state.risk.dailyLoss)}원에 도달했습니다.`,
      to: '/risk',
      linkLabel: '손실 한도 확인',
    });
  }

  if (kisLossHit && kisLoss !== null) {
    items.push({
      id: 'kis-daily-loss',
      severity: 'urgent',
      severityLabel: '긴급',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: 'KIS 당일 손실 한도 도달',
      detail: `당일 기준자산 대비 손실 ${won(kisLoss)}원이 공통 손실 한도 ${won(state.risk.dailyLoss)}원에 도달했습니다.`,
      to: '/risk?env=kis',
      linkLabel: 'KIS 위험 한도 확인',
    });
  }

  if (strategySummary.unknownLatestCount > 0) {
    items.push({
      id: 'strategy-unknown',
      severity: 'urgent',
      severityLabel: '긴급',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: `전략 최근 평가 불명 ${strategySummary.unknownLatestCount}건`,
      detail: '전략 주문 응답이 불명 상태로 남았습니다. 전략 평가 이력과 주문 원장을 대조하세요.',
      to: '/strategies?environment=kis-paper',
      linkLabel: '전략 이력 보기',
    });
  }

  if (!currentBalance) {
    items.push({
      id: 'kis-balance-check',
      severity: 'warn',
      severityLabel: '주의',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: `KIS 모의 잔고 ${DATA_PHASE_LABELS[connection.status.phase]}`,
      detail: connection.status.phase === 'disconnected'
        ? 'KIS 모의 잔고가 아직 조회되지 않았습니다. 연결·설정에서 자격과 잔고를 확인하세요.'
        : '최신 전체 성공 잔고가 아닙니다. 부분·오류·만료 원인을 확인한 뒤 수동 새로고침하세요.',
      to: '/settings',
      linkLabel: '연결·설정 점검',
    });
  } else if (!ordersFresh.ordersKnown) {
    items.push({
      id: 'kis-orders-stale',
      severity: 'warn',
      severityLabel: '주의',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: ordersFresh.clockMissing ? 'KIS 주문 대조 신선도 미확인' : 'KIS 당일 주문 대조 60초 만료·미확인',
      detail: '60초가 지난 주문 스냅샷은 미체결 확인 근거로 쓰지 않습니다. KIS 모의 매매에서 당일 주문을 다시 대조하세요.',
      to: '/paper',
      linkLabel: '당일 주문 대조',
    });
  }

  if (strategySummary.kisActive > 0 && !realtimeGate.ready) {
    items.push({
      id: 'kis-realtime-blocked',
      severity: 'warn',
      severityLabel: '주의',
      env: 'kis-paper',
      envLabel: 'KIS 모의',
      title: `활성 KIS 전략 ${strategySummary.kisActive}건 실시간 입력 차단`,
      detail: realtimeGate.clockMissing
        ? '서버 기준 시각 미확인으로 실시간 시세 신선도를 판정할 수 없습니다.'
        : '실시간 시세가 신선하고 REST 대조가 완료되어야 KIS 전략 주문 게이트가 열립니다.',
      to: '/paper',
      linkLabel: '실시간 대조 확인',
    });
  }

  if (strategySummary.blockedLatestCount > 0) {
    const kisBlocked = strategySummary.kisBlockedLatestCount > 0;
    items.push({
      id: 'strategy-blocked',
      severity: 'warn',
      severityLabel: '주의',
      env: kisBlocked ? 'kis-paper' : 'demo',
      envLabel: kisBlocked ? 'KIS 모의' : 'DEMO',
      title: `전략 최근 평가 차단 ${strategySummary.blockedLatestCount}건`,
      detail: '한도·승인 범위·표본 조건으로 차단된 최근 전략 평가가 있습니다. 차단 사유를 확인하세요.',
      to: kisBlocked ? '/strategies?environment=kis-paper' : '/strategies?environment=demo',
      linkLabel: '차단 사유 보기',
    });
  }

  if (dedupedAlerts.length > 0) {
    items.push({
      id: 'important-alerts',
      severity: 'warn',
      severityLabel: '주의',
      env: 'shared',
      envLabel: '공통',
      title: `중요 운영 경보 ${dedupedAlerts.length}종 (전체 ${totalImportantCount}건)`,
      detail: '중복 경보가 압축되어 상단에 표시됩니다. 전체 알림에서 세부 이력과 미읽음 항목을 정리하세요.',
      to: '/alerts',
      linkLabel: '알림 센터 열기',
    });
  }

  if (validServerNow === null) {
    items.push({
      id: 'clock-missing',
      severity: 'info',
      severityLabel: '안내',
      env: 'shared',
      envLabel: '공통',
      title: '서버 기준 시각 미확인',
      detail: '단조 시계 기준 시각이 없어 신선도 경과 판정과 백업 파일 시각이 보류(undated)됩니다.',
      to: '/settings',
      linkLabel: '서버 상태 확인',
    });
  }

  if (demoRisk.pendingCount > 0) {
    items.push({
      id: 'demo-pending',
      severity: 'info',
      severityLabel: '안내',
      env: 'demo',
      envLabel: 'DEMO',
      title: `DEMO 미체결 주문 ${demoRisk.pendingCount}건 대기`,
      detail: `미체결 매수 예약액 ${won(demoRisk.pendingBuyReserved)}원이 제외된 가용 현금은 ${won(demoRisk.availableCash)}원입니다.`,
      to: '/trade?mode=demo',
      linkLabel: '연습 화면 확인',
    });
  }

  if (state.journal.length === 0 && (demoRisk.filledCount > 0 || state.positions.length > 0)) {
    items.push({
      id: 'journal-empty',
      severity: 'info',
      severityLabel: '안내',
      env: 'shared',
      envLabel: '공통',
      title: '매매일지 복기 기록 없음',
      detail: '체결 또는 보유 포지션에 대한 진입·청산 원칙을 매매일지에 남겨 재현 가능한 운영 기준을 쌓으세요.',
      to: '/journal',
      linkLabel: '매매일지 기록',
    });
  }

  const hasUrgentOrWarn = items.some(i => i.severity === 'urgent' || i.severity === 'warn');
  if (!hasUrgentOrWarn) {
    items.push({
      id: 'all-clear',
      severity: 'ok',
      severityLabel: '정상',
      env: 'shared',
      envLabel: '공통',
      title: '긴급 차단·중요 경보 없음',
      detail: '긴급정지 꺼짐 · KIS 잔고·주문 60초 대조 정상 · 미확정 주문 0건으로 안정적인 관제 상태입니다.',
      to: '/trade?mode=demo',
      linkLabel: '트레이딩 시작',
    });
  }

  return items.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** 시장 관찰 차트 구간 옵션. */
export type MarketRange = 30 | 100 | 'all';

/** 선택 종목 시장 구간 통계 및 SMA20/60 추세 결과. */
export interface MarketRangeStats {
  sliced: number[];
  sampleCount: number;
  totalCount: number;
  high: number;
  low: number;
  periodReturn: { text: string; tone: '' | 'up' | 'down' };
  sma20: number | null;
  sma60: number | null;
  trendLabel: string;
}

/** 합성 시세 배열의 선택 구간(30봉/100봉/전체) 통계와 SMA20/60 추세를 계산한다. */
export function computeMarketRangeStats(
  history: readonly number[],
  range: MarketRange,
): MarketRangeStats | null {
  const finite = history.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (finite.length === 0) return null;

  const sliced = range === 'all' ? [...finite] : finite.slice(-range);
  let high = sliced[0];
  let low = sliced[0];
  for (const val of sliced) {
    if (val > high) high = val;
    if (val < low) low = val;
  }

  const periodReturn = sliced.length >= 2 && sliced[0] > 0
    ? formatSignedPct(((sliced[sliced.length - 1] - sliced[0]) / sliced[0]) * 100)
    : { text: '표본 부족', tone: '' as const };

  const computeSma = (period: number): number | null => {
    if (finite.length < period) return null;
    const slice = finite.slice(-period);
    const avg = slice.reduce((sum, v) => sum + v, 0) / period;
    return Number.isFinite(avg) ? avg : null;
  };

  const sma20 = computeSma(20);
  const sma60 = computeSma(60);

  let trendLabel = '표본 부족';
  if (sma20 !== null && sma60 !== null && sma60 > 0) {
    const gapRatio = (sma20 - sma60) / sma60;
    if (Math.abs(gapRatio) < 0.001) {
      trendLabel = '보합 (SMA20 ≈ SMA60)';
    } else if (gapRatio > 0) {
      trendLabel = '상승 추세 (SMA20 > SMA60)';
    } else {
      trendLabel = '하락 추세 (SMA20 < SMA60)';
    }
  }

  return {
    sliced,
    sampleCount: sliced.length,
    totalCount: finite.length,
    high,
    low,
    periodReturn,
    sma20,
    sma60,
    trendLabel,
  };
}

/** 시장 브레드스 집계 결과. */
export interface MarketBreadth {
  total: number;
  rising: number;
  falling: number;
  flat: number;
  topGainer: Instrument | null;
  topLoser: Instrument | null;
}

/** 합성 종목 전체의 상승/하락/보합 종목 수와 최고 상승/하락 종목을 원본 무변이로 집계한다. */
export function computeMarketBreadth(instruments: readonly Instrument[]): MarketBreadth {
  let rising = 0;
  let falling = 0;
  let flat = 0;
  let topGainer: Instrument | null = null;
  let topLoser: Instrument | null = null;

  for (const inst of instruments) {
    if (inst.change > 0) rising += 1;
    else if (inst.change < 0) falling += 1;
    else flat += 1;

    if (!topGainer || inst.change > topGainer.change) topGainer = inst;
    if (!topLoser || inst.change < topLoser.change) topLoser = inst;
  }

  return {
    total: instruments.length,
    rising,
    falling,
    flat,
    topGainer,
    topLoser,
  };
}

/** 관심종목 정렬 옵션(5종). */
export type WatchlistSort = 'default' | 'change-desc' | 'change-asc' | 'price-desc' | 'volume-desc';

/** 관심종목 필터·정렬 및 합성 미수록 분류 결과. */
export interface WatchlistViewResult {
  totalWatchlistCount: number;
  syntheticTotalCount: number;
  filteredSynthetic: Instrument[];
  missingSyntheticCodes: string[];
  filteredMissingCodes: string[];
}

/**
 * 관심종목 목록을 합성 수록/미수록으로 분류하고 검색어·5종 정렬을 원본 무변이로 적용한다.
 */
export function filterAndSortWatchlist(
  watchlistCodes: readonly string[],
  instruments: readonly Instrument[],
  query: string,
  sort: WatchlistSort,
): WatchlistViewResult {
  const codeSet = new Set(watchlistCodes);
  const instrumentCodeSet = new Set(instruments.map(inst => inst.code));
  const syntheticAll = instruments.filter(inst => codeSet.has(inst.code));
  const missingSyntheticCodes = watchlistCodes.filter(code => !instrumentCodeSet.has(code));

  const normalized = query.trim().toLowerCase();
  const matchedSynthetic = normalized
    ? syntheticAll.filter(inst =>
      inst.name.toLowerCase().includes(normalized)
      || inst.code.toLowerCase().includes(normalized)
      || inst.market.toLowerCase().includes(normalized)
      || inst.sector.toLowerCase().includes(normalized),
    )
    : syntheticAll;

  const filteredMissingCodes = normalized
    ? missingSyntheticCodes.filter(code => code.toLowerCase().includes(normalized))
    : missingSyntheticCodes;

  const sortedSynthetic = sort === 'default'
    ? [...matchedSynthetic]
    : [...matchedSynthetic].sort((a, b) => {
      if (sort === 'change-desc') return b.change - a.change;
      if (sort === 'change-asc') return a.change - b.change;
      if (sort === 'price-desc') return b.price - a.price;
      return b.volume - a.volume;
    });

  return {
    totalWatchlistCount: watchlistCodes.length,
    syntheticTotalCount: syntheticAll.length,
    filteredSynthetic: sortedSynthetic,
    missingSyntheticCodes,
    filteredMissingCodes,
  };
}

/** 5단계 통합 운영 워크플로 단계 항목. */
export interface OperatingWorkflowStep {
  step: string;
  title: string;
  description: string;
  statusLabel: string;
  tone: HudTone;
  to: string;
  linkLabel: string;
}

/** 현재 워크스페이스 실측 상태 기반 5단계 통합 운영 워크플로를 생성한다. */
export function buildOperatingWorkflow(input: DashboardHudInput): OperatingWorkflowStep[] {
  const { available, state, connection, realtimeGate, ordersFresh, demoRisk, strategySummary, dedupedAlerts } = input;
  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;

  return [
    {
      step: '01',
      title: '데이터·연결 확인',
      description: '공개 종목 마스터·저장 일봉과 KIS 모의 계좌 인증 상태를 점검합니다.',
      statusLabel: !available ? '미확인' : currentBalance ? 'KIS 연결 정상' : `KIS ${DATA_PHASE_LABELS[connection.status.phase]}`,
      tone: !available ? 'neutral' : currentBalance ? 'ok' : 'warn',
      to: '/data',
      linkLabel: '데이터 상태',
    },
    {
      step: '02',
      title: '전략 규칙 설계',
      description: 'DEMO 연습 전략과 KIS 모의 전략의 대상 종목·진입·청산 규칙을 정의합니다.',
      statusLabel: !available ? '미확인' : `활성 ${strategySummary.demoActive + strategySummary.kisActive} / ${strategySummary.demoTotal + strategySummary.kisTotal}`,
      tone: !available ? 'neutral' : strategySummary.unknownLatestCount > 0 ? 'danger' : strategySummary.blockedLatestCount > 0 ? 'warn' : 'ok',
      to: '/strategies?environment=demo',
      linkLabel: '전략 스튜디오',
    },
    {
      step: '03',
      title: '백테스트 검증',
      description: '수수료·슬리피지를 포함한 저장 일봉 또는 합성 시세로 전략 가정을 재현 검증합니다.',
      statusLabel: !available ? '미확인' : state.instruments.length > 0 ? `합성 ${state.instruments.length}종목 준비` : '합성 시세 없음',
      tone: !available ? 'neutral' : state.instruments.length > 0 ? 'ok' : 'warn',
      to: '/backtest',
      linkLabel: '백테스트 실행',
    },
    {
      step: '04',
      title: '모의·연습 실행',
      description: 'DEMO 지정가 연습과 KIS 모의 원장·실시간 대조로 주문 체결 흐름을 분리 실행합니다.',
      statusLabel: !available
        ? '미확인'
        : ordersFresh.unresolvedCount && ordersFresh.unresolvedCount > 0
          ? `불명 ${ordersFresh.unresolvedCount}건`
          : realtimeGate.ready
            ? '실시간 대조 완료'
            : `DEMO 미체결 ${demoRisk.pendingCount}건`,
      tone: !available
        ? 'neutral'
        : ordersFresh.unresolvedCount && ordersFresh.unresolvedCount > 0
          ? 'danger'
          : realtimeGate.ready
            ? 'ok'
            : 'neutral',
      to: '/paper',
      linkLabel: '모의 매매',
    },
    {
      step: '05',
      title: '위험 제어·복기',
      description: '긴급정지·손실 한도·중요 경보를 점검하고 매매일지에 원칙 준수 여부를 기록합니다.',
      statusLabel: !available
        ? '미확인'
        : state.risk.halted
          ? '긴급정지 켜짐'
          : dedupedAlerts.length > 0
            ? `경보 ${dedupedAlerts.length}종 · 일지 ${state.journal.length}건`
            : `정상 · 일지 ${state.journal.length}건`,
      tone: !available ? 'neutral' : state.risk.halted ? 'danger' : dedupedAlerts.length > 0 ? 'warn' : 'ok',
      to: '/journal',
      linkLabel: '매매일지',
    },
  ];
}

/** 계좌 자산 배분·손익 분포 진단 요약. */
export interface AccountAllocationSummary {
  available: boolean;
  allocReason: string | null;
  cashWeight: number | null;
  investedWeight: number | null;
  segments: { key: string; label: string; weight: number; color: string }[] | null;
  gainCount: number;
  lossCount: number;
  flatCount: number;
  topHolding: { name: string; weight: number } | null;
}

/** 포트폴리오 평가 결과로부터 자산 배분 바 세그먼트·수익/손실 분포·최대 집중 종목을 집계한다. */
export function computeAllocationSummary(
  online: boolean,
  portfolio: PortfolioValuation | null,
): AccountAllocationSummary {
  if (!online || !portfolio) {
    return {
      available: false,
      allocReason: online ? '잔고 확인 전' : '미확인',
      cashWeight: null,
      investedWeight: null,
      segments: null,
      gainCount: 0,
      lossCount: 0,
      flatCount: 0,
      topHolding: null,
    };
  }

  let gainCount = 0;
  let lossCount = 0;
  let flatCount = 0;
  for (const pos of portfolio.positions) {
    if (pos.profit !== null && Math.round(pos.profit) > 0) gainCount += 1;
    else if (pos.profit !== null && Math.round(pos.profit) < 0) lossCount += 1;
    else flatCount += 1;
  }

  const weighted = [...portfolio.positions]
    .filter((p): p is typeof p & { weight: number } => p.weight !== null && Number.isFinite(p.weight))
    .sort((a, b) => b.weight - a.weight);
  const topHolding = weighted[0] ? { name: weighted[0].name, weight: weighted[0].weight } : null;

  if (portfolio.unpriced > 0 || portfolio.total === null) {
    return {
      available: false,
      allocReason: `현재가 누락 ${portfolio.unpriced}종목으로 비중 산출 불가`,
      cashWeight: null,
      investedWeight: null,
      segments: null,
      gainCount,
      lossCount,
      flatCount,
      topHolding,
    };
  }
  if (portfolio.total < 0) {
    return {
      available: false,
      allocReason: '음수 총자산 · 비중 산출 불가',
      cashWeight: null,
      investedWeight: null,
      segments: null,
      gainCount,
      lossCount,
      flatCount,
      topHolding,
    };
  }
  if (portfolio.total === 0) {
    return {
      available: false,
      allocReason: '총자산 0원 · 비중 산출 불가',
      cashWeight: null,
      investedWeight: null,
      segments: null,
      gainCount,
      lossCount,
      flatCount,
      topHolding,
    };
  }
  if (portfolio.cash < 0 || portfolio.cashWeight === null || portfolio.investedWeight === null) {
    return {
      available: false,
      allocReason: 'D+2 정산 부족(음수 현금) · 비중 산출 보류',
      cashWeight: null,
      investedWeight: null,
      segments: null,
      gainCount,
      lossCount,
      flatCount,
      topHolding,
    };
  }

  const segments = [
    { key: 'cash', label: '현금', weight: portfolio.cashWeight ?? 0, color: 'var(--teal)' },
    ...portfolio.positions.map((pos, index) => ({
      key: pos.code,
      label: pos.name,
      weight: pos.weight ?? 0,
      color: DASH_ALLOC_COLORS[index % DASH_ALLOC_COLORS.length],
    })),
  ];

  return {
    available: true,
    allocReason: null,
    cashWeight: portfolio.cashWeight,
    investedWeight: portfolio.investedWeight,
    segments,
    gainCount,
    lossCount,
    flatCount,
    topHolding,
  };
}

/** 화이트리스트 로컬 진단 스냅샷 입력. */
export interface DashboardDiagnosticInput {
  available: boolean;
  hasObservedSnapshot: boolean;
  validServerNow: number | null;
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  realtime?: RealtimeStatus;
  paperRisk?: PaperRiskSnapshot;
  demoPortfolio: PortfolioValuation;
  kisPortfolio: PortfolioValuation | null;
  realtimeGate: RealtimeGateSummary;
  ordersFresh: OrdersFreshnessSummary;
  demoRisk: DemoRiskMetrics;
  demoExposure: ExposureSummary;
  kisExposure: ExposureSummary;
  strategySummary: StrategySummary;
  dedupedAlerts: readonly DedupedImportantAlert[];
  totalImportantCount: number;
  radarItems: readonly ActionRadarItem[];
  missingSyntheticWatchlistCount: number;
}

/**
 * 대시보드 로컬 진단 스냅샷 화이트리스트 JSON 계약.
 * 비밀값·토큰·계좌번호·주문번호(`brokerId`·`requestId`)·자유 오류 텍스트 0바이트 포함을 강제한다.
 */
export interface DashboardDiagnosticPayload {
  schema: 'gon-stock03.dashboard-diagnostic.v1';
  snapshotState: 'live' | 'stale-offline' | 'unobserved';
  exportedAtKst: string;
  clockValid: boolean;
  available: boolean;
  localStatus: {
    phase: DataStatus['phase'] | 'unknown';
    complete: boolean | null;
    lastSuccessAtKst: string;
  };
  kisConnection: {
    configured: boolean | null;
    connected: boolean | null;
    phase: DataStatus['phase'] | 'unknown';
    complete: boolean | null;
    pages: number | null;
    lastSuccessAtKst: string;
  };
  realtime: {
    phase: RealtimeStatus['phase'] | 'unknown';
    required: boolean | null;
    code: string | null;
    fresh: boolean | null;
    ordersAllowed: boolean | null;
    quoteSeconds: number | null;
  };
  risk: {
    halted: boolean | null;
    maxOrder: number | null;
    maxPosition: number | null;
    dailyLoss: number | null;
    demoDailyLossUsed: number | null;
    demoDailyLossPct: number | null;
    demoMaxExposurePct: number | null;
    kisMaxExposurePct: number | null;
  };
  accounts: {
    demo: {
      total: number | null;
      cash: number;
      invested: number | null;
      profit: number | null;
      holdingsCount: number;
      unpricedCount: number;
      pendingOrdersCount: number;
      filledOrdersCount: number;
      availableCash: number;
    } | null;
    kis: {
      isCurrent: boolean;
      freshness: 'current' | 'stale-previous';
      phase: DataStatus['phase'];
      lastSuccessAtKst: string;
      screenTotal: number | null;
      apiTotalEquity: number;
      cash: number;
      cashSource: 'settlement' | 'dnca_fallback';
      depositCash: number;
      settlementCash: number | null;
      tradableCash: number;
      invested: number | null;
      profit: number | null;
      holdingsCount: number;
      unpricedCount: number;
      ordersKnown: boolean;
      pendingOrdersCount: number | null;
      unresolvedCount: number | null;
    } | null;
  };
  strategies: {
    demoTotal: number | null;
    demoActive: number | null;
    kisTotal: number | null;
    kisActive: number | null;
    blockedLatestCount: number | null;
    unknownLatestCount: number | null;
  };
  alerts: {
    importantUniqueCount: number | null;
    importantTotalCount: number | null;
    errorCount: number | null;
    warningCount: number | null;
    unreadCount: number | null;
  };
  workspace: {
    instrumentsCount: number | null;
    watchlistCount: number | null;
    missingSyntheticWatchlistCount: number | null;
    journalCount: number | null;
    playing: boolean | null;
    tick: number | null;
  };
  actionRadar: {
    urgent: number | null;
    warn: number | null;
    info: number | null;
    ok: number | null;
  };
  securityBoundary: {
    secretBytesExported: 0;
    accountNumberBytesExported: 0;
    brokerIdBytesExported: 0;
    requestIdBytesExported: 0;
    freeTextErrorBytesExported: 0;
  };
}

/** 6자리 영숫자 종목코드 형태만 화이트리스트로 허용한다(임의 토큰·문자열 혼입 차단). */
function sanitizeCode(code: string | null | undefined): string | null {
  if (!code || typeof code !== 'string') return null;
  return /^[0-9A-Za-z]{6}$/.test(code) ? code : null;
}

/**
 * 화이트리스트 필드만으로 대시보드 로컬 진단 JSON 페이로드를 생성한다.
 * 오프라인 시 수치·상태를 `null`/`"unknown"`으로 엄격 분리하고 비밀값·계좌번호·주문번호를 0바이트 제외한다.
 */
export function buildDashboardDiagnosticPayload(input: DashboardDiagnosticInput): DashboardDiagnosticPayload {
  const live = input.available;
  const snapshotState: DashboardDiagnosticPayload['snapshotState'] = live
    ? 'live'
    : input.hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';

  const errorAlerts = input.dedupedAlerts.filter(a => a.event.level === 'error').length;
  const warningAlerts = input.dedupedAlerts.filter(a => a.event.level === 'warning').length;

  return {
    schema: 'gon-stock03.dashboard-diagnostic.v1',
    snapshotState,
    exportedAtKst: formatServerNowKst(input.validServerNow),
    clockValid: input.validServerNow !== null,
    available: live,
    localStatus: live
      ? {
        phase: input.status.phase,
        complete: input.status.complete,
        lastSuccessAtKst: formatIsoKst(input.status.lastSuccessAt, '없음'),
      }
      : {
        phase: 'unknown',
        complete: null,
        lastSuccessAtKst: input.status.lastSuccessAt ? formatIsoKst(input.status.lastSuccessAt, '미확인') : '미확인',
      },
    kisConnection: live
      ? {
        configured: input.connection.configured,
        connected: input.connection.connected,
        phase: input.connection.status.phase,
        complete: input.connection.status.complete,
        pages: input.connection.status.pages,
        lastSuccessAtKst: formatIsoKst(input.connection.status.lastSuccessAt, '없음'),
      }
      : {
        configured: null,
        connected: null,
        phase: 'unknown',
        complete: null,
        pages: null,
        lastSuccessAtKst: '미확인',
      },
    realtime: live && input.realtime
      ? {
        phase: input.realtime.phase,
        required: input.realtime.required,
        code: sanitizeCode(input.realtime.code),
        fresh: input.validServerNow !== null ? input.realtimeGate.fresh : null,
        ordersAllowed: input.validServerNow !== null ? input.realtimeGate.ready : null,
        quoteSeconds: input.realtime.quoteSeconds ?? 5,
      }
      : {
        phase: 'unknown',
        required: null,
        code: null,
        fresh: null,
        ordersAllowed: null,
        quoteSeconds: null,
      },
    risk: live
      ? {
        halted: input.state.risk.halted,
        maxOrder: input.state.risk.maxOrder,
        maxPosition: input.state.risk.maxPosition,
        dailyLoss: input.state.risk.dailyLoss,
        demoDailyLossUsed: input.demoRisk.dailyLossUsed,
        demoDailyLossPct: input.demoRisk.dailyLossPct,
        demoMaxExposurePct: input.demoExposure.pct,
        kisMaxExposurePct: input.kisExposure.pct,
      }
      : {
        halted: null,
        maxOrder: null,
        maxPosition: null,
        dailyLoss: null,
        demoDailyLossUsed: null,
        demoDailyLossPct: null,
        demoMaxExposurePct: null,
        kisMaxExposurePct: null,
      },
    accounts: {
      demo: live
        ? {
          total: input.demoPortfolio.total,
          cash: input.demoPortfolio.cash,
          invested: input.demoPortfolio.invested,
          profit: input.demoPortfolio.profit,
          holdingsCount: input.demoPortfolio.positions.length,
          unpricedCount: input.demoPortfolio.unpriced,
          pendingOrdersCount: input.demoRisk.pendingCount,
          filledOrdersCount: input.demoRisk.filledCount,
          availableCash: input.demoRisk.availableCash,
        }
        : null,
      kis: live && input.connection.balance && input.kisPortfolio
        ? (() => {
          const isCurrent = input.connection.connected
            && input.connection.status.phase === 'ready'
            && input.connection.status.complete;
          const kisCash = resolveKisCashBreakdown(input.connection.balance);
          return {
            isCurrent,
            freshness: isCurrent ? 'current' : 'stale-previous',
            phase: input.connection.status.phase,
            lastSuccessAtKst: formatIsoKst(input.connection.status.lastSuccessAt, '없음'),
            screenTotal: input.kisPortfolio.total,
            apiTotalEquity: input.connection.balance.totalEquity,
            cash: input.kisPortfolio.cash,
            cashSource: kisCash.source,
            depositCash: kisCash.depositCash,
            settlementCash: kisCash.settlementCash ?? null,
            tradableCash: kisCash.tradableCash,
            invested: input.kisPortfolio.invested,
            profit: input.kisPortfolio.profit,
            holdingsCount: input.kisPortfolio.positions.length,
            unpricedCount: input.kisPortfolio.unpriced,
            ordersKnown: input.ordersFresh.ordersKnown,
            pendingOrdersCount: input.ordersFresh.pendingCount,
            unresolvedCount: input.ordersFresh.unresolvedCount,
          };
        })()
        : null,
    },
    strategies: live
      ? {
        demoTotal: input.strategySummary.demoTotal,
        demoActive: input.strategySummary.demoActive,
        kisTotal: input.strategySummary.kisTotal,
        kisActive: input.strategySummary.kisActive,
        blockedLatestCount: input.strategySummary.blockedLatestCount,
        unknownLatestCount: input.strategySummary.unknownLatestCount,
      }
      : {
        demoTotal: null,
        demoActive: null,
        kisTotal: null,
        kisActive: null,
        blockedLatestCount: null,
        unknownLatestCount: null,
      },
    alerts: live
      ? {
        importantUniqueCount: input.dedupedAlerts.length,
        importantTotalCount: input.totalImportantCount,
        errorCount: errorAlerts,
        warningCount: warningAlerts,
        unreadCount: input.state.events.filter(e => !e.read).length,
      }
      : {
        importantUniqueCount: null,
        importantTotalCount: null,
        errorCount: null,
        warningCount: null,
        unreadCount: null,
      },
    workspace: live
      ? {
        instrumentsCount: input.state.instruments.length,
        watchlistCount: input.state.watchlist.length,
        missingSyntheticWatchlistCount: input.missingSyntheticWatchlistCount,
        journalCount: input.state.journal.length,
        playing: input.state.playing,
        tick: input.state.tick,
      }
      : {
        instrumentsCount: null,
        watchlistCount: null,
        missingSyntheticWatchlistCount: null,
        journalCount: null,
        playing: null,
        tick: null,
      },
    actionRadar: live
      ? {
        urgent: input.radarItems.filter(i => i.severity === 'urgent').length,
        warn: input.radarItems.filter(i => i.severity === 'warn').length,
        info: input.radarItems.filter(i => i.severity === 'info').length,
        ok: input.radarItems.filter(i => i.severity === 'ok').length,
      }
      : {
        urgent: null,
        warn: null,
        info: null,
        ok: null,
      },
    securityBoundary: {
      secretBytesExported: 0,
      accountNumberBytesExported: 0,
      brokerIdBytesExported: 0,
      requestIdBytesExported: 0,
      freeTextErrorBytesExported: 0,
    },
  };
}

/** 화이트리스트 진단 페이로드로부터 비밀값·계좌번호·주문번호 0바이트 Markdown 요약을 생성한다. */
export function buildDashboardDiagnosticMarkdown(payload: DashboardDiagnosticPayload): string {
  const snapshotLabel = payload.snapshotState === 'live'
    ? '정상 수신 (최신)'
    : payload.snapshotState === 'stale-offline'
      ? '이전 관측값 (최신 미확인)'
      : '최초 서버 응답 미수신';

  const localPhase = payload.localStatus.phase === 'unknown'
    ? '미확인'
    : DATA_PHASE_LABELS[payload.localStatus.phase];
  const kisPhase = payload.kisConnection.phase === 'unknown'
    ? '미확인'
    : DATA_PHASE_LABELS[payload.kisConnection.phase];
  const rtPhase = payload.realtime.phase === 'unknown'
    ? '미확인'
    : REALTIME_PHASE_LABELS[payload.realtime.phase];
  const rtGate = payload.realtime.ordersAllowed === null
    ? '신선도·허용 미확인'
    : payload.realtime.ordersAllowed
      ? '실시간 입력 준비'
      : '실시간 입력 차단';

  const riskLine = payload.risk.halted === null
    ? '- 공통 위험 제어: 미확인'
    : `- 공통 위험 제어: ${payload.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'} · 1회 ${won(payload.risk.maxOrder ?? 0)}원 · 종목별 ${won(payload.risk.maxPosition ?? 0)}원 · 일일 손실 한도 ${won(payload.risk.dailyLoss ?? 0)}원 (DEMO 손실 ${payload.risk.demoDailyLossPct !== null ? `${payload.risk.demoDailyLossPct}%` : '미설정'})`;

  const demoLine = payload.accounts.demo
    ? `- DEMO 계좌: 총 평가자산 ${formatMoney(payload.accounts.demo.total)} · 현금 ${won(payload.accounts.demo.cash)}원 (예약 제외 가용 ${won(payload.accounts.demo.availableCash)}원) · 보유 ${payload.accounts.demo.holdingsCount}종목 · 미체결 ${payload.accounts.demo.pendingOrdersCount}건`
    : '- DEMO 계좌: 미확인';

  const kisFreshnessNote = payload.accounts.kis && !payload.accounts.kis.isCurrent
    ? ` [이전 전체 성공값 · 최신 아님, 기준 ${payload.accounts.kis.lastSuccessAtKst}]`
    : '';
  const kisCashLabel = payload.accounts.kis
    ? payload.accounts.kis.cashSource === 'settlement' && payload.accounts.kis.settlementCash !== null
      ? `D+2 정산예정금 ${won(payload.accounts.kis.settlementCash)}원 (예수금 D+0 ${won(payload.accounts.kis.depositCash)}원 · 주문가용 ${won(payload.accounts.kis.tradableCash)}원)`
      : `예수금(D+0) ${won(payload.accounts.kis.cash)}원`
    : '';
  const kisLine = payload.accounts.kis
    ? `- KIS 모의 계좌${kisFreshnessNote}: 화면 합계 ${formatMoney(payload.accounts.kis.screenTotal)} · API 총평가 참고 ${won(payload.accounts.kis.apiTotalEquity)}원 · ${kisCashLabel} · 보유 ${payload.accounts.kis.holdingsCount}종목 · ${payload.accounts.kis.ordersKnown ? `미체결 ${payload.accounts.kis.pendingOrdersCount}건` : '미체결 미확인'} · 불명·전송 중 ${payload.accounts.kis.unresolvedCount !== null ? `${payload.accounts.kis.unresolvedCount}건` : '미확인'}`
    : payload.available
      ? '- KIS 모의 계좌: 잔고 조회 전'
      : '- KIS 모의 계좌: 미확인';

  const stratLine = payload.strategies.demoTotal === null
    ? '- 전략·자동매매: 미확인'
    : `- 전략·자동매매: DEMO 활성 ${payload.strategies.demoActive}/${payload.strategies.demoTotal} · KIS 활성 ${payload.strategies.kisActive}/${payload.strategies.kisTotal} · 최근 차단 ${payload.strategies.blockedLatestCount}건 · 불명 ${payload.strategies.unknownLatestCount}건`;

  const alertLine = payload.alerts.importantUniqueCount === null
    ? '- 알림·복기: 미확인'
    : `- 알림·복기: 중요 경보 고유 ${payload.alerts.importantUniqueCount}종 (전체 ${payload.alerts.importantTotalCount}건 · 오류 ${payload.alerts.errorCount} · 경고 ${payload.alerts.warningCount}) · 미읽음 ${payload.alerts.unreadCount}건 · 매매일지 ${payload.workspace.journalCount ?? 0}건`;

  const radarLine = payload.actionRadar.urgent === null
    ? '- 액션 레이더: 미확인'
    : `- 액션 레이더: 긴급 ${payload.actionRadar.urgent}건 · 주의 ${payload.actionRadar.warn}건 · 안내 ${payload.actionRadar.info}건 · 정상 ${payload.actionRadar.ok}건`;

  const rtCodeLabel = payload.realtime.phase === 'unknown'
    ? '미확인'
    : (payload.realtime.code ?? '없음');

  return [
    '# GON Stock 대시보드 통합 관제 진단 요약',
    `- 스냅샷 상태: ${snapshotLabel}`,
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    `- 연결 상태: 로컬 ${localPhase} (성공 ${payload.localStatus.lastSuccessAtKst}) · KIS ${kisPhase} (성공 ${payload.kisConnection.lastSuccessAtKst})`,
    `- 실시간 입력: ${rtPhase} · 종목 ${rtCodeLabel} · ${rtGate}`,
    riskLine,
    demoLine,
    kisLine,
    stratLine,
    alertLine,
    radarLine,
    '- 보안 경계: 비밀값·토큰·계좌번호·주문번호(brokerId·requestId)·자유 오류 텍스트 0바이트 포함',
  ].join('\n');
}

/** 대시보드 주 환경 식별자 (`kis` 기본, 사용자 클릭 시 `demo` 전환). */
export type DashboardPrimaryEnv = 'kis' | 'demo';

/** 계좌 금액 3상태 분류 (`confirmed`: 확정 수치·실제 0원 포함, `unconfirmed`: 미확인, `unpriced`: 평가 불가). */
export type AccountMoneyKind = 'confirmed' | 'unconfirmed' | 'unpriced';

/** 계좌 금액 3상태 표시 모델. */
export interface AccountMoneyDisplay {
  kind: AccountMoneyKind;
  text: string;
  tone: '' | 'up' | 'down';
}

/**
 * 계좌 금액을 `'0원'`(확인된 실제 0원) / `'미확인'`(미조회·오프라인) / `'평가 불가'`(현재가 누락)
 * 3상태로 엄격히 분리해 표시 모델로 변환한다.
 *
 * 전제: `hasSnapshot === true`이고 `value == null`(또는 비유한수)인 경우(현재가 누락 등 평가 불가 전용)만
 * `'평가 불가'`로 매핑하며, 미조회·오프라인 필드는 반드시 `hasSnapshot: false`로 전달해야 한다.
 * 한국 주식 표준 색상(상승 빨강 `+`, 하락 파랑 `−`, 보합 중립)을 일관 적용한다.
 */
export function formatAccountMoneyState(
  hasSnapshot: boolean,
  value: number | null | undefined,
  options: { unconfirmedLabel?: string; signed?: boolean } = {},
): AccountMoneyDisplay {
  const unconfirmedLabel = options.unconfirmedLabel ?? '미확인';
  if (!hasSnapshot) {
    return { kind: 'unconfirmed', text: unconfirmedLabel, tone: '' };
  }
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { kind: 'unpriced', text: '평가 불가', tone: '' };
  }
  if (options.signed) {
    const rounded = Math.round(value);
    if (rounded > 0) return { kind: 'confirmed', text: `+${won(rounded)}원`, tone: 'up' };
    if (rounded < 0) return { kind: 'confirmed', text: `−${won(Math.abs(rounded))}원`, tone: 'down' };
    return { kind: 'confirmed', text: '0원', tone: '' };
  }
  return { kind: 'confirmed', text: `${won(value)}원`, tone: '' };
}

/** 보유 상위 요약 행 모델. */
export interface TopHoldingRow {
  code: string;
  name: string;
  qty: number;
  value: number | null;
  profit: number | null;
  returnRateText: string;
  returnTone: '' | 'up' | 'down';
  weight: number | null;
}

/**
 * 포트폴리오 보유종목에서 평가액이 큰 순으로 상위 `limit`건을 원본 무변이로 추출한다.
 * 현재가가 누락된 종목은 가짜 0원으로 대체하지 않고 평가 불가 상태로 뒤쪽에 배치한다.
 */
export function selectTopHoldings(
  portfolio: PortfolioValuation | null,
  limit = 3,
): { rows: TopHoldingRow[]; totalCount: number } {
  if (!portfolio || portfolio.positions.length === 0) {
    return { rows: [], totalCount: 0 };
  }
  const sorted = [...portfolio.positions].sort((a, b) => {
    if (a.value === null && b.value === null) return b.qty - a.qty;
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    return b.value - a.value;
  });
  const rows = sorted.slice(0, Math.max(0, limit)).map(pos => {
    const cost = pos.average * pos.qty;
    let returnRateText = '평가 불가';
    let returnTone: '' | 'up' | 'down' = '';
    if (pos.profit !== null && Number.isFinite(cost) && cost > 0) {
      const rawPct = (pos.profit / cost) * 100;
      if (Number.isFinite(rawPct)) {
        const normalized = Math.abs(rawPct) < 0.005 ? 0 : rawPct;
        if (normalized > 0) {
          returnRateText = `+${normalized.toFixed(2)}%`;
          returnTone = 'up';
        } else if (normalized < 0) {
          returnRateText = `−${Math.abs(normalized).toFixed(2)}%`;
          returnTone = 'down';
        } else {
          returnRateText = '0.00%';
        }
      }
    }
    return {
      code: pos.code,
      name: pos.name,
      qty: pos.qty,
      value: pos.value,
      profit: pos.profit,
      returnRateText,
      returnTone,
      weight: pos.weight,
    };
  });
  return { rows, totalCount: portfolio.positions.length };
}

/** `GET /api/morning` 읽기 전용 응답 요약 타입. */
export interface MorningSummaryResponse {
  run?: { armed: boolean; buyId: string | null; subscriptions: number; phase: string; session: string | null };
  approval?: MorningApprovalState;
  report: MorningReport | null;
  closeWarning?: MorningCloseWarning | null;
}

/** 홈 화면 장전 운용 계획 1줄 요약 결과. */
export interface MorningPlanOneLine {
  status: 'offline' | 'loading' | 'error' | 'empty' | 'blocked' | 'close-warning' | 'pending-approval' | 'needs-resume' | 'ready';
  badgeLabel: string;
  summaryText: string;
  tone: HudTone;
  promoteToTodo: boolean;
  todoSeverity: RadarSeverity;
  todoTitle: string;
  todoDetail: string;
  to: '/portfolio?environment=kis-paper';
  linkLabel: string;
}

/** 장전 승인 마감 임박 판정 기준(30분). */
export const MORNING_CUTOFF_IMMINENT_MS = 30 * 60 * 1000;

/**
 * `GET /api/morning` 응답으로부터 홈 화면 장전 운용 계획 1줄 요약과
 * `오늘 할 일` 상위 승격 여부(차단 사유·장후 마감 필요·마감 임박)를 계산한다.
 */
export function summarizeMorningPlan(input: {
  available: boolean;
  loaded: boolean;
  loadError: boolean;
  view: MorningSummaryResponse;
  validServerNow: number | null;
}): MorningPlanOneLine {
  const to = '/portfolio?environment=kis-paper' as const;
  const linkLabel = '계획 검토';

  if (!input.available) {
    return {
      status: 'offline',
      badgeLabel: '미확인',
      summaryText: '로컬 서버 확인 전 장전 운용 계획을 읽을 수 없습니다.',
      tone: 'neutral',
      promoteToTodo: false,
      todoSeverity: 'info',
      todoTitle: '',
      todoDetail: '',
      to,
      linkLabel,
    };
  }
  if (input.loadError) {
    return {
      status: 'error',
      badgeLabel: '미확인',
      summaryText: '장전 운용 계획 상태를 확인하지 못했습니다.',
      tone: 'warn',
      promoteToTodo: false,
      todoSeverity: 'info',
      todoTitle: '',
      todoDetail: '',
      to,
      linkLabel,
    };
  }
  if (!input.loaded) {
    return {
      status: 'loading',
      badgeLabel: '확인 중',
      summaryText: '오늘의 장전 운용 계획을 확인하고 있습니다.',
      tone: 'neutral',
      promoteToTodo: false,
      todoSeverity: 'info',
      todoTitle: '',
      todoDetail: '',
      to,
      linkLabel,
    };
  }

  const report = input.view.report;
  if (!report) {
    return {
      status: 'empty',
      badgeLabel: '계획 없음',
      summaryText: '저장된 오늘의 장전 운용 계획이 없습니다.',
      tone: 'neutral',
      promoteToTodo: false,
      todoSeverity: 'info',
      todoTitle: '',
      todoDetail: '',
      to,
      linkLabel,
    };
  }

  const closeWarning = input.view.closeWarning ?? null;
  if (closeWarning?.missing) {
    const detail = closeWarning.reasons[0]
      ?? (closeWarning.canClose ? '장후 마감이 필요합니다.' : '수동 마감 불가 사유를 확인하세요.');
    return {
      status: 'close-warning',
      badgeLabel: closeWarning.canClose ? '마감 필요' : '마감 차단',
      summaryText: detail,
      tone: 'warn',
      promoteToTodo: true,
      todoSeverity: 'warn',
      todoTitle: closeWarning.canClose ? '장후 마감 확인 필요' : '장후 마감 차단 사유 확인',
      todoDetail: detail,
      to,
      linkLabel,
    };
  }

  const reportBlock = reportApprovalBlocked(report);
  const approvalBlocked = input.view.approval ? !input.view.approval.allowed : reportBlock.blocked;
  const approvalBlockReasons = input.view.approval ? input.view.approval.reasons : reportBlock.reasons;
  const needsResume = Boolean(report.approvedAt && input.view.run && input.view.run.buyId !== report.id);

  if (approvalBlocked && approvalBlockReasons.length > 0 && (!report.approvedAt || needsResume)) {
    const reason = approvalBlockReasons[0];
    return {
      status: 'blocked',
      badgeLabel: needsResume ? '재개 차단' : '승인 차단',
      summaryText: reason,
      tone: 'danger',
      promoteToTodo: true,
      todoSeverity: 'warn',
      todoTitle: needsResume ? '장전 계획 감시 재개 차단' : '장전 운용 계획 승인 차단',
      todoDetail: reason,
      to,
      linkLabel,
    };
  }

  if (!report.approvedAt) {
    const cutoffMs = parseIsoMs(report.cutoff);
    const remainingMs = cutoffMs !== null && input.validServerNow !== null ? cutoffMs - input.validServerNow : null;
    const cutoffImminent = remainingMs !== null && remainingMs > 0 && remainingMs <= MORNING_CUTOFF_IMMINENT_MS;
    const candidateCount = report.candidates.length;
    const summaryText = cutoffImminent
      ? `승인 마감 임박 (${formatDurationKorean(remainingMs)} 남음) · 후보 ${candidateCount}종목 검토`
      : `승인 대기 · 후보 ${candidateCount}종목 (포트폴리오에서 검토·승인)`;
    return {
      status: 'pending-approval',
      badgeLabel: cutoffImminent ? '마감 임박 · 승인 대기' : '승인 대기',
      summaryText,
      tone: cutoffImminent ? 'warn' : 'neutral',
      promoteToTodo: cutoffImminent,
      todoSeverity: cutoffImminent ? 'warn' : 'info',
      todoTitle: '장전 운용 계획 승인 마감 임박',
      todoDetail: summaryText,
      to,
      linkLabel,
    };
  }

  if (needsResume) {
    const detail = '승인된 오늘 계획의 실시간 감시가 정지되어 있습니다.';
    return {
      status: 'needs-resume',
      badgeLabel: '감시 재개 필요',
      summaryText: detail,
      tone: 'warn',
      promoteToTodo: true,
      todoSeverity: 'warn',
      todoTitle: '승인된 장전 계획 감시 재개 필요',
      todoDetail: detail,
      to,
      linkLabel,
    };
  }

  return {
    status: 'ready',
    badgeLabel: '준비 완료',
    summaryText: `${report.day} 운용 계획 승인 완료 · 후보 ${report.candidates.length}종목`,
    tone: 'ok',
    promoteToTodo: false,
    todoSeverity: 'ok',
    todoTitle: '',
    todoDetail: '',
    to,
    linkLabel,
  };
}

/** 중복 제거된 `오늘 할 일` 단일 스트림 항목. */
export interface TodayTodoItem {
  id: string;
  kind: 'alert' | 'radar' | 'morning' | 'ok';
  severity: RadarSeverity;
  severityLabel: string;
  envLabel: string;
  title: string;
  detail: string;
  to: string;
  linkLabel: string;
  alertCount?: number;
  alertTime?: string;
}

/** `오늘 할 일` 통합 스트림 집계 결과. */
export interface TodayTodoResult {
  items: TodayTodoItem[];
  visibleAlertCount: number;
  /** 3건 절단으로 화면에 표시되지 못한 중요 알림(`kind === 'alert'`) 건수. */
  overflowAlertCount: number;
  /** 3건 절단으로 화면에 표시되지 못한 알림 외 긴급 레이더(`kind !== 'alert' && severity === 'urgent'`) 건수. */
  overflowRadarUrgentCount: number;
  /** 3건 절단된 항목 중 긴급(`severity === 'urgent'`) 항목의 총 건수(`overflowTotalCount`의 부분집합). */
  overflowUrgentCount: number;
  /** 3건 절단으로 화면에 표시되지 못한 전체 항목 건수. */
  overflowTotalCount: number;
  urgentCount: number;
  warnCount: number;
}

/**
 * 중요 알림 + 액션 레이더 + 장전 운용 계획 승격 항목을 원인 기준으로 중복 제거해
 * 상위 최대 `maxItems`(기본 3건)의 단일 `오늘 할 일` 스트림으로 통합한다.
 */
export function buildTodayTodoItems(input: {
  available: boolean;
  radarItems: readonly ActionRadarItem[];
  dedupedAlerts: readonly DedupedImportantAlert[];
  morningPlan?: MorningPlanOneLine | null;
  maxItems?: number;
}): TodayTodoResult {
  const maxItems = input.maxItems ?? 3;
  const candidates: Array<TodayTodoItem & { rank: number; order: number }> = [];
  let seq = 0;

  const isHaltAlert = (a: DedupedImportantAlert) =>
    a.event.target === 'risk' && a.event.title.includes('긴급정지');
  const hasRiskHaltedRadar = input.radarItems.some(i => i.id === 'risk-halted');
  const hasHaltAlert = input.dedupedAlerts.some(isHaltAlert);
  const hasKisSettingsAlert = input.dedupedAlerts.some(
    a => a.event.environment === 'kis-paper' && a.event.target === 'settings',
  );

  // 1) 긴급(urgent) 레이더 항목 (공통·KIS 실전 안전 불변식 우선; DEMO 연습 일일 손실은 실제 경보 뒤 배치)
  for (const item of input.radarItems) {
    if (item.severity !== 'urgent' && item.id !== 'offline-local') continue;
    if (item.id === 'risk-halted' && hasHaltAlert) continue;
    if (item.id === 'demo-daily-loss') continue;
    candidates.push({
      id: `radar:${item.id}`,
      kind: 'radar',
      severity: item.severity,
      severityLabel: item.severityLabel,
      envLabel: item.envLabel,
      title: item.title,
      detail: item.detail,
      to: item.to,
      linkLabel: item.linkLabel,
      rank: 0,
      order: seq++,
    });
  }

  // 2) 오류(error) 중요 알림 + 긴급정지 발동 중 매칭된 경고 알림(rank 0 승격으로 3건 절단 소실 차단)
  for (const alert of input.dedupedAlerts) {
    const elevatedHalt = hasRiskHaltedRadar && isHaltAlert(alert);
    if (alert.event.level !== 'error' && !elevatedHalt) continue;
    candidates.push({
      id: `alert:${alert.key}`,
      kind: 'alert',
      severity: 'urgent',
      severityLabel: alert.levelLabel,
      envLabel: alert.envLabel,
      title: alert.event.title,
      detail: alert.event.detail,
      to: alert.targetPath,
      linkLabel: `${alert.event.title} · 원인 화면`,
      alertCount: alert.count,
      alertTime: alert.event.time,
      rank: elevatedHalt ? 0 : 1,
      order: seq++,
    });
  }

  // 3) 장전 운용 계획 승격 항목 (마감 임박·승인 차단·장후 마감 필요)
  if (input.morningPlan?.promoteToTodo) {
    candidates.push({
      id: `morning:${input.morningPlan.status}`,
      kind: 'morning',
      severity: input.morningPlan.todoSeverity,
      severityLabel: input.morningPlan.todoSeverity === 'urgent' ? '긴급' : '주의',
      envLabel: '장전 계획',
      title: input.morningPlan.todoTitle,
      detail: input.morningPlan.todoDetail,
      to: input.morningPlan.to,
      linkLabel: input.morningPlan.linkLabel,
      rank: 2,
      order: seq++,
    });
  }

  // 4) 경고(warning) 중요 알림 (이미 긴급정지 rank 0으로 승격된 알림 제외, 반복 ×N 압축·원인 화면 링크 보존)
  for (const alert of input.dedupedAlerts) {
    if (alert.event.level === 'error') continue;
    if (hasRiskHaltedRadar && isHaltAlert(alert)) continue;
    candidates.push({
      id: `alert:${alert.key}`,
      kind: 'alert',
      severity: 'warn',
      severityLabel: alert.levelLabel,
      envLabel: alert.envLabel,
      title: alert.event.title,
      detail: alert.event.detail,
      to: alert.targetPath,
      linkLabel: `${alert.event.title} · 원인 화면`,
      alertCount: alert.count,
      alertTime: alert.event.time,
      rank: 3,
      order: seq++,
    });
  }

  // 5) DEMO 연습 일일 손실 및 주의(warn)·안내(info) 레이더 항목 (중복 경보 메타 요약 `important-alerts` 제거)
  for (const item of input.radarItems) {
    if (item.id === 'offline-local') continue;
    if (item.severity === 'ok') continue;
    if (item.severity === 'urgent' && item.id !== 'demo-daily-loss') continue;
    if (item.id === 'important-alerts') continue;
    if (item.id === 'kis-balance-check' && hasKisSettingsAlert) continue;
    candidates.push({
      id: `radar:${item.id}`,
      kind: 'radar',
      severity: item.severity,
      severityLabel: item.severityLabel,
      envLabel: item.envLabel,
      title: item.title,
      detail: item.detail,
      to: item.to,
      linkLabel: item.linkLabel,
      rank: item.severity === 'info' ? 5 : 4,
      order: seq++,
    });
  }

  candidates.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
  const selected = candidates.slice(0, Math.max(1, maxItems));
  const truncated = candidates.slice(selected.length);

  // 온라인 정상이고 처리할 긴급·주의·안내 항목이 없을 때만 단일 정상 안내
  if (selected.length === 0 && input.available) {
    selected.push({
      id: 'ok:all-clear',
      kind: 'ok',
      severity: 'ok',
      severityLabel: '정상',
      envLabel: '공통',
      title: '긴급 차단·중요 경보 없음',
      detail: '긴급정지 꺼짐 · KIS 잔고·주문 60초 대조 정상 · 미확정 주문 0건입니다.',
      to: '/trade',
      linkLabel: '트레이딩 열기',
      rank: 6,
      order: 0,
    });
  }

  const items: TodayTodoItem[] = selected.map(({ rank: _rank, order: _order, ...rest }) => rest);
  const visibleAlertCount = items.filter(i => i.kind === 'alert').length;
  const overflowAlertCount = truncated.filter(i => i.kind === 'alert').length;
  const overflowRadarUrgentCount = truncated.filter(i => i.kind !== 'alert' && i.severity === 'urgent').length;
  const overflowUrgentCount = truncated.filter(i => i.severity === 'urgent').length;
  const overflowTotalCount = truncated.length;
  const urgentCount = candidates.filter(i => i.severity === 'urgent').length;
  const warnCount = candidates.filter(i => i.severity === 'warn').length;

  return {
    items,
    visibleAlertCount,
    overflowAlertCount,
    overflowRadarUrgentCount,
    overflowUrgentCount,
    overflowTotalCount,
    urgentCount,
    warnCount,
  };
}

/**
 * `buildTodayTodoItems` 절단 항목 요약을 이중계산·누락 없이 단일 문구로 생성한다.
 * - 경보(`overflowAlertCount`), 비-알림 긴급 레이더(`overflowRadarUrgentCount`),
 *   잔여 주의/안내 항목(`overflowOtherCount`)을 비중복 분리 표기한다.
 */
export function formatTodayTodoOverflowSummary(
  todo: Pick<
    TodayTodoResult,
    'overflowAlertCount' | 'overflowRadarUrgentCount' | 'overflowUrgentCount' | 'overflowTotalCount'
  >,
): string {
  const overflowOtherCount = Math.max(
    0,
    todo.overflowTotalCount - todo.overflowAlertCount - todo.overflowRadarUrgentCount,
  );
  const parts: string[] = [];

  if (todo.overflowAlertCount > 0) {
    if (todo.overflowRadarUrgentCount === 0 && todo.overflowUrgentCount > 0) {
      parts.push(`${todo.overflowAlertCount}종 경보(긴급 ${todo.overflowUrgentCount}건 포함)`);
    } else {
      parts.push(`${todo.overflowAlertCount}종 경보`);
    }
  }

  if (todo.overflowRadarUrgentCount > 0) {
    parts.push(`긴급 조치 ${todo.overflowRadarUrgentCount}건`);
  }

  if (overflowOtherCount > 0) {
    parts.push(`기타 주의 ${overflowOtherCount}건`);
  }

  if (parts.length === 0) return '';
  return `외 ${parts.join(' · ')} 더 있음`;
}

export {
  buildAccountAllocationBar,
  buildDemoBaselineSummary,
  buildMasterWatchlistLookup,
  buildPerformanceMiniCurve,
  buildWatchlistSparkline,
  computeKisPendingBuyReserved,
  isMasterSnapshotReady,
  resolveMasterWatchlistEntries,
  type AccountAllocationBarModel,
  type AccountAllocationSegment,
  type AllocationBarSegmentKey,
  type AllocationUnavailableReason,
  type AvgLineClamp,
  type BuildAccountAllocationBarInput,
  type BuildWatchlistSparklineOptions,
  type DemoBaselineSummary,
  type MasterMarketBadge,
  type MasterWatchlistMeta,
  type PerformanceMiniCurveModel,
  type PerformanceMiniPoint,
  type ResolvedMasterWatchlistEntry,
  type SparklinePoint,
  type WatchlistSparklineModel,
} from './dashboard-visual-helpers.ts';
