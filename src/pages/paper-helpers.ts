import { z } from 'zod';
import {
  won,
  type BrokerOrder,
  type ConnectionState,
  type Instrument,
  type KisBar,
  type KisQuote,
  type PaperOrder,
  type PaperRiskSnapshot,
  type Risk,
} from '../../shared/model.ts';
import type { RealtimeStatus } from '../../shared/realtime.ts';
import type { PaperAutopilotSnapshot } from '../../shared/paper-autopilot.ts';
import { resolveConfirmedKrxHours } from '../../shared/krx-calendar.ts';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 4자리 연도(`9999-12-31 23:59:59.999 KST`) 불변식을 보장하는 `serverNow` 상한 epoch ms. */
export const MAX_VALID_SERVER_NOW_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999) - KST_OFFSET_MS;

/** 온디맨드 감사 타임라인 화면 표시 상한(최신 N건). */
export const PAPER_AUDIT_MAX_ROWS = 20;

/** 원장 페이지네이션 기본 페이지 크기. */
export const PAPER_LEDGER_PAGE_SIZE = 20;

/**
 * CSV 수식 인젝션 선행 문자 및 제어문자 패턴.
 * 일반·전각 공백, 줄/단락 구분자(\u2028, \u2029), BOM(\uFEFF), zero-width(\u200B, \u2060) 뒤의
 * ASCII 수식 접두(= + - @), 전각 수식 접두(＝ ＋ － ＠), 탭·개행·ASCII 제어문자(\u0000-\u001F, \u007F)를 모두 방어한다.
 */
const CSV_DANGEROUS_PATTERN =
  /^[ \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF\u200B\u2060]*(?:[=+\-@\uFF1D\uFF0B\uFF0D\uFF20\u0000-\u001F\u007F])/;

/** 주문 상태 한국어 라벨. */
export const PAPER_ORDER_STATUS_LABELS: Record<PaperOrder['status'], string> = {
  sending: '전송 중',
  accepted: '접수',
  unknown: '응답 불명',
  rejected: '거부',
  partial: '부분체결',
  filled: '체결',
  cancelled: '취소',
};

/** 실시간 WebSocket 단계 한국어 라벨. */
export const PAPER_REALTIME_PHASE_LABELS: Record<RealtimeStatus['phase'], string> = {
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: 'REST 대조 필요',
  ready: 'REST 대조 완료',
  disconnected: '수신 중단',
  error: '오류',
};

/** 감사 이력 액션 한국어 라벨. */
const PAPER_AUDIT_ACTION_LABELS: Record<string, string> = {
  sending: '주문 전송 시작',
  response: '주문 응답 기록',
  reconcile: 'KIS 원장 대조',
  reconcile_contradiction: '종결 주문 사후 모순 경보',
  'buy-halt-clear': '체결 모순 매수 잠금 해제',
  'owner-reanchor': '포지션 소유자 실잔고 재정렬',
  foreign_order: '외부 주문 감지 경보',
  'foreign-order-acknowledge': '외부 주문 개별 확인 해제',
  restart: '서버 재시작 감지',
  'recovery-inspect': '불명 복구 후보 조회',
  'recovery-confirm': '불명 복구 연결 확정',
  'cancel-attempt': '한정 잔량 취소 시도',
  'cancel-response': '한정 잔량 취소 응답',
};

/** 감사 행위자 한국어 라벨. */
const PAPER_AUDIT_ACTOR_LABELS: Record<string, string> = {
  system: '시스템',
  'local-user': '로컬 사용자',
};

/**
 * `useWorkbench().serverNow`에서 유효한 양수 유한 epoch ms만 추출한다.
 * 기기 시계 폴백을 절대 수행하지 않으며, ECMA Date + KST 오프셋 상한 초과값도 차단한다.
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

/** ISO 타임스탬프를 안전하게 파싱해 ECMA+KST 범위 내 epoch ms 또는 null을 반환한다. */
export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms + KST_OFFSET_MS) <= 8.64e15 ? ms : null;
}

/** 유효한 `serverNow`를 한국시간(Asia/Seoul) 로캘 문자열로, 무효 시 `'기준 시각 미확인'`으로 변환한다. */
export function formatServerNowKst(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return '기준 시각 미확인';
  return new Date(safeNow).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** 유효한 `serverNow`를 진단 파일명용 KST `YYYYMMDD-HHmmss`로, 무효 시 `'undated'`로 변환한다. */
export function formatServerFileStamp(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return 'undated';
  const iso = new Date(safeNow + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** ISO 타임스탬프를 한국시간(Asia/Seoul) 날짜·시각 문자열로 변환한다. */
export function formatIsoKst(value: string | null | undefined, fallback = '미확인'): string {
  const ms = parseIsoMs(value);
  if (ms === null) return fallback;
  return new Date(ms).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** ISO 타임스탬프를 한국시간(Asia/Seoul) 시각 문자열로 변환한다. */
export function formatIsoTimeKst(value: string | null | undefined, fallback = '미확인'): string {
  const ms = parseIsoMs(value);
  if (ms === null) return fallback;
  return new Date(ms).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** `YYYYMMDD` 날짜 문자열을 `YYYY-MM-DD`로 포맷한다. */
export function formatTradeDate(date: string | null | undefined): string {
  if (!date || typeof date !== 'string') return '미확인';
  return /^\d{8}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : date;
}

/** 밀리초 경과/잔여 시간을 한국어 시·분·초 문구로 변환한다. */
export function formatDurationKorean(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '경과 미확인';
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

/** 손익/차이 금액을 `-0원` 없이 부호·톤과 함께 포맷한다. */
export function formatSignedWon(value: number | null | undefined): { text: string; tone: '' | 'up' | 'down' } {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { text: '평가 불가', tone: '' };
  }
  const rounded = Math.round(value);
  if (rounded > 0) return { text: `+${won(rounded)}원`, tone: 'up' };
  if (rounded < 0) return { text: `${won(rounded)}원`, tone: 'down' };
  return { text: '0원', tone: '' };
}

/** 비율(%)을 `-0.00%` 없이 부호·톤과 함께 포맷한다. */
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

/** 시세 호가·가격제한폭 분석 결과. */
export interface QuoteMetrics {
  hasValidBand: boolean;
  hasValidTick: boolean;
  upperText: string;
  lowerText: string;
  tickText: string;
  bandPct: number | null;
  upperRoom: { text: string; tone: '' | 'up' | 'down' } | null;
  lowerRoom: { text: string; tone: '' | 'up' | 'down' } | null;
  volumeText: string;
  sectorText: string;
  tradeStateLabel: string;
  tradeStateTone: 'ok' | 'warn' | 'danger' | 'neutral';
}

/**
 * KIS 시세 응답의 상·하한가, 가격제한폭 위치 게이지, 호가단위, 거래량, 업종·거래 상태를 안전하게 계산한다.
 * 목 응답에서 `upper`/`lower`/`tickSize`가 누락·비유한·역전(`upper <= lower`)되어도 `NaN` 없이 방어한다.
 */
export function analyzeQuoteMetrics(quote: KisQuote): QuoteMetrics {
  const hasPrice = typeof quote.price === 'number' && Number.isFinite(quote.price) && quote.price > 0;
  const hasUpper = typeof quote.upper === 'number' && Number.isFinite(quote.upper) && quote.upper > 0;
  const hasLower = typeof quote.lower === 'number' && Number.isFinite(quote.lower) && quote.lower > 0;
  const hasValidBand = hasPrice && hasUpper && hasLower && quote.upper > quote.lower;
  const hasValidTick = typeof quote.tickSize === 'number' && Number.isFinite(quote.tickSize) && quote.tickSize > 0;

  const bandPct = hasValidBand
    ? Math.min(100, Math.max(0, Math.round(((quote.price - quote.lower) / (quote.upper - quote.lower)) * 100)))
    : null;
  const upperRoom = hasValidBand ? formatSignedPct(((quote.upper - quote.price) / quote.price) * 100) : null;
  const lowerRoom = hasValidBand ? formatSignedPct(((quote.lower - quote.price) / quote.price) * 100) : null;
  const volumeText = typeof quote.volume === 'number' && Number.isFinite(quote.volume) && quote.volume >= 0
    ? `${won(quote.volume)}주`
    : '미제공';
  const sectorText = typeof quote.sector === 'string' && quote.sector.trim() ? quote.sector.trim() : '미제공';

  let tradeStateLabel = '정리매매 미제공';
  let tradeStateTone: QuoteMetrics['tradeStateTone'] = 'neutral';
  if (quote.stopped) {
    tradeStateLabel = '거래정지';
    tradeStateTone = 'danger';
  } else if (quote.liquidation === true) {
    tradeStateLabel = '정리매매 주의';
    tradeStateTone = 'warn';
  } else if (quote.liquidation === false) {
    tradeStateLabel = '정상';
    tradeStateTone = 'ok';
  }

  return {
    hasValidBand,
    hasValidTick,
    upperText: hasUpper ? `${won(quote.upper)}원` : '미제공',
    lowerText: hasLower ? `${won(quote.lower)}원` : '미제공',
    tickText: hasValidTick ? `${won(quote.tickSize)}원` : '미제공',
    bandPct,
    upperRoom,
    lowerRoom,
    volumeText,
    sectorText,
    tradeStateLabel,
    tradeStateTone,
  };
}

/** 일봉 구간 선택 옵션. */
export type BarRange = 20 | 60 | 100;

/** 일봉 구간 추세 및 SMA 20/60 요약. */
export interface BarsTrendSummary {
  sliced: KisBar[];
  firstDate: string;
  lastDate: string;
  diff: { text: string; tone: '' | 'up' | 'down' };
  pct: { text: string; tone: '' | 'up' | 'down' };
  maxBar: KisBar;
  minBar: KisBar;
  sma20: { avg: number; disparity: { text: string; tone: '' | 'up' | 'down' } } | null;
  sma60: { avg: number; disparity: { text: string; tone: '' | 'up' | 'down' } } | null;
}

/** 수정 일봉 배열(`bars.length >= 2`)에 대해 20/60/100일 구간 수익률, 고저 종가, SMA 20/60을 계산한다. */
export function summarizeBarsTrend(allBars: readonly KisBar[], range: BarRange): BarsTrendSummary | null {
  if (allBars.length < 2) return null;
  const sliced = allBars.slice(-range);
  if (sliced.length < 2) return null;

  const firstClose = sliced[0].close;
  const lastClose = sliced[sliced.length - 1].close;
  const diff = formatSignedWon(lastClose - firstClose);
  const pct = firstClose > 0 && Number.isFinite(firstClose) && Number.isFinite(lastClose)
    ? formatSignedPct(((lastClose - firstClose) / firstClose) * 100)
    : { text: '계산 불가', tone: '' as const };

  let maxBar = sliced[0];
  let minBar = sliced[0];
  for (const bar of sliced) {
    if (bar.close > maxBar.close) maxBar = bar;
    if (bar.close < minBar.close) minBar = bar;
  }

  const latestClose = allBars[allBars.length - 1].close;
  const computeSma = (period: number) => {
    if (allBars.length < period) return null;
    const windowBars = allBars.slice(-period);
    const avg = windowBars.reduce((sum, bar) => sum + bar.close, 0) / period;
    if (!Number.isFinite(avg) || avg <= 0) return null;
    const disparity = formatSignedPct(((latestClose - avg) / avg) * 100);
    return { avg, disparity };
  };

  return {
    sliced,
    firstDate: formatTradeDate(sliced[0].date),
    lastDate: formatTradeDate(sliced[sliced.length - 1].date),
    diff,
    pct,
    maxBar,
    minBar,
    sma20: computeSma(20),
    sma60: computeSma(60),
  };
}

/** 호가 스텝퍼(-1호가 / 현재가 / +1호가)로 지정가를 계산하고 유효 가격제한폭 내로 보정한다. */
export function stepLimitPrice(
  currentPriceInput: string,
  quote: KisQuote | null,
  action: 'down' | 'current' | 'up',
): string | null {
  if (!quote) return null;
  const tick = quote.tickSize;
  if (typeof tick !== 'number' || !Number.isFinite(tick) || tick <= 0) return null;
  if (typeof quote.price !== 'number' || !Number.isFinite(quote.price) || quote.price <= 0) return null;

  let next: number;
  if (action === 'current') {
    next = Math.round(quote.price);
  } else {
    const parsed = Number(currentPriceInput);
    const base = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : Math.round(quote.price);
    next = base + (action === 'up' ? tick : -tick);
  }

  const hasValidBand = typeof quote.lower === 'number'
    && Number.isFinite(quote.lower)
    && quote.lower > 0
    && typeof quote.upper === 'number'
    && Number.isFinite(quote.upper)
    && quote.upper > quote.lower;

  if (hasValidBand) {
    next = Math.min(quote.upper, Math.max(quote.lower, next));
  }
  next = Math.min(10_000_000, Math.max(1, Math.round(next)));
  return String(next);
}

/** 수량 스텝퍼(-1 / +1 / 최대)로 `1..effectiveLimit` 범위 내 수량을 계산한다. */
export function stepOrderQty(
  currentQtyInput: string,
  effectiveLimit: number,
  action: 'down' | 'up' | 'max',
): string {
  const maxQty = Number.isFinite(effectiveLimit) && effectiveLimit >= 1 ? Math.floor(effectiveLimit) : 1;
  if (action === 'max') return String(maxQty);
  const parsed = Number(currentQtyInput);
  const current = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
  const next = action === 'up' ? current + 1 : current - 1;
  return String(Math.min(maxQty, Math.max(1, next)));
}

/** 종목 빠른 선택 칩 항목. */
export interface QuickSymbolChip {
  code: string;
  name: string;
  /** 종목명과 코드를 결합해 단독 종목명 텍스트 노드 충돌을 방지한 표시 문자열. */
  label: string;
  source: 'holding' | 'watchlist' | 'both';
  holdingQty?: number;
}

/** KIS 보유 종목과 관심종목에서 숫자 6자리 종목을 중복 제거해 빠른 선택 칩 목록을 생성한다. */
export function buildQuickSymbolChips(
  balance: ConnectionState['balance'] | undefined,
  watchlist: readonly string[],
  instruments: readonly Instrument[],
): QuickSymbolChip[] {
  const instrumentMap = new Map<string, string>();
  for (const inst of instruments) {
    if (/^\d{6}$/.test(inst.code) && inst.name) {
      instrumentMap.set(inst.code, inst.name);
    }
  }

  const map = new Map<string, QuickSymbolChip>();
  for (const pos of balance?.positions ?? []) {
    if (!/^\d{6}$/.test(pos.code) || !(pos.qty > 0)) continue;
    const name = (pos.name || instrumentMap.get(pos.code) || '').trim();
    map.set(pos.code, {
      code: pos.code,
      name,
      label: name ? `${name} · ${pos.code}` : pos.code,
      source: 'holding',
      holdingQty: pos.qty,
    });
  }

  for (const code of watchlist) {
    if (!/^\d{6}$/.test(code)) continue;
    const existing = map.get(code);
    if (existing) {
      existing.source = 'both';
      continue;
    }
    const name = (instrumentMap.get(code) ?? '').trim();
    map.set(code, {
      code,
      name,
      label: name ? `${name} · ${code}` : code,
      source: 'watchlist',
    });
  }

  return [...map.values()];
}

/** 선택 종목 KIS 보유·평가손익 요약. */
export interface SymbolHoldingSummary {
  code: string;
  name: string;
  /** 종목명과 코드를 결합한 단일 표시명(단독 텍스트 셀렉터 충돌 방지). */
  displayTitle: string;
  qty: number;
  sellableText: string;
  sellableInvalid: boolean;
  averageText: string;
  refPrice: number | null;
  refPriceSource: 'quote' | 'balance' | 'none';
  evalValueText: string;
  evalProfit: { text: string; tone: '' | 'up' | 'down' };
  returnRate: { text: string; tone: '' | 'up' | 'down' };
}

/** 현재 선택 종목의 KIS 보유 수량, 주문가능 수량(`0 <= sellable <= qty` 검증), 평단가, 평가손익을 요약한다. */
export function summarizeSymbolHolding(
  code: string,
  balance: ConnectionState['balance'] | undefined,
  quote: KisQuote | null,
): SymbolHoldingSummary | null {
  if (!balance || !/^\d{6}$/.test(code)) return null;
  const pos = balance.positions.find(p => p.code === code && p.qty > 0);
  if (!pos) return null;

  const sellableValid = pos.sellable !== undefined
    && Number.isFinite(pos.sellable)
    && pos.sellable >= 0
    && pos.sellable <= pos.qty;
  const sellableInvalid = pos.sellable !== undefined && !sellableValid;
  const sellableText = pos.sellable === undefined
    ? '미제공'
    : sellableValid
      ? `${pos.sellable.toLocaleString('ko-KR')}주`
      : '미확인';

  const quoteUsable = Boolean(
    quote && quote.code === code && typeof quote.price === 'number' && Number.isFinite(quote.price) && quote.price > 0,
  );
  const balancePriceUsable = pos.price !== null && Number.isFinite(pos.price) && pos.price > 0;
  const refPrice = quoteUsable ? quote!.price : balancePriceUsable ? pos.price! : null;
  const refPriceSource: SymbolHoldingSummary['refPriceSource'] = quoteUsable
    ? 'quote'
    : balancePriceUsable
      ? 'balance'
      : 'none';

  const evalValue = refPrice !== null ? refPrice * pos.qty : null;
  const evalProfit = evalValue !== null && Number.isFinite(pos.average)
    ? formatSignedWon(evalValue - pos.average * pos.qty)
    : { text: '평가 불가', tone: '' as const };
  const returnRate = refPrice !== null && Number.isFinite(pos.average) && pos.average > 0
    ? formatSignedPct(((refPrice - pos.average) / pos.average) * 100, '평가 불가')
    : { text: '평가 불가', tone: '' as const };

  const cleanName = (pos.name ?? '').trim();
  const displayTitle = cleanName ? `${cleanName} (${pos.code})` : pos.code;

  return {
    code: pos.code,
    name: cleanName,
    displayTitle,
    qty: pos.qty,
    sellableText,
    sellableInvalid,
    averageText: Number.isFinite(pos.average)
      ? `${pos.average.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}원`
      : '미확인',
    refPrice,
    refPriceSource,
    evalValueText: evalValue !== null ? `${won(evalValue)}원` : '평가 불가',
    evalProfit,
    returnRate,
  };
}

/** 기존 `orderBlocked` 11개 게이트 사유를 투명하게 설명한다(차단 조건 자체는 변경하지 않음). */
export interface BlockingGateInput {
  available: boolean;
  storageError: boolean;
  ledger: 'loading' | 'ready' | 'error';
  halted: boolean;
  hasPending: boolean;
  unknown: boolean;
  realtimeBlocked: boolean;
  realtimeMismatch: boolean;
  realtimeCode: string | null;
  checkedCode: string;
  overLimit: boolean;
  effectiveLimit: number;
  quote: KisQuote | null;
  code: string;
  busy: boolean;
}

/** 현재 활성화된 차단 게이트 사유 목록을 반환한다. */
export function describeBlockingGates(input: BlockingGateInput): string[] {
  const reasons: string[] = [];
  if (!input.available) reasons.push('로컬 서버 연결이 확인되지 않았습니다.');
  if (input.storageError) reasons.push('요청 보존 저장소를 확인할 수 없습니다.');
  if (input.ledger === 'loading') reasons.push('저장된 주문 원장을 조회하는 중입니다.');
  else if (input.ledger === 'error') reasons.push('저장된 주문 원장 조회에 실패했습니다.');
  if (input.halted) reasons.push('긴급정지가 켜져 있어 신규 주문이 차단됩니다.');
  if (input.hasPending) reasons.push('전송 결과 미확인 요청이 있어 새 주문을 차단합니다.');
  if (input.unknown) reasons.push('미확정(전송 중·응답 불명) 주문을 먼저 대조해야 합니다.');
  if (input.realtimeBlocked) {
    reasons.push(
      input.realtimeMismatch
        ? `실시간 수신 종목(${input.realtimeCode ?? '없음'})과 주문 대상(${input.checkedCode})이 다릅니다.`
        : '실시간 시세 신선도 또는 REST 대조가 완료되지 않았습니다.',
    );
  }
  if (input.overLimit) reasons.push(`입력 수량이 적용 한도(${input.effectiveLimit}주)를 초과했습니다.`);
  if (!input.quote || input.quote.code !== input.code) reasons.push('대상 종목의 KIS 현재가를 먼저 조회하세요.');
  else if (input.quote.stopped) reasons.push('거래정지 종목은 주문할 수 없습니다.');
  if (input.busy) reasons.push('다른 요청이 진행 중입니다.');
  return reasons;
}

/** 비차단 클라이언트 추정 사전 점검 항목. */
export interface PaperPreflightItem {
  id: 'band' | 'tick' | 'liquidation' | 'maxOrder' | 'maxPosition' | 'dailyLoss' | 'buyingOrSellable';
  label: string;
  severity: 'ok' | 'warn' | 'unknown';
  detail: string;
}

/** 비차단 클라이언트 추정 사전 점검 집계 결과. */
export interface PaperPreflightSummary {
  items: PaperPreflightItem[];
  warnCount: number;
  okCount: number;
  unknownCount: number;
}

/** 비차단 Pre-Flight 입력 매개변수(`server/paper.ts` 검증 규칙과 정합). */
export interface PaperPreflightInput {
  available: boolean;
  code: string;
  side: 'buy' | 'sell';
  priceInput: string;
  qtyInput: string;
  marketOrder: boolean;
  quote: KisQuote | null;
  risk: Risk;
  balance: ConnectionState['balance'] | undefined;
  paperRisk?: PaperRiskSnapshot;
  brokerOrders?: readonly BrokerOrder[];
  brokerOrdersChecked: boolean;
}

/**
 * `server/paper.ts` 검증 규칙에 맞춘 비차단 클라이언트 추정 Pre-Flight 점검 결과를 계산한다.
 * 이 결과는 참고용(`role="note"`)이며, 제출 버튼 활성 조건(`orderBlocked`)에 절대 개입하지 않는다.
 */
export function evaluatePaperPreflight(input: PaperPreflightInput): PaperPreflightSummary {
  const items: PaperPreflightItem[] = [];
  const quoteMatched = Boolean(input.quote && input.quote.code === input.code);
  const quote = quoteMatched ? input.quote : null;
  const metrics = quote ? analyzeQuoteMetrics(quote) : null;

  const numPrice = Number(input.priceInput);
  const numQty = Number(input.qtyInput);
  const validQty = Number.isSafeInteger(numQty) && numQty >= 1;
  const validLimitPrice = Number.isSafeInteger(numPrice) && numPrice > 0;
  const valuationPrice = input.marketOrder
    ? (quote && typeof quote.upper === 'number' && Number.isFinite(quote.upper) && quote.upper > 0 ? quote.upper : null)
    : (validLimitPrice ? numPrice : null);
  const orderAmount = valuationPrice !== null && validQty ? valuationPrice * numQty : null;

  // 1) 가격제한폭 (지정가)
  if (input.marketOrder) {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: quote ? (metrics?.hasValidBand ? 'ok' : 'unknown') : 'unknown',
      detail: quote
        ? (metrics?.hasValidBand
          ? `시장가 주문 · 상한가 ${won(quote.upper)}원 기준으로 한도를 검사합니다.`
          : '상·하한가 미제공 · 서버가 주문 시 상한가를 재확인합니다.')
        : '시세 조회 후 상·하한가 범위를 확인합니다.',
    });
  } else if (!quote || !metrics) {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: 'unknown',
      detail: '시세 조회 후 가격제한폭(하한가~상한가)을 점검합니다.',
    });
  } else if (!metrics.hasValidBand) {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: 'unknown',
      detail: '상·하한가 정보 미제공으로 가격제한폭을 계산할 수 없습니다.',
    });
  } else if (!validLimitPrice) {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: 'warn',
      detail: '유효한 정수 지정가를 입력하세요.',
    });
  } else if (numPrice < quote.lower || numPrice > quote.upper) {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: 'warn',
      detail: `지정가 ${won(numPrice)}원이 가격제한폭(${won(quote.lower)}~${won(quote.upper)}원)을 벗어났습니다.`,
    });
  } else {
    items.push({
      id: 'band',
      label: '가격제한폭',
      severity: 'ok',
      detail: `지정가가 하한가~상한가(${won(quote.lower)}~${won(quote.upper)}원) 범위 안에 있습니다.`,
    });
  }

  // 2) 호가단위 (지정가)
  if (input.marketOrder) {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'ok',
      detail: '시장가 주문은 호가단위 배수 검증 대상이 아닙니다.',
    });
  } else if (!quote || !metrics) {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'unknown',
      detail: '시세 조회 후 호가단위 배수 일치 여부를 점검합니다.',
    });
  } else if (!metrics.hasValidTick) {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'unknown',
      detail: '호가단위 정보가 제공되지 않아 배수를 확인할 수 없습니다.',
    });
  } else if (!validLimitPrice) {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'warn',
      detail: '지정가를 입력하면 호가단위 배수 일치 여부를 확인합니다.',
    });
  } else if (numPrice % quote.tickSize !== 0) {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'warn',
      detail: `지정가 ${won(numPrice)}원이 호가단위(${won(quote.tickSize)}원)의 배수가 아닙니다.`,
    });
  } else {
    items.push({
      id: 'tick',
      label: '호가단위',
      severity: 'ok',
      detail: `호가단위 ${won(quote.tickSize)}원 배수와 일치합니다.`,
    });
  }

  // 3) 정리매매 상태
  if (!quote) {
    items.push({
      id: 'liquidation',
      label: '정리매매 여부',
      severity: 'unknown',
      detail: '시세 조회 후 정리매매 여부를 확인합니다.',
    });
  } else if (quote.liquidation === true) {
    items.push({
      id: 'liquidation',
      label: '정리매매 여부',
      severity: 'warn',
      detail: '정리매매 종목 주의 — 승인·전략 정책에서는 주문이 차단될 수 있습니다.',
    });
  } else if (quote.liquidation === false) {
    items.push({
      id: 'liquidation',
      label: '정리매매 여부',
      severity: 'ok',
      detail: '정리매매 종목이 아닙니다.',
    });
  } else {
    items.push({
      id: 'liquidation',
      label: '정리매매 여부',
      severity: 'unknown',
      detail: '시세 응답에 정리매매 여부가 제공되지 않았습니다.',
    });
  }

  // 4) 1회 주문 한도 (maxOrder)
  if (!input.available) {
    items.push({
      id: 'maxOrder',
      label: '1회 주문 한도',
      severity: 'unknown',
      detail: '로컬 서버 연결 후 1회 주문 한도를 점검합니다.',
    });
  } else if (orderAmount === null) {
    items.push({
      id: 'maxOrder',
      label: '1회 주문 한도',
      severity: 'unknown',
      detail: input.marketOrder
        ? '시세(상한가)와 수량 확인 후 1회 주문 한도를 추정합니다.'
        : '지정가와 수량을 입력하면 1회 주문 한도를 추정합니다.',
    });
  } else if (orderAmount > input.risk.maxOrder) {
    items.push({
      id: 'maxOrder',
      label: '1회 주문 한도',
      severity: 'warn',
      detail: `예상 주문금액 ${won(orderAmount)}원이 1회 주문 한도(${won(input.risk.maxOrder)}원)를 초과합니다.`,
    });
  } else {
    items.push({
      id: 'maxOrder',
      label: '1회 주문 한도',
      severity: 'ok',
      detail: `예상 주문금액 ${won(orderAmount)}원 / 1회 한도 ${won(input.risk.maxOrder)}원`,
    });
  }

  // 당일 미체결 주문 스냅샷 (직접 조회한 brokerOrders 우선, 없으면 paperRisk.orders)
  const pendingSource = input.brokerOrdersChecked && input.brokerOrders
    ? input.brokerOrders
    : input.paperRisk?.orders?.rows ?? null;

  // 5) 종목별 투자 한도 (maxPosition, 매수 시 보유평가 + 미체결 매수 + 주문금액)
  if (input.side === 'sell') {
    items.push({
      id: 'maxPosition',
      label: '종목별 투자 한도',
      severity: 'ok',
      detail: '매도 주문은 종목별 최대 투자금 증액 검증 대상이 아닙니다.',
    });
  } else if (!input.available || !input.balance || !quote || orderAmount === null) {
    items.push({
      id: 'maxPosition',
      label: '종목별 투자 한도',
      severity: 'unknown',
      detail: 'KIS 모의 잔고·시세·주문금액 확인 후 종목별 투자 한도를 추정합니다.',
    });
  } else {
    const holding = input.balance.positions.find(p => p.code === input.code);
    const holdingVal = (holding?.qty ?? 0) * quote.price;
    const pendingBuy = pendingSource
      ? pendingSource
        .filter(o => o.code === input.code && o.side === 'buy' && !o.cancelled)
        .reduce((sum, o) => sum + o.remaining * o.price, 0)
      : 0;
    const projected = holdingVal + pendingBuy + orderAmount;
    const pendingNote = pendingSource ? `미체결 매수 ${won(pendingBuy)}원 포함` : '미체결 매수 미조회 · 서버가 최종 합산';
    if (projected > input.risk.maxPosition) {
      items.push({
        id: 'maxPosition',
        label: '종목별 투자 한도',
        severity: 'warn',
        detail: `추정 합산 ${won(projected)}원(보유 ${won(holdingVal)}원 + 주문 ${won(orderAmount)}원 · ${pendingNote})이 종목별 한도(${won(input.risk.maxPosition)}원)를 초과합니다.`,
      });
    } else {
      items.push({
        id: 'maxPosition',
        label: '종목별 투자 한도',
        severity: 'ok',
        detail: `추정 합산 ${won(projected)}원 / 종목별 한도 ${won(input.risk.maxPosition)}원 (${pendingNote})`,
      });
    }
  }

  // 6) 당일 손실 한도 (dailyLoss, baselineEquity가 유효한 양수일 때만 산출)
  const baselineEquity = input.paperRisk?.baselineEquity;
  const hasBaseline = typeof baselineEquity === 'number' && Number.isFinite(baselineEquity) && baselineEquity > 0;
  if (!input.available || !input.balance || !hasBaseline) {
    items.push({
      id: 'dailyLoss',
      label: '당일 손실 한도',
      severity: 'unknown',
      detail: '당일 기준자산(baselineEquity) 또는 잔고가 미확인입니다. 주문 시 서버가 최종 계산합니다.',
    });
  } else {
    const drawdown = baselineEquity - input.balance.totalEquity;
    if (drawdown >= input.risk.dailyLoss) {
      items.push({
        id: 'dailyLoss',
        label: '당일 손실 한도',
        severity: 'warn',
        detail: `당일 기준자산 대비 손실 추정 ${won(drawdown)}원이 손실 한도(${won(input.risk.dailyLoss)}원)에 도달했습니다.`,
      });
    } else {
      items.push({
        id: 'dailyLoss',
        label: '당일 손실 한도',
        severity: 'ok',
        detail: `당일 기준 대비 손실 추정 ${won(Math.max(0, drawdown))}원 / 손실 한도 ${won(input.risk.dailyLoss)}원`,
      });
    }
  }

  // 7) 예수금(매수) / 매도가능수량(매도)
  if (!input.available || !input.balance) {
    items.push({
      id: 'buyingOrSellable',
      label: input.side === 'buy' ? '예수금 여력' : '매도가능수량',
      severity: 'unknown',
      detail: 'KIS 모의 잔고 조회 전으로 예수금·매도가능수량이 미확인입니다.',
    });
  } else if (input.side === 'buy') {
    if (orderAmount === null) {
      items.push({
        id: 'buyingOrSellable',
        label: '예수금 여력',
        severity: 'unknown',
        detail: `조회 예수금 ${won(input.balance.cash)}원 · 주문금액 입력 후 비교합니다.`,
      });
    } else if (orderAmount > input.balance.cash) {
      items.push({
        id: 'buyingOrSellable',
        label: '예수금 여력',
        severity: 'warn',
        detail: `예상 주문금액 ${won(orderAmount)}원이 조회 예수금(${won(input.balance.cash)}원)을 초과합니다.`,
      });
    } else {
      items.push({
        id: 'buyingOrSellable',
        label: '예수금 여력',
        severity: 'ok',
        detail: `예상 주문금액 ${won(orderAmount)}원 <= 조회 예수금 ${won(input.balance.cash)}원 (미수 없는 매수가능수량은 서버가 재확인)`,
      });
    }
  } else {
    const holding = input.balance.positions.find(p => p.code === input.code);
    const reservedSell = pendingSource
      ? pendingSource
        .filter(o => o.code === input.code && o.side === 'sell' && !o.cancelled)
        .reduce((sum, o) => sum + o.remaining, 0)
      : 0;
    const sellableDefined = holding?.sellable !== undefined;
    const sellableValid = sellableDefined
      && Number.isFinite(holding!.sellable!)
      && holding!.sellable! >= 0
      && holding!.sellable! <= holding!.qty;
    if (sellableDefined && !sellableValid) {
      items.push({
        id: 'buyingOrSellable',
        label: '매도가능수량',
        severity: 'unknown',
        detail: '보유 종목의 주문가능수량 값이 유효 범위를 벗어나 미확인 상태입니다.',
      });
    } else if (!validQty) {
      items.push({
        id: 'buyingOrSellable',
        label: '매도가능수량',
        severity: 'warn',
        detail: '유효한 매도 수량을 입력하세요.',
      });
    } else {
      const qtyMinusReserved = Math.max(0, (holding?.qty ?? 0) - reservedSell);
      const effSellable = sellableValid ? Math.min(holding!.sellable!, qtyMinusReserved) : qtyMinusReserved;
      const reservedNote = pendingSource ? `미체결 매도 ${reservedSell}주 차감` : '미체결 매도 미조회';
      if (numQty > effSellable) {
        items.push({
          id: 'buyingOrSellable',
          label: '매도가능수량',
          severity: 'warn',
          detail: `매도 수량 ${numQty}주가 추정 매도가능수량(${effSellable}주 · ${reservedNote})을 초과합니다.`,
        });
      } else {
        items.push({
          id: 'buyingOrSellable',
          label: '매도가능수량',
          severity: 'ok',
          detail: `매도 수량 ${numQty}주 <= 추정 매도가능수량 ${effSellable}주 (${reservedNote})`,
        });
      }
    }
  }

  let warnCount = 0;
  let okCount = 0;
  let unknownCount = 0;
  for (const item of items) {
    if (item.severity === 'warn') warnCount++;
    else if (item.severity === 'ok') okCount++;
    else unknownCount++;
  }

  return { items, warnCount, okCount, unknownCount };
}

/** 증권사 주문번호·조직번호 선행 0 정규화 (`server/paper.ts` `normalizeId`와 동일 규칙). */
export function normalizeBrokerId(id: string | null | undefined): string {
  if (!id || typeof id !== 'string') return '';
  return id.replace(/^0+(?=\d)/, '');
}

/** 당일 브로커 주문이 이 앱의 KIS 주문 원장(`orders`)과 일치하는지 `server/paper.ts` 식별 필터(주문번호·조직번호·거래일·종목·방향·수량·가격·주문방식)와 동일하게 판정한다. */
export function isBrokerOrderMatchedToLedger(
  brokerOrder: BrokerOrder,
  ledgerOrders: readonly PaperOrder[],
): boolean {
  const targetBrokerId = normalizeBrokerId(brokerOrder.brokerId);
  if (!targetBrokerId) return false;
  const targetOrg = normalizeBrokerId(brokerOrder.organization);
  return ledgerOrders.some(local => {
    if (!local.brokerId) return false;
    if (normalizeBrokerId(local.brokerId) !== targetBrokerId) return false;
    if (local.organization && normalizeBrokerId(local.organization) !== targetOrg) {
      return false;
    }
    if (
      local.tradeDate !== brokerOrder.date
      || local.code !== brokerOrder.code
      || local.side !== brokerOrder.side
      || local.qty !== brokerOrder.qty
      || local.price !== brokerOrder.price
      || (local.orderType ?? 'limit') !== (brokerOrder.orderType ?? 'limit')
    ) {
      return false;
    }
    return true;
  });
}

/** 당일 브로커 주문 상태 분류. */
export function getBrokerOrderStatus(order: BrokerOrder): 'cancelled' | 'filled' | 'partial' | 'accepted' {
  if (order.cancelled) return 'cancelled';
  if (order.filled >= order.qty) return 'filled';
  if (order.filled > 0) return 'partial';
  return 'accepted';
}

export type SideFilter = 'all' | 'buy' | 'sell';
export type BrokerStatusFilter = 'all' | 'open' | 'filled' | 'cancelled';
export type LedgerStatusFilter = 'all' | 'unresolved' | 'open' | 'done' | 'rejected';

/** 당일 브로커 주문표 검색·방향·상태 필터링. */
export function filterBrokerOrders(
  orders: readonly BrokerOrder[],
  filters: { query: string; side: SideFilter; status: BrokerStatusFilter },
): BrokerOrder[] {
  const q = filters.query.trim().toLowerCase();
  return orders.filter(order => {
    if (filters.side !== 'all' && order.side !== filters.side) return false;
    const status = getBrokerOrderStatus(order);
    if (filters.status === 'open' && status !== 'accepted' && status !== 'partial') return false;
    if (filters.status === 'filled' && status !== 'filled') return false;
    if (filters.status === 'cancelled' && status !== 'cancelled') return false;
    if (q) {
      const hay = `${order.name} ${order.code} ${order.brokerId} ${normalizeBrokerId(order.brokerId)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** 앱 KIS 주문 원장 검색·방향·상태 필터링. */
export function filterLedgerOrders(
  orders: readonly PaperOrder[],
  filters: { query: string; side: SideFilter; status: LedgerStatusFilter },
): PaperOrder[] {
  const q = filters.query.trim().toLowerCase();
  return orders.filter(order => {
    if (filters.side !== 'all' && order.side !== filters.side) return false;
    if (filters.status === 'unresolved' && order.status !== 'sending' && order.status !== 'unknown') return false;
    if (filters.status === 'open' && order.status !== 'accepted' && order.status !== 'partial') return false;
    if (filters.status === 'done' && order.status !== 'filled' && order.status !== 'cancelled') return false;
    if (filters.status === 'rejected' && order.status !== 'rejected') return false;
    if (q) {
      const hay = `${order.code} ${order.requestId} ${order.brokerId ?? ''} ${normalizeBrokerId(order.brokerId)} ${order.message ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** 페이지네이션 계산 유틸리티. */
export function paginateItems<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize = PAPER_LEDGER_PAGE_SIZE,
): { rows: T[]; page: number; totalPages: number; start: number; end: number; total: number } {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number.isFinite(requestedPage) ? requestedPage : 1)));
  const startIndex = (page - 1) * safeSize;
  const rows = items.slice(startIndex, startIndex + safeSize);
  return {
    rows,
    page,
    totalPages,
    start: total === 0 ? 0 : startIndex + 1,
    end: total === 0 ? 0 : startIndex + rows.length,
    total,
  };
}

/** 화이트리스트 감사 타임라인 단일 항목 (`evidence`/`recovery` 원문·주문번호·조직번호 0바이트). */
export interface SanitizedAuditEntry {
  id: string;
  at: string;
  atKst: string;
  actor: 'system' | 'local-user' | 'unknown';
  actorLabel: string;
  action: string;
  actionLabel: string;
  beforeLabel: string;
  afterLabel: string;
  hasRecovery: boolean;
  recoverySummary: string | null;
  evidenceSummary: {
    observedAtKst: string;
    tradeDate: string;
    ordersCount: number | null;
    positionsCount: number | null;
  } | null;
}

/** 온디맨드 `GET /api/kis/audit` 관대 파싱 결과. */
export type ParsedAuditResponse =
  | { ok: true; entries: SanitizedAuditEntry[]; totalCount: number; truncated: boolean }
  | { ok: false; error: string };

const rawAuditRowSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1).optional(),
  at: z.string().min(1),
  actor: z.string().optional(),
  action: z.string().min(1),
  before: z.string().nullable().optional(),
  after: z.string().min(1),
  evidence: z.object({
    observedAt: z.string().optional(),
    tradeDate: z.string().optional(),
    orders: z.array(z.unknown()).optional(),
    balance: z.object({
      positions: z.array(z.unknown()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  recovery: z.object({
    evidenceId: z.string().optional(),
    brokerId: z.string().optional(),
    organization: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const rawAuditResponseSchema = z.object({
  audit: z.array(rawAuditRowSchema),
}).passthrough();

function statusLabelFor(status: string | null | undefined): string {
  if (status === null || status === undefined) return '초기';
  if (status in PAPER_ORDER_STATUS_LABELS) {
    return PAPER_ORDER_STATUS_LABELS[status as PaperOrder['status']];
  }
  if (status === 'unacknowledged') return '미확인 외부 주문';
  if (status === 'pending_match') return '복구 매칭 유예';
  if (status === 'acknowledged') return '외부 주문 확인됨';
  return '미확인';
}

/**
 * `GET /api/kis/audit?requestId=<id>` 응답을 관대 스키마로 검증하고
 * 화이트리스트 요약 항목만 추출한다(`evidence`/`recovery` 원문 JSON·주문번호·조직번호 완전 제거).
 * 20건 초과 시 최신 20건만 반환하며 `truncated: true`를 설정한다.
 */
export function parseAuditResponse(raw: unknown): ParsedAuditResponse {
  const parsed = rawAuditResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: '감사 이력 응답 형식을 확인할 수 없습니다.' };
  }

  const all = parsed.data.audit;
  const totalCount = all.length;
  const truncated = totalCount > PAPER_AUDIT_MAX_ROWS;
  const latest = truncated ? all.slice(-PAPER_AUDIT_MAX_ROWS) : all;

  const entries: SanitizedAuditEntry[] = latest.map(row => {
    const actor = row.actor === 'system' || row.actor === 'local-user' ? row.actor : 'unknown';
    const hasRecovery = Boolean(
      row.recovery && (row.recovery.evidenceId || row.recovery.brokerId || row.recovery.organization),
    );
    const evidenceSummary = row.evidence
      ? {
        observedAtKst: formatIsoKst(row.evidence.observedAt, '시각 미확인'),
        tradeDate: row.evidence.tradeDate ? formatTradeDate(row.evidence.tradeDate) : '거래일 미확인',
        ordersCount: Array.isArray(row.evidence.orders) ? row.evidence.orders.length : null,
        positionsCount: Array.isArray(row.evidence.balance?.positions) ? row.evidence.balance.positions.length : null,
      }
      : null;

    return {
      id: row.id,
      at: row.at,
      atKst: formatIsoKst(row.at, '시각 미확인'),
      actor,
      actorLabel: PAPER_AUDIT_ACTOR_LABELS[actor] ?? '미확인',
      action: row.action,
      actionLabel: PAPER_AUDIT_ACTION_LABELS[row.action] ?? '기타 감사 기록',
      beforeLabel: statusLabelFor(row.before),
      afterLabel: statusLabelFor(row.after),
      hasRecovery,
      recoverySummary: hasRecovery ? '명시 복구 근거 연결됨 (주문번호·조직번호 비노출)' : null,
      evidenceSummary,
    };
  });

  return { ok: true, entries, totalCount, truncated };
}

/** CSV 셀 수식 인젝션 방어 및 RFC 4180 이중 따옴표 이스케이프. */
export function escapeCsvCell(raw: string): string {
  const guarded = CSV_DANGEROUS_PATTERN.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

/** 화이트리스트 로컬 진단 백업 생성 입력. */
export interface PaperDiagnosticInput {
  available: boolean;
  hasObservedSnapshot: boolean;
  validServerNow: number | null;
  ledger: 'loading' | 'ready' | 'error';
  code: string;
  quote: KisQuote | null;
  barsCount: number;
  orderBlocked: boolean;
  blockingReasons: readonly string[];
  storageError: boolean;
  hasPending: boolean;
  manualLimit: number;
  effectiveLimit: number;
  risk: Risk;
  approval: { maxQty: number; orderType?: 'market'; code?: string } | null;
  connection: ConnectionState;
  realtime?: RealtimeStatus;
  realtimeFresh: boolean;
  realtimeOrdersAllowed: boolean;
  orders: readonly PaperOrder[];
  brokerOrders: readonly BrokerOrder[];
  brokerOrdersChecked: boolean;
  brokerOrdersCheckedAt: string | null;
  cancelEligible: boolean;
}

/** 화이트리스트 로컬 진단 JSON 객체 (비밀값·토큰·계좌번호·`brokerId`·`organization`·`evidence` 원문 0바이트). */
export interface PaperDiagnosticPayload {
  schema: 'gon-stock03.paper-diagnostic.v1';
  snapshotState: 'live' | 'stale-offline' | 'unobserved';
  exportedAtKst: string;
  clockValid: boolean;
  available: boolean;
  ledgerPhase: 'loading' | 'ready' | 'error' | 'unknown';
  selectedSymbol: {
    code: string | null;
    hasQuote: boolean;
    quotePrice: number | null;
    quoteStopped: boolean | null;
    quoteLiquidation: boolean | null;
    barsCount: number;
  };
  executionGate: {
    blocked: boolean | null;
    halted: boolean | null;
    hasPendingTransport: boolean;
    storageError: boolean;
    unresolvedLedgerCount: number | null;
    blockingReasonCount: number | null;
  };
  limits: {
    manualMaxQty: number | null;
    effectiveMaxQty: number | null;
    maxOrder: number | null;
    maxPosition: number | null;
    dailyLoss: number | null;
    oneTimeApprovalActive: boolean | null;
    oneTimeApprovalMaxQty: number | null;
    oneTimeApprovalOrderType: 'limit' | 'market' | null;
  };
  accountSummary: {
    connected: boolean;
    phase: ConnectionState['status']['phase'];
    cash: number;
    totalEquity: number;
    holdingsCount: number;
    lastSuccessAtKst: string;
  } | null;
  realtime: {
    phase: RealtimeStatus['phase'] | 'unknown';
    required: boolean | null;
    code: string | null;
    fresh: boolean | null;
    ordersAllowed: boolean | null;
    quoteSeconds: number | null;
  };
  reconciliation: {
    brokerChecked: boolean;
    brokerCheckedAtKst: string | null;
    brokerOrdersCount: number | null;
    ledgerTotalCount: number | null;
    ledgerStatusCounts: Record<PaperOrder['status'], number> | null;
    cancelProbeEligible: boolean | null;
  };
  ledgerSummary: {
    requestIdPrefix: string;
    tradeDate: string;
    code: string;
    side: 'buy' | 'sell';
    orderType: 'limit' | 'market';
    qty: number;
    price: number | null;
    filled: number;
    remaining: number;
    status: PaperOrder['status'];
    hasBrokerId: boolean;
    createdAtKst: string;
  }[] | null;
  securityBoundary: {
    secretBytesExported: 0;
    brokerIdBytesExported: 0;
    organizationBytesExported: 0;
    auditEvidenceBytesExported: 0;
    kisMode: 'paper-vts-only';
  };
}

/**
 * 화이트리스트 필드만으로 로컬 진단 JSON 객체를 조립한다.
 * `brokerId`, `organization`, 비밀값, 토큰, 계좌번호, 자유 오류 메시지, 감사 `evidence` 원문은 절대 포함하지 않는다.
 */
export function buildPaperDiagnosticPayload(input: PaperDiagnosticInput): PaperDiagnosticPayload {
  const live = input.available;
  const snapshotState: PaperDiagnosticPayload['snapshotState'] = live
    ? 'live'
    : input.hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';
  const ledgerReady = live && input.ledger === 'ready';

  const statusCounts: Record<PaperOrder['status'], number> = {
    sending: 0,
    accepted: 0,
    unknown: 0,
    rejected: 0,
    partial: 0,
    filled: 0,
    cancelled: 0,
  };
  for (const row of input.orders) {
    statusCounts[row.status]++;
  }
  const unresolvedCount = statusCounts.sending + statusCounts.unknown;
  const quoteMatched = Boolean(input.quote && input.quote.code === input.code);

  return {
    schema: 'gon-stock03.paper-diagnostic.v1',
    snapshotState,
    exportedAtKst: formatServerNowKst(input.validServerNow),
    clockValid: input.validServerNow !== null,
    available: live,
    ledgerPhase: live ? input.ledger : 'unknown',
    selectedSymbol: {
      code: /^\d{6}$/.test(input.code) ? input.code : null,
      hasQuote: quoteMatched,
      quotePrice: quoteMatched && input.quote && Number.isFinite(input.quote.price) ? input.quote.price : null,
      quoteStopped: quoteMatched && input.quote ? Boolean(input.quote.stopped) : null,
      quoteLiquidation: quoteMatched && input.quote ? (input.quote.liquidation ?? null) : null,
      barsCount: input.barsCount,
    },
    executionGate: {
      blocked: ledgerReady ? input.orderBlocked : null,
      halted: live ? input.risk.halted : null,
      hasPendingTransport: input.hasPending,
      storageError: input.storageError,
      unresolvedLedgerCount: ledgerReady ? unresolvedCount : null,
      blockingReasonCount: live ? input.blockingReasons.length : null,
    },
    limits: {
      manualMaxQty: live ? input.manualLimit : null,
      effectiveMaxQty: ledgerReady ? input.effectiveLimit : null,
      maxOrder: live ? input.risk.maxOrder : null,
      maxPosition: live ? input.risk.maxPosition : null,
      dailyLoss: live ? input.risk.dailyLoss : null,
      oneTimeApprovalActive: ledgerReady ? Boolean(input.approval) : null,
      oneTimeApprovalMaxQty: ledgerReady && input.approval ? input.approval.maxQty : null,
      oneTimeApprovalOrderType: ledgerReady && input.approval ? (input.approval.orderType ?? 'limit') : null,
    },
    accountSummary: live && input.connection.balance
      ? {
        connected: input.connection.connected,
        phase: input.connection.status.phase,
        cash: input.connection.balance.cash,
        totalEquity: input.connection.balance.totalEquity,
        holdingsCount: input.connection.balance.positions.length,
        lastSuccessAtKst: formatIsoKst(input.connection.status.lastSuccessAt, '미확인'),
      }
      : null,
    realtime: live && input.realtime
      ? {
        phase: input.realtime.phase,
        required: input.realtime.required,
        code: input.realtime.code,
        fresh: input.validServerNow !== null ? input.realtimeFresh : null,
        ordersAllowed: input.validServerNow !== null ? input.realtimeOrdersAllowed : null,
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
    reconciliation: {
      brokerChecked: input.brokerOrdersChecked,
      brokerCheckedAtKst: input.brokerOrdersChecked
        ? formatIsoKst(input.brokerOrdersCheckedAt, '시각 미확인')
        : null,
      brokerOrdersCount: input.brokerOrdersChecked ? input.brokerOrders.length : null,
      ledgerTotalCount: ledgerReady ? input.orders.length : null,
      ledgerStatusCounts: ledgerReady ? statusCounts : null,
      cancelProbeEligible: ledgerReady ? input.cancelEligible : null,
    },
    ledgerSummary: ledgerReady
      ? input.orders.map(order => ({
        requestIdPrefix: order.requestId.slice(0, 8),
        tradeDate: order.tradeDate,
        code: order.code,
        side: order.side,
        orderType: order.orderType ?? 'limit',
        qty: order.qty,
        price: order.orderType === 'market' ? null : order.price,
        filled: order.filled,
        remaining: order.remaining,
        status: order.status,
        hasBrokerId: Boolean(order.brokerId),
        createdAtKst: formatIsoKst(order.createdAt, '미확인'),
      }))
      : null,
    securityBoundary: {
      secretBytesExported: 0,
      brokerIdBytesExported: 0,
      organizationBytesExported: 0,
      auditEvidenceBytesExported: 0,
      kisMode: 'paper-vts-only',
    },
  };
}

/**
 * 앱 KIS 주문 원장 요약 CSV를 생성한다(UTF-8 BOM + 수식 인젝션 방어).
 * KIS 증권사 주문번호(`brokerId`), 조직번호(`organization`), 자유 오류 메시지, 감사 `evidence` 원문은 0바이트 제외한다.
 */
export function buildPaperLedgerCsv(orders: readonly PaperOrder[]): string {
  const header = [
    '요청ID',
    '거래일',
    '종목코드',
    '방향',
    '주문유형',
    '단가(원)',
    '주문수량',
    '체결수량',
    '잔량',
    '상태',
    '주문번호보유',
    '생성시각(KST)',
  ].map(escapeCsvCell).join(',');

  const rows = orders.map(order => {
    const cells = [
      order.requestId,
      formatTradeDate(order.tradeDate),
      order.code,
      order.side === 'buy' ? '매수' : '매도',
      order.orderType === 'market' ? '시장가' : '지정가',
      order.orderType === 'market' ? '시장가' : String(order.price),
      String(order.qty),
      String(order.filled),
      String(order.remaining),
      PAPER_ORDER_STATUS_LABELS[order.status],
      order.brokerId ? '보유' : '없음',
      formatIsoKst(order.createdAt, '미확인'),
    ];
    return cells.map(escapeCsvCell).join(',');
  });

  return `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
}

/** 화이트리스트 진단 페이로드로부터 비밀값·주문번호 0바이트 Markdown 요약을 생성한다. */
export function buildPaperDiagnosticMarkdown(payload: PaperDiagnosticPayload): string {
  const snapshotLabel = payload.snapshotState === 'live'
    ? '정상 수신 (최신)'
    : payload.snapshotState === 'stale-offline'
      ? '이전 관측값 (최신 미확인)'
      : '최초 서버 응답 미수신';

  const gateLabel = payload.executionGate.blocked === null
    ? '미확인'
    : payload.executionGate.blocked
      ? `주문 차단 (${payload.executionGate.blockingReasonCount ?? 0}건)`
      : '주문 확인 가능';
  const haltLabel = payload.executionGate.halted === null
    ? '미확인'
    : payload.executionGate.halted
      ? '긴급정지 켜짐'
      : '긴급정지 꺼짐';
  const unresolvedLabel = payload.executionGate.unresolvedLedgerCount === null
    ? '미확인'
    : `${payload.executionGate.unresolvedLedgerCount}건`;
  const accountLine = payload.accountSummary
    ? `- KIS 모의 계좌: 예수금 ${won(payload.accountSummary.cash)}원 · 총평가 ${won(payload.accountSummary.totalEquity)}원 · 보유 ${payload.accountSummary.holdingsCount}종목 (성공 ${payload.accountSummary.lastSuccessAtKst})`
    : payload.available
      ? '- KIS 모의 계좌: 조회 전'
      : '- KIS 모의 계좌: 미확인';
  const realtimePhaseLabel = payload.realtime.phase === 'unknown'
    ? '미확인'
    : PAPER_REALTIME_PHASE_LABELS[payload.realtime.phase];
  const realtimeAllowedLabel = payload.realtime.ordersAllowed === null
    ? '주문 허용 미확인'
    : payload.realtime.ordersAllowed
      ? '실시간 주문 허용'
      : '실시간 주문 차단';
  const limitsLine = payload.limits.manualMaxQty === null
    ? '- 주문·위험 한도: 미확인'
    : `- 주문·위험 한도: 수동 ${payload.limits.manualMaxQty}주 · 적용 ${payload.limits.effectiveMaxQty ?? '미확인'}주 · 1회 ${won(payload.limits.maxOrder ?? 0)}원 · 종목별 ${won(payload.limits.maxPosition ?? 0)}원 · 손실 ${won(payload.limits.dailyLoss ?? 0)}원`;
  const ledgerLine = payload.reconciliation.ledgerTotalCount === null
    ? '- 앱 KIS 주문 원장: 미확인'
    : `- 앱 KIS 주문 원장: 총 ${payload.reconciliation.ledgerTotalCount}건 (미확정 ${unresolvedLabel})`;
  const brokerLine = payload.reconciliation.brokerChecked
    ? `- 당일 브로커 대조: ${payload.reconciliation.brokerOrdersCount ?? 0}건 (확인 ${payload.reconciliation.brokerCheckedAtKst ?? '시각 미확인'})`
    : '- 당일 브로커 대조: 조회 전';

  return [
    '# GON Stock KIS 모의 매매 진단 요약 (모의 계좌 전용)',
    `- 스냅샷 상태: ${snapshotLabel}`,
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    `- 선택 종목: ${payload.selectedSymbol.code ?? '미입력'} · 현재가 ${payload.selectedSymbol.quotePrice !== null ? `${won(payload.selectedSymbol.quotePrice)}원` : '조회 전'} · 일봉 ${payload.selectedSymbol.barsCount}개`,
    `- 실행 게이트: ${gateLabel} · ${haltLabel} · 미확정 ${unresolvedLabel}`,
    accountLine,
    `- 실시간 대조: ${realtimePhaseLabel} · 종목 ${payload.realtime.code ?? '없음'} · ${realtimeAllowedLabel}`,
    limitsLine,
    ledgerLine,
    brokerLine,
    '- 보안 경계: 비밀값·토큰·계좌번호·증권사 주문번호(brokerId)·조직번호(organization)·감사 evidence 원문 0바이트 포함',
  ].join('\n');
}

/**
 * 자율 모의매매가 `live_ws`로 정상 가동 중인데 REST 잔고 TTL(60초)만 경과해
 * `connection.status.phase === 'stale'`이 된 정상 스냅샷 상태인지 판별한다.
 * 실제 연결·인증 오류나 비-`live_ws` 상태에서는 반드시 `false`를 반환한다.
 */
export function isAutopilotLiveWsNormalRestStale(
  connection: Pick<ConnectionState, 'status' | 'failure' | 'authentication'>,
  autopilot: Pick<PaperAutopilotSnapshot, 'armed' | 'phase'> | undefined,
): boolean {
  return Boolean(
    autopilot?.armed
      && autopilot.phase === 'live_ws'
      && connection.status.phase === 'stale'
      && connection.status.complete === true
      && connection.status.error === null
      && connection.failure === null
      && connection.authentication?.phase === 'ready',
  );
}

/** `/paper` 상단 계좌 HUD 및 브로커 계좌 카드의 잔고 신선도 표시 모델. */
export interface AccountBalanceFreshnessView {
  isNormalRestStale: boolean;
  hudTone: 'neutral' | 'ok' | 'info' | 'warn';
  hudFreshLabel: string;
  statCashSub: string;
  statHoldingsSub: string;
}

/**
 * 자율 모의매매 `live_ws` 정상 가동 중의 REST 60초 TTL 경과(`stale`)를
 * 실제 장애/오래된 경고(`이전 조회값 · 최신 아님`)와 구분해 표시 문구·톤을 계산한다.
 */
export function describeAccountBalanceFreshness(
  available: boolean,
  connection: Pick<ConnectionState, 'connected' | 'balance' | 'status' | 'failure' | 'authentication'>,
  autopilot: Pick<PaperAutopilotSnapshot, 'armed' | 'phase'> | undefined,
): AccountBalanceFreshnessView {
  if (!available) {
    return {
      isNormalRestStale: false,
      hudTone: 'neutral',
      hudFreshLabel: '미확인',
      statCashSub: '미확인',
      statHoldingsSub: '미확인',
    };
  }
  if (!connection.balance) {
    return {
      isNormalRestStale: false,
      hudTone: 'neutral',
      hudFreshLabel: '전체 조회 전',
      statCashSub: '전체 조회 전',
      statHoldingsSub: '전체 조회 전',
    };
  }
  if (connection.connected && connection.status.phase === 'ready' && connection.status.complete) {
    return {
      isNormalRestStale: false,
      hudTone: 'ok',
      hudFreshLabel: '전체 성공값',
      statCashSub: '모의 계좌 전체 성공값',
      statHoldingsSub: '수량 0 제외',
    };
  }
  if (isAutopilotLiveWsNormalRestStale(connection, autopilot)) {
    const restSnapshotNote = '자율 WS 실시간 감시 중 · REST 잔고 스냅샷 (발주 시 자동 갱신)';
    return {
      isNormalRestStale: true,
      hudTone: 'info',
      hudFreshLabel: restSnapshotNote,
      statCashSub: restSnapshotNote,
      statHoldingsSub: '수량 0 제외 · REST 잔고 스냅샷 (발주 시 자동 갱신)',
    };
  }
  return {
    isNormalRestStale: false,
    hudTone: 'warn',
    hudFreshLabel: '이전 조회값 · 최신 아님',
    statCashSub: '이전 전체 성공값 · 최신 아님',
    statHoldingsSub: '이전 전체 성공값 · 최신 아님',
  };
}

/** 종목코드 → 종목명 조회 맵을 우선순위(`autopilot.positions` → `balance.positions` → `signalBook.candidates` → `instruments`)로 생성한다. */
export function buildSymbolNameMap(params: {
  positions?: readonly { code: string; name: string }[];
  balancePositions?: readonly { code: string; name: string }[];
  candidates?: readonly { code: string; name: string }[];
  instruments?: readonly { code: string; name: string }[];
}): Map<string, string> {
  const map = new Map<string, string>();
  const registerAll = (items: readonly { code: string; name: string }[] | undefined) => {
    if (!items) return;
    for (const item of items) {
      const cleanName = item.name?.trim();
      if (/^\d{6}$/.test(item.code) && cleanName && !map.has(item.code)) {
        map.set(item.code, cleanName);
      }
    }
  };
  registerAll(params.positions);
  registerAll(params.balancePositions);
  registerAll(params.candidates);
  registerAll(params.instruments);
  return map;
}

/** `paperRisk.orders.rows` 요약의 한계 및 수동 `'계좌·주문 조회'` 확인 안내 문구. */
export const PAPER_RISK_ORDERS_RECONCILE_GUIDANCE =
  "잔량 0 행에는 체결 외에도 거부·취소 확정·수량 불일치 주문이 포함될 수 있습니다. 정확한 체결·거부·부분체결 구분은 수동 '계좌·주문 조회'로 확인하세요.";

/** `paperRisk.orders.rows` 기반 당일 서버 대조 주문 1건 표시 모델. */
export interface PaperRiskOrderDisplayRow {
  key: string;
  code: string;
  name: string;
  displayTitle: string;
  side: 'buy' | 'sell';
  sideLabel: '매수' | '매도';
  price: number;
  priceText: string;
  remaining: number;
  cancelled: boolean;
  status: 'closed_zero_remaining' | 'open' | 'cancelled';
  statusLabel: string;
  badgeTone: 'neutral';
}

/** `paperRisk.orders` 기반 당일 서버 대조 주문 요약 모델. */
export interface PaperRiskTodayOrdersSummary {
  hasOrders: boolean;
  observedAt: string | null;
  totalCount: number;
  zeroRemainingCount: number;
  openCount: number;
  cancelledCount: number;
  summaryLabel: string;
  reconcileGuidance: string;
  rows: PaperRiskOrderDisplayRow[];
}

/**
 * 서버가 이미 대조해 `state.paperRisk.orders`에 반영해 둔 당일 브로커 주문 스냅샷을
 * 수동 `'계좌·주문 조회'` 클릭 전 초기 표시용으로 분류·요약한다.
 *
 * `server/paper.ts`의 축소된 `paperRisk.orders.rows`에는 `filled`·`qty`·`rejectedQty`·`confirmedCancelQty`·
 * `quantityInconsistent`가 포함되지 않으므로 `remaining === 0 && !cancelled`를 체결 완료로 단정하지 않고
 * 중립 라벨(`종결 (잔량 0)`)로 표기하며, 정확한 체결·거부·부분체결 구분은 수동 `'계좌·주문 조회'`로 안내한다.
 */
export function summarizePaperRiskTodayOrders(
  paperRisk: PaperRiskSnapshot | undefined,
  symbolNameByCode: ReadonlyMap<string, string>,
): PaperRiskTodayOrdersSummary {
  const rawOrders = paperRisk?.orders;
  if (!rawOrders || rawOrders.rows.length === 0) {
    return {
      hasOrders: false,
      observedAt: rawOrders?.observedAt ?? null,
      totalCount: 0,
      zeroRemainingCount: 0,
      openCount: 0,
      cancelledCount: 0,
      summaryLabel: '',
      reconcileGuidance: PAPER_RISK_ORDERS_RECONCILE_GUIDANCE,
      rows: [],
    };
  }

  let zeroRemainingCount = 0;
  let openCount = 0;
  let cancelledCount = 0;

  const rows: PaperRiskOrderDisplayRow[] = rawOrders.rows.map((row, idx) => {
    const name = symbolNameByCode.get(row.code)?.trim() ?? '';
    const displayTitle = name ? `${name} (${row.code})` : row.code;
    const sideLabel = row.side === 'buy' ? '매수' : '매도';
    const priceText = row.price > 0 ? `${won(row.price)}원` : '시장가/미기재';

    let status: PaperRiskOrderDisplayRow['status'];
    let statusLabel: PaperRiskOrderDisplayRow['statusLabel'];
    const badgeTone: PaperRiskOrderDisplayRow['badgeTone'] = 'neutral';

    if (row.cancelled) {
      status = 'cancelled';
      statusLabel = '취소';
      cancelledCount += 1;
    } else if (row.remaining === 0) {
      status = 'closed_zero_remaining';
      statusLabel = '종결 (잔량 0)';
      zeroRemainingCount += 1;
    } else {
      status = 'open';
      statusLabel = `미체결 잔량 ${row.remaining.toLocaleString('ko-KR')}주`;
      openCount += 1;
    }

    return {
      key: `${row.code}-${row.side}-${row.price}-${row.remaining}-${row.cancelled ? 'c' : 'a'}-${idx}`,
      code: row.code,
      name,
      displayTitle,
      side: row.side,
      sideLabel,
      price: row.price,
      priceText,
      remaining: row.remaining,
      cancelled: row.cancelled,
      status,
      statusLabel,
      badgeTone,
    };
  });

  return {
    hasOrders: true,
    observedAt: rawOrders.observedAt,
    totalCount: rows.length,
    zeroRemainingCount,
    openCount,
    cancelledCount,
    summaryLabel: `당일 서버 대조 주문 ${rows.length}건 (잔량 0 · ${zeroRemainingCount}건)`,
    reconcileGuidance: PAPER_RISK_ORDERS_RECONCILE_GUIDANCE,
    rows,
  };
}

/** `RealtimeStatus` 및 `/paper` 실시간 HUD의 자율 WS 구분 표시 모델. */
export interface RealtimeAutopilotDisplay {
  fresh: boolean;
  allowed: boolean;
  isAutopilotSingleSymbolIdle: boolean;
  subscribedCount: number;
  statusLine: string;
  messageLine: string;
  hudSummary: { tone: 'info'; value: string; sub: string } | null;
}

/** 서버 시각(`serverNow`)이 KRX 확정 정규장 거래 시간대 내부인지 판별한다. */
function isKrxRegularSessionOpen(serverNow: number): boolean {
  if (!Number.isFinite(serverNow)) return false;
  const kstDay = new Date(serverNow + KST_OFFSET_MS).toISOString().slice(0, 10);
  const hours = resolveConfirmedKrxHours(kstDay);
  if (!hours) return false;
  const begin = Date.parse(`${kstDay}T${hours.open}:00+09:00`);
  const end = Date.parse(`${kstDay}T${hours.close}:00+09:00`);
  return Number.isFinite(begin) && Number.isFinite(end) && serverNow >= begin && serverNow < end;
}

/**
 * 자율 모의매매가 `live_ws`로 정상 가동 중이면서 단일 대표 종목의 시세 미수신/지연으로
 * `realtime.ordersAllowed === false`가 된 경우를 실제 실시간 장애와 구분해 안내 문구를 생성한다.
 * 장외 시간대·revision 불일치·연결/대조 오류 등 시세 지연 외 사유에서는 완화 표시를 적용하지 않으며,
 * 수동 단건 주문이 현재 시세 수신 전까지 차단된다는 사실과 `realtimeBlocked` 계약은 항상 유지한다.
 */
export function describeRealtimeAutopilotDisplay(params: {
  available: boolean;
  serverNow: number;
  realtime: RealtimeStatus | undefined;
  autopilot: Pick<PaperAutopilotSnapshot, 'armed' | 'phase' | 'session' | 'signalBook'> | undefined;
  riskHalted: boolean;
}): RealtimeAutopilotDisplay {
  const { available, serverNow, realtime, autopilot, riskHalted } = params;
  const quoteWindowMs = (realtime?.quoteSeconds ?? 5) * 1000;
  const age =
    realtime?.lastQuoteAt && Number.isFinite(serverNow)
      ? serverNow - Date.parse(realtime.lastQuoteAt)
      : Infinity;
  const quoteAgeFresh = Number.isFinite(age) && age >= 0 && age <= quoteWindowMs;
  const fresh = Boolean(available && realtime?.fresh && quoteAgeFresh);
  const allowed = Boolean(fresh && realtime?.ordersAllowed);
  const subscribedCount = autopilot
    ? (autopilot.session.subscribedCodes.length || autopilot.signalBook?.subscribedCodes.length || 0)
    : 0;
  // 시세 미수신/지연 사유로만 차단된 경우를 선별한다:
  // - revision 불일치(realtime.fresh === true && !realtime.ordersAllowed) 제외
  // - 최근 틱 존재에도 서버 fresh === false(거래정지·장외 컷오프) 제외
  // - 오류·단절·대조 필요 메시지, reconciledAt 미확인, 장외 시간대, WS 미소유/구독 0종목 제외
  const isQuoteDelayOnly =
    !quoteAgeFresh && (realtime?.fresh === false || realtime?.ordersAllowed === true);
  const hasNonDelayMessage = Boolean(
    realtime?.message && /오류|실패|연결끊김|중단|대조 필요/.test(realtime.message),
  );
  const isAutopilotSingleSymbolIdle = Boolean(
    available
      && Number.isFinite(serverNow)
      && !riskHalted
      && autopilot?.armed
      && autopilot.phase === 'live_ws'
      && autopilot.session.wsOwned
      && subscribedCount > 0
      && realtime?.phase === 'ready'
      && realtime.reconciledAt !== null
      && !allowed
      && isQuoteDelayOnly
      && !hasNonDelayMessage
      && isKrxRegularSessionOpen(serverNow),
  );

  const codeLabel = realtime?.code ?? '구독 없음';
  const statusLine = isAutopilotSingleSymbolIdle
    ? `${codeLabel} · 수동 단건 주문 차단 (단건 시세 대기 · 자율 WS ${subscribedCount}종목 감시 중)`
    : `${codeLabel} · 시세 ${fresh ? '신선' : '미수신/지연'} · 실시간 기준 신규 주문 ${allowed ? '허용' : '차단'}`;

  const messageLine = !available
    ? '서버 상태 확인 실패 · 이전 표시는 최신이 아닙니다.'
    : isAutopilotSingleSymbolIdle
      ? `대표 종목(${codeLabel}) 단건 시세 수신 전까지 수동 단건 주문은 차단됩니다. 자율 WS ${subscribedCount}종목 감시는 정상 가동 중입니다.`
      : (realtime?.message ?? '실시간 미연결 · 자동 시작 없음');

  const hudSummary = isAutopilotSingleSymbolIdle
    ? {
        tone: 'info' as const,
        value: '수동 주문 차단 · 단건 시세 대기',
        sub: `구독 ${realtime?.code ?? '없음'} · 수동 단건 시세 수신 전까지 차단 · 자율 WS ${subscribedCount}종목 감시 중`,
      }
    : null;

  return {
    fresh,
    allowed,
    isAutopilotSingleSymbolIdle,
    subscribedCount,
    statusLine,
    messageLine,
    hudSummary,
  };
}
