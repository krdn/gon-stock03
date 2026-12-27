import type { MasterDataSnapshot } from '../../shared/market-data.ts';
import type { PaperRiskSnapshot } from '../../shared/model.ts';
import { won } from '../../shared/model.ts';
import type { DailyEquityPoint } from '../../shared/performance.ts';

/** 자산 구성 비중 미니 바 세그먼트 구분 키. */
export type AllocationBarSegmentKey = 'cash' | 'reserved' | 'invested';

/** 자산 구성 비중 미니 바 단일 세그먼트 모델. */
export interface AccountAllocationSegment {
  key: AllocationBarSegmentKey;
  label: string;
  amount: number;
  /** 소수 첫째 자리 기준 비중(0~100, 세그먼트 합계 100.0 정확 보장). */
  pct: number;
  /** 0.1% 단위 정수(세그먼트 합계 1000 정확 보장). */
  pctTenths: number;
  pctText: string;
}

/** 자산 구성 비중 미니 바 미표시 사유 코드. */
export type AllocationUnavailableReason =
  | 'unconfirmed'
  | 'unpriced'
  | 'deficit'
  | 'zero_equity'
  | 'invalid';

/** 계좌 요약 카드용 경량 자산 구성 비중 미니 바 모델. */
export interface AccountAllocationBarModel {
  env: 'kis' | 'demo';
  available: boolean;
  reason: AllocationUnavailableReason | null;
  /** 미표시 사유 안내 문구(`available === false`일 때만 사용, '0원' 오인 문구 미포함). */
  emptyMessage: string | null;
  segments: AccountAllocationSegment[];
  /** 합계 정합 검증용 총 비중(표시 가능 시 항상 100). */
  totalPct: number;
}

/** 자산 구성 비중 미니 바 계산 입력. */
export interface BuildAccountAllocationBarInput {
  env: 'kis' | 'demo';
  /** KIS는 전체 잔고 확인(`currentBalance`), DEMO는 로컬 스냅샷 확인 여부. */
  confirmed: boolean;
  /** 직전 잔고 스냅샷 보유 여부(KIS 이전 성공값과 최초 미조회 구분용). */
  hasSnapshot?: boolean;
  totalEquity: number | null | undefined;
  cash: number | null | undefined;
  invested: number | null | undefined;
  /** 미체결 매수 예약액(선택, 0 초과 시 주문가능현금에서 분리). */
  reservedCash?: number | null;
  unpricedCount?: number;
  /** KIS D+2 가수도정산금 기준 여부. */
  hasSettlementCash?: boolean;
}

/** 소수 첫째 자리(0.1% = 1 tenth) 단위 최대잔여법으로 비중 합계 100.0%를 정확히 맞춘다. */
function allocateTenthsTo1000(
  items: readonly { key: AllocationBarSegmentKey; label: string; amount: number }[],
  total: number,
): AccountAllocationSegment[] {
  const raw = items.map((item, index) => {
    const exact = (item.amount / total) * 1000;
    const floored = Math.floor(exact);
    return {
      ...item,
      index,
      floored,
      remainder: exact - floored,
    };
  });

  let leftover = 1000 - raw.reduce((sum, item) => sum + item.floored, 0);
  const byRemainder = [...raw].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder - a.remainder;
    if (b.amount !== a.amount) return b.amount - a.amount;
    return a.index - b.index;
  });

  const extra = new Map<number, number>();
  for (let i = 0; i < byRemainder.length && leftover > 0; i += 1) {
    extra.set(byRemainder[i].index, (extra.get(byRemainder[i].index) ?? 0) + 1);
    leftover -= 1;
  }

  return raw.map(item => {
    const pctTenths = item.floored + (extra.get(item.index) ?? 0);
    const pct = pctTenths / 10;
    return {
      key: item.key,
      label: item.label,
      amount: item.amount,
      pct,
      pctTenths,
      pctText: `${pct.toFixed(1)}%`,
    };
  });
}

/**
 * KIS/DEMO 계좌 요약 카드용 경량 자산 구성 비중 미니 바 모델을 계산한다.
 * - KIS 미연결·미조회·부분 실패 시 DEMO 합성 수치로 절대 폴백하지 않고 대기 안내만 반환한다.
 * - 총자산 0원·음수·현재가 누락·정산 부족 시 0 나눗셈이나 100% 초과 막대를 원천 차단한다.
 */
export function buildAccountAllocationBar(
  input: BuildAccountAllocationBarInput,
): AccountAllocationBarModel {
  const {
    env,
    confirmed,
    hasSnapshot = false,
    totalEquity,
    cash,
    invested,
    reservedCash,
    unpricedCount = 0,
    hasSettlementCash = false,
  } = input;

  if (!confirmed) {
    const emptyMessage = env === 'kis'
      ? (hasSnapshot
        ? '최신 전체 잔고 확인 후 자산 비중 바를 표시합니다'
        : '전체 잔고 확인 후 자산 비중 바를 표시합니다')
      : '로컬 잔고 확인 후 자산 비중 바를 표시합니다';
    return {
      env,
      available: false,
      reason: 'unconfirmed',
      emptyMessage,
      segments: [],
      totalPct: 0,
    };
  }

  if (unpricedCount > 0 || totalEquity === null || totalEquity === undefined || invested === null || invested === undefined) {
    return {
      env,
      available: false,
      reason: 'unpriced',
      emptyMessage: '현재가 누락 종목이 있어 자산 비중 바를 표시할 수 없습니다',
      segments: [],
      totalPct: 0,
    };
  }

  if (
    typeof cash !== 'number'
    || !Number.isFinite(cash)
    || !Number.isFinite(totalEquity)
    || !Number.isFinite(invested)
  ) {
    return {
      env,
      available: false,
      reason: 'invalid',
      emptyMessage: '자산 수치가 유효하지 않아 비중 바를 표시할 수 없습니다',
      segments: [],
      totalPct: 0,
    };
  }

  if (cash < 0) {
    return {
      env,
      available: false,
      reason: 'deficit',
      emptyMessage: env === 'kis'
        ? 'D+2 정산 부족으로 자산 비중 바를 보류합니다'
        : '현금이 음수여서 자산 비중 바를 보류합니다',
      segments: [],
      totalPct: 0,
    };
  }

  if (totalEquity <= 0 || invested < 0) {
    return {
      env,
      available: false,
      reason: 'zero_equity',
      emptyMessage: '평가자산이 없어 자산 비중 바를 표시할 수 없습니다',
      segments: [],
      totalPct: 0,
    };
  }

  const validReserved = typeof reservedCash === 'number' && Number.isFinite(reservedCash) && reservedCash > 0
    ? reservedCash
    : 0;
  const clampedReserved = Math.min(cash, validReserved);
  const freeCash = Math.max(0, cash - clampedReserved);
  const denom = freeCash + clampedReserved + invested;

  if (!Number.isFinite(denom) || denom <= 0) {
    return {
      env,
      available: false,
      reason: 'zero_equity',
      emptyMessage: '평가자산이 없어 자산 비중 바를 표시할 수 없습니다',
      segments: [],
      totalPct: 0,
    };
  }

  const cashLabel = env === 'kis'
    ? (hasSettlementCash ? 'D+2 정산금' : '주문가능현금')
    : '주문가능현금';
  const investedLabel = env === 'kis' ? '보유 종목' : '보유 포지션';

  const rawSegments: { key: AllocationBarSegmentKey; label: string; amount: number }[] = [
    { key: 'cash', label: cashLabel, amount: freeCash },
  ];
  if (clampedReserved > 0) {
    rawSegments.push({ key: 'reserved', label: '미체결 예약', amount: clampedReserved });
  }
  rawSegments.push({ key: 'invested', label: investedLabel, amount: invested });

  const segments = allocateTenthsTo1000(rawSegments, denom);
  return {
    env,
    available: true,
    reason: null,
    emptyMessage: null,
    segments,
    totalPct: 100,
  };
}

/**
 * KIS 당일 미체결 매수 예약액을 보수적으로 집계한다.
 * - 주문 대조가 신선하고(`ordersKnown === true`) 불명·전송 중 건수가 0건일 때만 산출하며,
 *   단가가 누락(<=0)된 매수 미체결이 섞여 있으면 오추정을 막기 위해 0을 반환한다.
 */
export function computeKisPendingBuyReserved(
  ordersKnown: boolean,
  paperRisk: PaperRiskSnapshot | undefined,
): number {
  if (!ordersKnown || !paperRisk || paperRisk.unresolvedCount > 0 || !paperRisk.orders) {
    return 0;
  }
  const activeBuys = paperRisk.orders.rows.filter(
    row => !row.cancelled && row.side === 'buy' && Number.isFinite(row.remaining) && row.remaining > 0,
  );
  if (activeBuys.length === 0) return 0;
  if (activeBuys.some(row => !Number.isFinite(row.price) || row.price <= 0)) return 0;
  const total = activeBuys.reduce((sum, row) => sum + row.remaining * row.price, 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/** DEMO 계좌 기준자산(`startingEquity`) 대비 누적 손익 요약 모델. */
export interface DemoBaselineSummary {
  available: boolean;
  startingEquity: number | null;
  currentEquity: number | null;
  deltaWon: number | null;
  returnPct: number | null;
  returnPctText: string;
  deltaWonText: string;
  tone: '' | 'up' | 'down';
}

/**
 * `[DEMO 합성]` 계좌의 `startingEquity` 대비 누적 손익률과 손익 금액을 계산한다.
 * - `-0.00%`·`NaN`·현재가 누락·미확인 상태를 방어한다.
 */
export function buildDemoBaselineSummary(input: {
  confirmed: boolean;
  currentEquity: number | null | undefined;
  startingEquity: number | null | undefined;
  unpricedCount?: number;
}): DemoBaselineSummary {
  const { confirmed, currentEquity, startingEquity, unpricedCount = 0 } = input;
  if (!confirmed) {
    return {
      available: false,
      startingEquity: null,
      currentEquity: null,
      deltaWon: null,
      returnPct: null,
      returnPctText: '미확인',
      deltaWonText: '미확인',
      tone: '',
    };
  }
  if (
    unpricedCount > 0
    || currentEquity === null
    || currentEquity === undefined
    || !Number.isFinite(currentEquity)
    || startingEquity === null
    || startingEquity === undefined
    || !Number.isFinite(startingEquity)
    || startingEquity <= 0
  ) {
    return {
      available: false,
      startingEquity: typeof startingEquity === 'number' && Number.isFinite(startingEquity) ? startingEquity : null,
      currentEquity: typeof currentEquity === 'number' && Number.isFinite(currentEquity) ? currentEquity : null,
      deltaWon: null,
      returnPct: null,
      returnPctText: '평가 불가',
      deltaWonText: '평가 불가',
      tone: '',
    };
  }

  const rawDelta = Math.round(currentEquity - startingEquity);
  const deltaWon = Object.is(rawDelta, -0) ? 0 : rawDelta;
  const rawPct = ((currentEquity - startingEquity) / startingEquity) * 100;
  if (!Number.isFinite(rawPct)) {
    return {
      available: false,
      startingEquity,
      currentEquity,
      deltaWon: null,
      returnPct: null,
      returnPctText: '평가 불가',
      deltaWonText: '평가 불가',
      tone: '',
    };
  }
  const roundedPct = Math.round(rawPct * 100) / 100;
  const returnPct = Object.is(roundedPct, -0) ? 0 : roundedPct;
  const tone: '' | 'up' | 'down' = returnPct > 0 ? 'up' : returnPct < 0 ? 'down' : '';
  const returnPctText = returnPct === 0
    ? '0.00%'
    : `${returnPct > 0 ? '+' : ''}${returnPct.toFixed(2)}%`;
  const deltaWonText = deltaWon === 0
    ? '0원'
    : `${deltaWon > 0 ? '+' : '-'}${won(Math.abs(deltaWon))}원`;

  return {
    available: true,
    startingEquity,
    currentEquity,
    deltaWon,
    returnPct,
    returnPctText,
    deltaWonText,
    tone,
  };
}

/** SVG 좌표 문자열을 소수 둘째 자리로 안정 포맷한다. */
function roundCoord(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** KIS 누적 수익·고점 대비 드로다운(MDD) 미니 2D SVG 곡선 단일 포인트. */
export interface PerformanceMiniPoint {
  day: string;
  x: number;
  returnY: number;
  drawdownY: number;
  cumulativeReturnPct: number;
  drawdownPct: number;
}

/** KIS 관측 누적 성과 요약용 경량 2D 수익·드로다운 미니 SVG 모델. */
export interface PerformanceMiniCurveModel {
  renderable: boolean;
  reason: 'ok' | 'empty' | 'single_point';
  width: number;
  height: number;
  returnPolyline: string;
  returnAreaPath: string;
  zeroLineY: number | null;
  drawdownPolyline: string;
  drawdownAreaPath: string;
  drawdownBaselineY: number;
  lastPoint: PerformanceMiniPoint | null;
  points: PerformanceMiniPoint[];
  pointCount: number;
  startDay: string | null;
  endDay: string | null;
  latestReturnPct: number | null;
  latestReturnText: string;
  latestTone: '' | 'up' | 'down';
  maxDrawdownPct: number | null;
  maxDrawdownText: string;
  hasDrawdown: boolean;
  isFlat: boolean;
}

/** 퍼센트 값을 `-0.00%` 없이 부호 포맷한다. */
function formatSignedReturnPct(value: number): { pct: number; text: string; tone: '' | 'up' | 'down' } {
  const rounded = Math.round(value * 100) / 100;
  const pct = Object.is(rounded, -0) ? 0 : rounded;
  const tone: '' | 'up' | 'down' = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
  const text = pct === 0 ? '0.00%' : `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
  return { pct, text, tone };
}

/** 드로다운(<=0%) 값을 `-0.00%` 없이 포맷한다. */
function formatDrawdownPct(value: number): { pct: number; text: string } {
  const clamped = Math.min(0, value);
  const rounded = Math.round(clamped * 100) / 100;
  const pct = Object.is(rounded, -0) ? 0 : rounded;
  return { pct, text: pct === 0 ? '0.00%' : `${pct.toFixed(2)}%` };
}

/**
 * `GET /api/performance?mode=kis&range=all` 일별 시계열에서 경량 2D 누적 수익·드로다운(MDD) SVG 곡선을 생성한다.
 * - 유효 관측 시계열이 0~1건이면 `renderable: false`를 반환해 깨진 그래프 렌더링을 차단한다.
 * - 모든 수익률이 동일하거나 드로다운이 0%인 경우에도 0 나눗셈·`NaN` 좌표를 방지한다.
 */
export function buildPerformanceMiniCurve(
  series: readonly Pick<DailyEquityPoint, 'day' | 'cumulativeReturnPct' | 'drawdownPct'>[],
  options?: { width?: number; height?: number },
): PerformanceMiniCurveModel {
  const width = options?.width && Number.isFinite(options.width) && options.width >= 40 ? options.width : 480;
  const height = options?.height && Number.isFinite(options.height) && options.height >= 36 ? options.height : 56;
  const padX = 5;
  const returnTop = 5;
  const returnBottom = Math.round(height * 0.62);
  const ddTop = returnBottom + 4;
  const ddBottom = height - 4;

  const valid = series
    .filter(
      (pt): pt is Pick<DailyEquityPoint, 'day' | 'cumulativeReturnPct' | 'drawdownPct'> & { cumulativeReturnPct: number } =>
        typeof pt.cumulativeReturnPct === 'number' && Number.isFinite(pt.cumulativeReturnPct),
    )
    .map(pt => ({
      day: pt.day,
      cumulativeReturnPct: pt.cumulativeReturnPct,
      drawdownPct:
        typeof pt.drawdownPct === 'number' && Number.isFinite(pt.drawdownPct)
          ? Math.min(0, pt.drawdownPct)
          : 0,
    }));

  if (valid.length === 0) {
    return {
      renderable: false,
      reason: 'empty',
      width,
      height,
      returnPolyline: '',
      returnAreaPath: '',
      zeroLineY: null,
      drawdownPolyline: '',
      drawdownAreaPath: '',
      drawdownBaselineY: ddTop,
      lastPoint: null,
      points: [],
      pointCount: 0,
      startDay: null,
      endDay: null,
      latestReturnPct: null,
      latestReturnText: '관측 전',
      latestTone: '',
      maxDrawdownPct: null,
      maxDrawdownText: '미확인',
      hasDrawdown: false,
      isFlat: true,
    };
  }

  if (valid.length === 1) {
    const only = valid[0];
    const ret = formatSignedReturnPct(only.cumulativeReturnPct);
    const dd = formatDrawdownPct(only.drawdownPct);
    return {
      renderable: false,
      reason: 'single_point',
      width,
      height,
      returnPolyline: '',
      returnAreaPath: '',
      zeroLineY: null,
      drawdownPolyline: '',
      drawdownAreaPath: '',
      drawdownBaselineY: ddTop,
      lastPoint: null,
      points: [],
      pointCount: 1,
      startDay: only.day,
      endDay: only.day,
      latestReturnPct: ret.pct,
      latestReturnText: ret.text,
      latestTone: ret.tone,
      maxDrawdownPct: dd.pct,
      maxDrawdownText: dd.text,
      hasDrawdown: dd.pct < 0,
      isFlat: true,
    };
  }

  const returnValues = valid.map(pt => pt.cumulativeReturnPct);
  const minRet = Math.min(0, ...returnValues);
  const maxRet = Math.max(0, ...returnValues);
  const retSpan = maxRet - minRet;
  const isFlat = retSpan === 0;
  const returnMidY = roundCoord((returnTop + returnBottom) / 2);

  const minDd = Math.min(0, ...valid.map(pt => pt.drawdownPct));
  const maxDd = formatDrawdownPct(minDd);
  const hasDrawdown = maxDd.pct < 0;
  const innerWidth = width - padX * 2;
  const returnInnerHeight = returnBottom - returnTop;
  const ddInnerHeight = ddBottom - ddTop;

  const mapReturnY = (val: number) =>
    isFlat
      ? returnMidY
      : roundCoord(returnBottom - ((val - minRet) / retSpan) * returnInnerHeight);

  const mapDrawdownY = (dd: number) =>
    !hasDrawdown
      ? roundCoord(ddTop)
      : roundCoord(ddTop + (Math.abs(dd) / Math.abs(minDd)) * ddInnerHeight);

  const points: PerformanceMiniPoint[] = valid.map((pt, index) => ({
    day: pt.day,
    x: roundCoord(padX + (index / (valid.length - 1)) * innerWidth),
    returnY: mapReturnY(pt.cumulativeReturnPct),
    drawdownY: mapDrawdownY(pt.drawdownPct),
    cumulativeReturnPct: pt.cumulativeReturnPct,
    drawdownPct: pt.drawdownPct,
  }));

  const zeroLineY = mapReturnY(0);
  const returnPolyline = points.map(pt => `${pt.x},${pt.returnY}`).join(' ');
  const firstPt = points[0];
  const lastPt = points[points.length - 1];
  const returnAreaPath = `M ${firstPt.x},${zeroLineY} ${points.map(pt => `L ${pt.x},${pt.returnY}`).join(' ')} L ${lastPt.x},${zeroLineY} Z`;

  const drawdownBaselineY = roundCoord(ddTop);
  const drawdownPolyline = points.map(pt => `${pt.x},${pt.drawdownY}`).join(' ');
  const drawdownAreaPath = `M ${firstPt.x},${drawdownBaselineY} ${points.map(pt => `L ${pt.x},${pt.drawdownY}`).join(' ')} L ${lastPt.x},${drawdownBaselineY} Z`;

  const latestRet = formatSignedReturnPct(lastPt.cumulativeReturnPct);

  return {
    renderable: true,
    reason: 'ok',
    width,
    height,
    returnPolyline,
    returnAreaPath,
    zeroLineY,
    drawdownPolyline,
    drawdownAreaPath,
    drawdownBaselineY,
    lastPoint: lastPt,
    points,
    pointCount: points.length,
    startDay: firstPt.day,
    endDay: lastPt.day,
    latestReturnPct: latestRet.pct,
    latestReturnText: latestRet.text,
    latestTone: latestRet.tone,
    maxDrawdownPct: maxDd.pct,
    maxDrawdownText: maxDd.text,
    hasDrawdown,
    isFlat,
  };
}

/** 관심종목 스파크라인 단일 좌표 포인트. */
export interface SparklinePoint {
  x: number;
  y: number;
  value: number;
}

/** 보유 평균 매입단가 기준선의 Y축 클램프 상태. */
export type AvgLineClamp = 'none' | 'top' | 'bottom';

/** 관심종목 요약 행용 인라인 SVG 스파크라인 모델. */
export interface WatchlistSparklineModel {
  renderable: boolean;
  width: number;
  height: number;
  polyline: string;
  lastPoint: SparklinePoint | null;
  points: SparklinePoint[];
  min: number | null;
  max: number | null;
  latest: number | null;
  isFlat: boolean;
  trend: 'up' | 'down' | 'flat';
  /** 보유 평균 매입단가 점선 기준선 Y 좌표(미보유·무효 시 `null`). */
  avgLineY: number | null;
  avgPrice: number | null;
  avgClamped: AvgLineClamp;
}

/** 관심종목 스파크라인 계산 옵션. */
export interface BuildWatchlistSparklineOptions {
  width?: number;
  height?: number;
  padX?: number;
  padY?: number;
  maxPoints?: number;
  avgPrice?: number | null;
}

/**
 * `state.instruments[].history` 가격 시계열을 경량 인라인 SVG 스파크라인 좌표로 정규화한다.
 * - `NaN`·`Infinity`·0·음수 가격을 제거한 뒤 유효 양수 2개 이상일 때만 `renderable: true`를 반환한다.
 * - 평탄 시계열(`min === max`)에서도 0 나눗셈 없이 중앙 수평선을 그린다.
 * - 유효한 보유 평균 매입단가(`avgPrice > 0`)가 주어지면 스파크라인 Y축 범위 내로 클램프한 점선 기준선 좌표를 계산한다.
 */
export function buildWatchlistSparkline(
  history: readonly number[],
  options?: BuildWatchlistSparklineOptions,
): WatchlistSparklineModel {
  const width = options?.width && Number.isFinite(options.width) && options.width >= 24 ? options.width : 104;
  const height = options?.height && Number.isFinite(options.height) && options.height >= 16 ? options.height : 28;
  const padX =
    options?.padX !== undefined && Number.isFinite(options.padX) && options.padX >= 0 && options.padX * 2 < width
      ? options.padX
      : 4;
  const padY =
    options?.padY !== undefined && Number.isFinite(options.padY) && options.padY >= 0 && options.padY * 2 < height
      ? options.padY
      : 4;
  const maxPoints = options?.maxPoints && Number.isInteger(options.maxPoints) && options.maxPoints >= 2 ? options.maxPoints : 30;

  const valid = history
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0)
    .slice(-maxPoints);

  if (valid.length < 2) {
    return {
      renderable: false,
      width,
      height,
      polyline: '',
      lastPoint: null,
      points: [],
      min: valid.length === 1 ? valid[0] : null,
      max: valid.length === 1 ? valid[0] : null,
      latest: valid.length === 1 ? valid[0] : null,
      isFlat: true,
      trend: 'flat',
      avgLineY: null,
      avgPrice: null,
      avgClamped: 'none',
    };
  }

  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const span = max - min;
  const isFlat = span === 0;
  const innerWidth = Math.max(1, width - padX * 2);
  const innerHeight = Math.max(1, height - padY * 2);
  const midY = roundCoord(height / 2);

  const points: SparklinePoint[] = valid.map((value, index) => ({
    x: roundCoord(padX + (index / (valid.length - 1)) * innerWidth),
    y: isFlat ? midY : roundCoord(height - padY - ((value - min) / span) * innerHeight),
    value,
  }));

  const first = valid[0];
  const latest = valid[valid.length - 1];
  const trend: 'up' | 'down' | 'flat' = latest > first ? 'up' : latest < first ? 'down' : 'flat';

  let avgLineY: number | null = null;
  let avgPrice: number | null = null;
  let avgClamped: AvgLineClamp = 'none';

  const rawAvg = options?.avgPrice;
  if (typeof rawAvg === 'number' && Number.isFinite(rawAvg) && rawAvg > 0) {
    avgPrice = rawAvg;
    if (isFlat) {
      if (rawAvg === min) {
        avgLineY = midY;
        avgClamped = 'none';
      } else if (rawAvg > min) {
        avgLineY = roundCoord(padY);
        avgClamped = 'top';
      } else {
        avgLineY = roundCoord(height - padY);
        avgClamped = 'bottom';
      }
    } else {
      const rawY = height - padY - ((rawAvg - min) / span) * innerHeight;
      const clampedY = Math.min(height - padY, Math.max(padY, rawY));
      avgLineY = roundCoord(clampedY);
      avgClamped = rawAvg > max ? 'top' : rawAvg < min ? 'bottom' : 'none';
    }
  }

  return {
    renderable: true,
    width,
    height,
    polyline: points.map(pt => `${pt.x},${pt.y}`).join(' '),
    lastPoint: points[points.length - 1],
    points,
    min,
    max,
    latest,
    isFlat,
    trend,
    avgLineY,
    avgPrice,
    avgClamped,
  };
}

/** 실제 마스터 관심종목 시장 구분 배지. */
export type MasterMarketBadge = 'KOSPI' | 'KOSDAQ' | 'ETF';

/** 공개 종목 마스터에서 추출한 관심종목 표시 메타데이터. */
export interface MasterWatchlistMeta {
  code: string;
  name: string;
  exchange: 'KOSPI' | 'KOSDAQ';
  kind: 'stock' | 'etf';
  marketBadge: MasterMarketBadge;
  sector?: string;
  removed: boolean;
  tradingHalted: boolean;
  liquidation: boolean;
}

/** 마스터 관심종목 행 표시용 해석 결과(미매핑 시 안전 폴백). */
export interface ResolvedMasterWatchlistEntry {
  code: string;
  resolved: boolean;
  name: string | null;
  marketBadge: MasterMarketBadge | null;
  exchange: 'KOSPI' | 'KOSDAQ' | null;
  kind: 'stock' | 'etf' | null;
  removed: boolean;
  tradingHalted: boolean;
  liquidation: boolean;
}

/**
 * `GET /api/data/master` 응답 스냅샷을 종목코드 기반 O(1) 조회 맵으로 색인한다.
 * - 현행 `instruments`가 `removed` 이력보다 항상 우선한다.
 */
export function buildMasterWatchlistLookup(
  snapshot: Pick<MasterDataSnapshot, 'instruments' | 'removed'> | null | undefined,
): ReadonlyMap<string, MasterWatchlistMeta> {
  const map = new Map<string, MasterWatchlistMeta>();
  if (!snapshot) return map;

  for (const item of snapshot.removed ?? []) {
    const code = item.code?.trim();
    const name = item.name?.trim();
    if (!code || !name) continue;
    map.set(code, {
      code,
      name,
      exchange: item.exchange,
      kind: item.kind,
      marketBadge: item.kind === 'etf' ? 'ETF' : item.exchange,
      sector: item.sector,
      removed: true,
      tradingHalted: Boolean(item.tradingHalted),
      liquidation: Boolean(item.liquidation),
    });
  }

  for (const item of snapshot.instruments ?? []) {
    const code = item.code?.trim();
    const name = item.name?.trim();
    if (!code || !name) continue;
    map.set(code, {
      code,
      name,
      exchange: item.exchange,
      kind: item.kind,
      marketBadge: item.kind === 'etf' ? 'ETF' : item.exchange,
      sector: item.sector,
      removed: false,
      tradingHalted: Boolean(item.tradingHalted),
      liquidation: Boolean(item.liquidation),
    });
  }

  return map;
}

/**
 * 합성 미수록 관심종목 코드 목록에 마스터 종목명·시장 배지를 매핑한다.
 * - 오프라인·로딩 전·미수록 코드는 오류 없이 `resolved: false` 폴백 항목으로 반환한다.
 */
export function resolveMasterWatchlistEntries(
  codes: readonly string[],
  lookup: ReadonlyMap<string, MasterWatchlistMeta> | null | undefined,
): ResolvedMasterWatchlistEntry[] {
  return codes.map(code => {
    const meta = lookup?.get(code);
    if (!meta) {
      return {
        code,
        resolved: false,
        name: null,
        marketBadge: null,
        exchange: null,
        kind: null,
        removed: false,
        tradingHalted: false,
        liquidation: false,
      };
    }
    return {
      code,
      resolved: true,
      name: meta.name,
      marketBadge: meta.marketBadge,
      exchange: meta.exchange,
      kind: meta.kind,
      removed: meta.removed,
      tradingHalted: meta.tradingHalted,
      liquidation: meta.liquidation,
    };
  });
}
