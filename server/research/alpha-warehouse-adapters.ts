/**
 * AI Alpha Engine v1 — PIT 데이터 웨어하우스 순수 파서·정규화·유니버스 어댑터.
 *
 * - `tests/research-boundary.test.ts` 물리 경계를 준수하기 위해 네트워크(`fetch`), 전역 `process`,
 *   브로커·원장 모듈을 일절 참조하지 않는 순수 함수 모듈로 구성한다.
 * - 가짜(합성) 데이터 생성이나 미래 데이터 소급을 원천 배제한다:
 *   1) 원주가(`raw`)가 공개 소스에서 단독 확보되지 않으면 `rawO..rawV = null`, `adjFactor = null`, `source = 'naver_adj_only'`로 정직 표기한다.
 *   2) ETF PDF 스냅샷은 `status === 'verified'`인 레코드만 `asOfDate` 그대로 추출한다.
 *   3) OpenDART 재무 지표는 회계연도 말이 아닌 실제 공시 접수일(`rcept_dt`)을 `filingDate`로 고정한다.
 */
import {
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_PENSION_SPOT_1X_98_ETF_SPECS,
} from '../../shared/research/alpha-forward-paper-types.ts';
import {
  normalizePitIsoDate,
  type AlphaWarehouseTrack,
  type PitDailyBarDualRow,
  type PitEtfGraphRow,
  type PitFundamentalRow,
  type PitInvestorFlowRow,
  type PitMacroDailyInputRow,
  type PitUniverseMembershipRow,
} from './alpha-warehouse-store.ts';

/** 흡수합병·완전자회사 주식교환 등으로 상장폐지된 필수 복원 종목 및 2022 생존편향 감사 종목. */
export interface HistoricalAuditStockSpec {
  readonly code: string;
  readonly name: string;
  readonly knownDelisted: boolean;
  readonly note: string;
}

/**
 * `docs/research/alpha-2024-2026-40pct-report.md` 및 `alpha-2024-2026-universe.ts`와 정합된
 * 2022 고유동성 생존편향 점검·상장폐지 복원 필수 후보 30종.
 */
export const WAREHOUSE_SURVIVORSHIP_AUDIT_STOCKS: readonly HistoricalAuditStockSpec[] = Object.freeze([
  { code: '091990', name: '셀트리온헬스케어', knownDelisted: true, note: '2023.12 셀트리온 흡수합병 상장폐지' },
  { code: '000060', name: '메리츠화재', knownDelisted: true, note: '2023.02 메리츠금융지주 주식교환 상장폐지' },
  { code: '008560', name: '메리츠증권', knownDelisted: true, note: '2023.04 메리츠금융지주 주식교환 상장폐지' },
  { code: '066970', name: '엘앤에프', knownDelisted: false, note: '2024.01 KOSPI 이전상장' },
  { code: '022100', name: '포스코DX', knownDelisted: false, note: '2024.01 KOSPI 이전상장' },
  { code: '034230', name: '파라다이스', knownDelisted: false, note: '2024.06 KOSPI 이전상장' },
  { code: '112040', name: '위메이드', knownDelisted: false, note: '2022 거래대금 상위 후 급락' },
  { code: '293490', name: '카카오게임즈', knownDelisted: false, note: '2022 대형 게임주 후 급락' },
  { code: '263750', name: '펄어비스', knownDelisted: false, note: '2022 대형 게임주' },
  { code: '036570', name: '엔씨소프트', knownDelisted: false, note: '2022 대형 게임주 후 급락' },
  { code: '251270', name: '넷마블', knownDelisted: false, note: '2022 대형 게임주' },
  { code: '377300', name: '카카오페이', knownDelisted: false, note: '2022 대형 플랫폼주 후 급락' },
  { code: '323410', name: '카카오뱅크', knownDelisted: false, note: '2022 대형 금융플랫폼주' },
  { code: '302440', name: 'SK바이오사이언스', knownDelisted: false, note: '2022 백신 대형주 후 급락' },
  { code: '361610', name: 'SK아이이테크놀로지', knownDelisted: false, note: '2022 분리막 대형주 후 급락' },
  { code: '051900', name: 'LG생활건강', knownDelisted: false, note: '2022 화장품 대형주 후 급락' },
  { code: '090430', name: '아모레퍼시픽', knownDelisted: false, note: '2022 화장품 대형주' },
  { code: '034220', name: 'LG디스플레이', knownDelisted: false, note: '2022 디스플레이 대형주' },
  { code: '011790', name: 'SKC', knownDelisted: false, note: '2022 소재 대형주' },
  { code: '278280', name: '천보', knownDelisted: false, note: '2022 2차전지 소재 상위 후 급락' },
  { code: '020560', name: '아시아나항공', knownDelisted: false, note: '2022 항공 거래대금 상위' },
  { code: '011170', name: '롯데케미칼', knownDelisted: false, note: '2022 석유화학 대형주 후 급락' },
  { code: '009830', name: '한화솔루션', knownDelisted: false, note: '2022 태양광 거래대금 상위' },
  { code: '028300', name: 'HLB', knownDelisted: false, note: '2022 코스닥 바이오 거래대금 상위' },
  { code: '010950', name: 'S-Oil', knownDelisted: false, note: '2022 정유 대형주' },
  { code: '011200', name: 'HMM', knownDelisted: false, note: '2022 해운 거래대금 상위' },
  { code: '003490', name: '대한항공', knownDelisted: false, note: '2022 항공 대형주' },
  { code: '034020', name: '두산에너빌리티', knownDelisted: false, note: '2022 원전 거래대금 상위' },
  { code: '196170', name: '알테오젠', knownDelisted: false, note: '2022 거래대금 순위 대조용' },
  { code: '003230', name: '삼양식품', knownDelisted: false, note: '2022 거래대금 순위 대조용' },
]);

/** 마스터 후보 입력 행 (로컬 `4304/api/data/master` 및 KRX/DWS 마스터 통합 표현). */
export interface MasterInstrumentCandidateInput {
  code: string;
  name: string;
  group?: string;
  kind?: string;
  exchange?: string;
  liquidation?: boolean;
  isKospi200?: boolean;
  isKosdaq150?: boolean;
  approxMarketCapKrw?: number | null;
}

/** 선정된 유니버스 단일 종목 메타데이터. */
export interface PlannedUniverseSymbol {
  code: string;
  name: string;
  track: AlphaWarehouseTrack;
  isDelisted: boolean;
  approxMarketCapKrw: number | null;
}

const SIX_DIGIT_CODE_RE = /^\d{6}$/;

function isExcludedCommonStockName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed.includes('스팩') || trimmed.includes('SPAC')) return true;
  if (
    trimmed.endsWith('우') ||
    trimmed.endsWith('우B') ||
    trimmed.endsWith('우C') ||
    trimmed.endsWith('(전환)')
  ) {
    return true;
  }
  return false;
}

/**
 * 듀얼 트랙 300+종 유니버스(`krx_stock_s` 보통주 200~250종 + 상폐 복원, `krx_etf_e` 연금적격 실물 1x ETF 98종)를 결정론적으로 구성한다.
 *
 * ### 생존 편향(Survivorship Bias) 정직 고지 (`M4`)
 * - 본 유니버스는 현재 KRX/DWS 마스터(KOSPI200·KOSDAQ150·시총 상위 보통주)에 2022년 고유동성 생존편향 감사 30종 및
 *   흡수합병·주식교환 상장폐지 복원 3종(`091990`, `000060`, `008560`), 동결 연금적격 실물 1x ETF 98종을 결합한
 *   **부분 생존편향 완화 유니버스**이며, 2021~2026년 중 상장폐지된 전 종목 전수 아카이브가 아니다.
 * - `isDelisted` 플래그는 현재 시점 기준의 정적 메타데이터(집계·감사용)이므로 과거 시점 ML 피처로 직접 투입해서는 안 된다.
 */
export function buildDualTrackUniversePlan(params: {
  masterInstruments: readonly MasterInstrumentCandidateInput[];
  removedCodes?: ReadonlySet<string>;
  includeTrackS?: boolean;
  includeTrackE?: boolean;
  targetTrackSCount?: number;
}): PlannedUniverseSymbol[] {
  const includeS = params.includeTrackS !== false;
  const includeE = params.includeTrackE !== false;
  const targetS = Math.max(40, Math.min(350, Math.trunc(params.targetTrackSCount ?? 230)));
  const removed = params.removedCodes ?? new Set<string>();

  const activeByCode = new Map<string, MasterInstrumentCandidateInput>();
  for (const item of params.masterInstruments) {
    const code = item.code.trim();
    if (SIX_DIGIT_CODE_RE.test(code)) {
      activeByCode.set(code, item);
    }
  }

  const etf98Set = new Set(FROZEN_PENSION_SPOT_1X_98_ETF_SPECS.map((s) => s.code));
  const selected: PlannedUniverseSymbol[] = [];

  if (includeS) {
    const stockMap = new Map<string, PlannedUniverseSymbol>();

    // 1) 상폐 복원 3종 + 2022 생존편향 감사 30종 우선 편입
    for (const audit of WAREHOUSE_SURVIVORSHIP_AUDIT_STOCKS) {
      if (etf98Set.has(audit.code)) continue;
      const active = activeByCode.get(audit.code);
      const isDelisted =
        audit.knownDelisted ||
        removed.has(audit.code) ||
        (activeByCode.size > 0 && !active) ||
        Boolean(active?.liquidation);
      stockMap.set(audit.code, {
        code: audit.code,
        name: active?.name?.trim() || audit.name,
        track: 'krx_stock_s',
        isDelisted,
        approxMarketCapKrw: active?.approxMarketCapKrw ?? null,
      });
    }

    // 2) 2022 연간 거래대금 Top 40 고정 보통주 편입
    for (const top of FROZEN_2022_TOP40_STOCK_SPECS) {
      if (stockMap.has(top.code) || etf98Set.has(top.code)) continue;
      const active = activeByCode.get(top.code);
      const isDelisted =
        removed.has(top.code) ||
        (activeByCode.size > 0 && !active) ||
        Boolean(active?.liquidation);
      stockMap.set(top.code, {
        code: top.code,
        name: active?.name?.trim() || top.name,
        track: 'krx_stock_s',
        isDelisted,
        approxMarketCapKrw: active?.approxMarketCapKrw ?? null,
      });
    }

    // 3) 마스터 내 보통주(`group === 'ST'` 또는 `kind === 'stock'`)를 지수 편입·시총 순으로 정렬해 목표 수(기본 230종)까지 충원
    const extraCandidates = params.masterInstruments
      .filter((m) => {
        const code = m.code.trim();
        if (!SIX_DIGIT_CODE_RE.test(code)) return false;
        if (stockMap.has(code) || etf98Set.has(code)) return false;
        if (m.liquidation) return false;
        const isStock = m.group ? m.group === 'ST' : m.kind === 'stock' || m.kind === undefined;
        if (!isStock) return false;
        if (isExcludedCommonStockName(m.name)) return false;
        return true;
      })
      .sort((a, b) => {
        const tierA = a.isKospi200 ? 2 : a.isKosdaq150 ? 1 : 0;
        const tierB = b.isKospi200 ? 2 : b.isKosdaq150 ? 1 : 0;
        if (tierA !== tierB) return tierB - tierA;
        const capA = a.approxMarketCapKrw ?? 0;
        const capB = b.approxMarketCapKrw ?? 0;
        if (capA !== capB) return capB - capA;
        return a.code.localeCompare(b.code);
      });

    for (const cand of extraCandidates) {
      if (stockMap.size >= targetS) break;
      const code = cand.code.trim();
      stockMap.set(code, {
        code,
        name: cand.name.trim(),
        track: 'krx_stock_s',
        isDelisted: removed.has(code),
        approxMarketCapKrw: cand.approxMarketCapKrw ?? null,
      });
    }

    selected.push(
      ...[...stockMap.values()].sort((a, b) => a.code.localeCompare(b.code)),
    );
  }

  if (includeE) {
    const etfRows: PlannedUniverseSymbol[] = FROZEN_PENSION_SPOT_1X_98_ETF_SPECS.map(
      (spec): PlannedUniverseSymbol => {
        const active = activeByCode.get(spec.code);
        const isDelisted =
          removed.has(spec.code) || Boolean(active?.liquidation);
        return {
          code: spec.code,
          name: active?.name?.trim() || spec.name,
          track: 'krx_etf_e',
          isDelisted,
          approxMarketCapKrw: active?.approxMarketCapKrw ?? null,
        };
      },
    ).sort((a, b) => a.code.localeCompare(b.code));
    selected.push(...etfRows);
  }

  return selected;
}

/** `[fromDate, toDate]` 구간에 걸친 모든 분기(`YYYYQ1..Q4`)와 각 분기 시작일·종료일을 열거한다. */
export function enumeratePitQuarters(
  fromDate: string,
  toDate: string,
): Array<{ quarter: string; startDate: string; endDate: string; prevQuarterStart: string }> {
  const normFrom = normalizePitIsoDate(fromDate, 'fromDate');
  const normTo = normalizePitIsoDate(toDate, 'toDate');
  if (normFrom > normTo) return [];

  const startYear = Number(normFrom.slice(0, 4));
  const endYear = Number(normTo.slice(0, 4));
  const bounds: ReadonlyArray<{ q: number; startMd: string; endMd: string }> = [
    { q: 1, startMd: '01-01', endMd: '03-31' },
    { q: 2, startMd: '04-01', endMd: '06-30' },
    { q: 3, startMd: '07-01', endMd: '09-30' },
    { q: 4, startMd: '10-01', endMd: '12-31' },
  ];

  const out: Array<{ quarter: string; startDate: string; endDate: string; prevQuarterStart: string }> = [];
  for (let y = startYear; y <= endYear; y += 1) {
    for (const b of bounds) {
      const startDate = `${y}-${b.startMd}`;
      const endDate = `${y}-${b.endMd}`;
      if (endDate < normFrom || startDate > normTo) continue;
      const prevYear = b.q === 1 ? y - 1 : y;
      const prevQ = b.q === 1 ? 4 : b.q - 1;
      const prevMd = bounds[prevQ - 1]!.startMd;
      out.push({
        quarter: `${y}Q${b.q}`,
        startDate,
        endDate,
        prevQuarterStart: `${prevYear}-${prevMd}`,
      });
    }
  }
  return out;
}

/** `pit_universe_membership` 수집 메타데이터(`warehouse_collection_runs.summary_json` 기록용, `M4`). */
export interface UniverseSurvivorshipAuditSummary {
  selectionBasis: string;
  survivorshipCaveat: true;
  survivorshipNote: string;
  isDelistedFlagSemantics: string;
  historicalMarketCapPolicy: 'pit_only_else_null';
  trackSCount: number;
  trackECount: number;
  delistedRestoredCount: number;
}

/** 유니버스 선정 기준과 생존 편향 제약을 정직하게 기술한 메타데이터 객체를 생성한다(`M4`). */
export function buildUniverseSurvivorshipSummary(params: {
  masterSourceLabel: string;
  trackSCount: number;
  trackECount: number;
  delistedRestoredCount: number;
}): UniverseSurvivorshipAuditSummary {
  return {
    selectionBasis: `${params.masterSourceLabel} + 2022_survivorship_audit_30 + delisted_restored_3(091990,000060,008560) + frozen_pension_spot1x_etf_98`,
    survivorshipCaveat: true,
    survivorshipNote:
      '현재 마스터(KOSPI200/KOSDAQ150/시총 상위) 기반 후보 풀에 2022 감사 30종과 흡수합병·주식교환 상폐 3종을 복원 결합한 부분 완화 유니버스이며 2021~2026 전 상장폐지 종목 전수 아카이브가 아님',
    isDelistedFlagSemantics:
      '현재 시점 기준 정적 상폐 여부 메타 플래그(통계·감사용)이며 미래 상폐 정보를 포함하므로 과거 시점 ML 예측 피처 입력으로 직접 사용 금지',
    historicalMarketCapPolicy: 'pit_only_else_null',
    trackSCount: params.trackSCount,
    trackECount: params.trackECount,
    delistedRestoredCount: params.delistedRestoredCount,
  };
}

/**
 * 수집된 일봉 시계열과 유니버스 플랜으로부터 분기별 Point-in-Time 유니버스 멤버십 레코드를 생성한다.
 * - `adv20Krw`(`Minor 6`): 반드시 해당 분기 시작일 이전(`bar.date < quarterStartDate`) 직전 최대 20거래일만 사용하며,
 *   20거래일 전 구간에 원주가(`raw`)가 존재할 때만 일관되게 `rawC * rawV`를 사용하고 하나라도 결측이면 전 구간 `adjC * adjV`로 통일한다(행별 혼용 금지).
 * - `marketCap`(`M4`): 해당 분기 시작일 직전의 검증된 PIT 시가총액 맵(`pitMarketCapByQuarterCode`)이 명시 제공된 경우에만 기록하며,
 *   현재 마스터 스냅샷 시가총액(`approxMarketCapKrw`)을 과거 분기에 절대 복사하지 않고 `null`로 저장한다.
 * - 상장 이전 분기(`firstBarDate > quarterEndDate`) 및 상장폐지 완료 이후 분기(`isDelisted && lastActiveBarDate < quarterStartDate`, `Minor 11`)는 제외한다.
 */
export function derivePitQuarterlyUniverseRows(params: {
  symbols: readonly PlannedUniverseSymbol[];
  barsByCode: ReadonlyMap<string, readonly PitDailyBarDualRow[]>;
  fromDate: string;
  toDate: string;
  pitMarketCapByQuarterCode?: ReadonlyMap<string, number>;
}): PitUniverseMembershipRow[] {
  const quarters = enumeratePitQuarters(params.fromDate, params.toDate);
  if (quarters.length === 0) return [];

  const out: PitUniverseMembershipRow[] = [];
  for (const sym of params.symbols) {
    const allBars = [...(params.barsByCode.get(sym.code) ?? [])].sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    const activeBars = allBars.filter((b) => !b.halted && b.adjV > 0 && b.adjC > 0);
    const firstBarDate = allBars[0]?.date ?? null;
    const lastActiveBarDate = activeBars.at(-1)?.date ?? allBars.at(-1)?.date ?? null;

    for (const q of quarters) {
      if (firstBarDate !== null && firstBarDate > q.endDate) {
        continue;
      }
      // Minor 11: 분기 시작일(`q.startDate`) 이전에 이미 최종 유효 거래가 종료된 상폐 종목은 해당 분기부터 즉시 제외
      if (sym.isDelisted && lastActiveBarDate !== null && lastActiveBarDate < q.startDate) {
        continue;
      }

      // 분기 시작일 직전(strictly `< q.startDate`) 유효 거래일 최대 20개 추출
      const trailingBars: PitDailyBarDualRow[] = [];
      for (let i = activeBars.length - 1; i >= 0 && trailingBars.length < 20; i -= 1) {
        const b = activeBars[i]!;
        if (b.date < q.startDate) {
          trailingBars.push(b);
        }
      }

      let adv20Krw: number | null = null;
      if (trailingBars.length > 0) {
        const useConsistentRaw = trailingBars.every(
          (b) => b.rawC !== null && b.rawV !== null && b.rawC > 0 && b.rawV > 0,
        );
        const sumTv = useConsistentRaw
          ? trailingBars.reduce((acc, b) => acc + b.rawC! * b.rawV!, 0)
          : trailingBars.reduce((acc, b) => acc + b.adjC * b.adjV, 0);
        adv20Krw = sumTv / trailingBars.length;
      }

      // M4: 현재 스냅샷 시총(approxMarketCapKrw) 소급 복사 원천 차단 — 검증된 PIT 시총이 없으면 항상 null
      const pitMcap = params.pitMarketCapByQuarterCode?.get(`${q.quarter}:${sym.code}`);
      const marketCap =
        typeof pitMcap === 'number' && Number.isFinite(pitMcap) && pitMcap > 0 ? pitMcap : null;

      out.push({
        asOfQuarter: q.quarter,
        code: sym.code,
        track: sym.track,
        adv20Krw,
        marketCap,
        isDelisted: sym.isDelisted,
      });
    }
  }

  return out;
}

/** 수정주가 단건 파싱 DTO. */
export interface ParsedAdjustedDailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  foreignExhaustPct: number | null;
}

/** 원주가(`raw`) 단건 파싱 DTO. */
export interface ParsedRawDailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function parseLooseNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[,%\s+]/g, '').trim();
    if (!cleaned || cleaned === '-') return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * 네이버 금융 일봉 차트 JSON(`api.stock.naver.com/chart/domestic/item/{code}/day`)을 파싱한다.
 */
export function parseNaverAdjustedChartJson(payload: unknown): ParsedAdjustedDailyBar[] {
  if (!Array.isArray(payload)) return [];
  const byDate = new Map<string, ParsedAdjustedDailyBar>();
  for (const item of payload) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawDate = typeof rec.localDate === 'string' ? rec.localDate.trim() : '';
    if (!rawDate) continue;
    let date: string;
    try {
      date = normalizePitIsoDate(rawDate);
    } catch {
      continue;
    }
    const close = parseLooseNumber(rec.closePrice);
    const open = parseLooseNumber(rec.openPrice) ?? 0;
    const high = parseLooseNumber(rec.highPrice) ?? 0;
    const low = parseLooseNumber(rec.lowPrice) ?? 0;
    const volume = parseLooseNumber(rec.accumulatedTradingVolume) ?? 0;
    if (close === null || close <= 0 || open < 0 || high < 0 || low < 0 || volume < 0) continue;
    const foreignExhaustPct = parseLooseNumber(rec.foreignRetentionRate);
    byDate.set(date, {
      date,
      open,
      high,
      low,
      close,
      volume,
      foreignExhaustPct:
        foreignExhaustPct !== null && foreignExhaustPct >= 0 && foreignExhaustPct <= 100
          ? foreignExhaustPct
          : null,
    });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 네이버 모바일 일별 시세 JSON(`m.stock.naver.com/api/stock/{code}/price`) 원주가(`raw`) 페이지를 파싱한다.
 */
export function parseNaverUnadjustedPricePageJson(payload: unknown): ParsedRawDailyBar[] {
  if (!Array.isArray(payload)) return [];
  const byDate = new Map<string, ParsedRawDailyBar>();
  for (const item of payload) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawDate = typeof rec.localTradedAt === 'string' ? rec.localTradedAt.trim() : '';
    if (!rawDate) continue;
    let date: string;
    try {
      date = normalizePitIsoDate(rawDate);
    } catch {
      continue;
    }
    const close = parseLooseNumber(rec.closePrice);
    const open = parseLooseNumber(rec.openPrice) ?? 0;
    const high = parseLooseNumber(rec.highPrice) ?? 0;
    const low = parseLooseNumber(rec.lowPrice) ?? 0;
    const volume = parseLooseNumber(rec.accumulatedTradingVolume) ?? 0;
    if (close === null || close <= 0 || open < 0 || high < 0 || low < 0 || volume < 0) continue;
    byDate.set(date, { date, open, high, low, close, volume });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * `adjusted` 시세와 `raw` 시세를 `(code, date)` 기준으로 결합해 `PitDailyBarDualRow[]`를 생성한다.
 * - 원주가(`raw`)가 해당 일자에 실제로 존재할 때만 `rawO..rawV`와 `adjFactor = adjC / rawC`를 채운다.
 * - 원주가가 부재하면 절대 `adj`를 복사해 가짜 `raw`를 만들지 않고 `rawO..rawV = null`, `adjFactor = null`,
 *   `source = '${adjProvider}_adj_only'`로 정직하게 구분한다.
 */
export function mergeDualDailyBars(params: {
  code: string;
  adjustedBars: readonly ParsedAdjustedDailyBar[];
  rawBars: readonly ParsedRawDailyBar[];
  fromDate: string;
  toDate: string;
  adjProvider?: 'naver' | 'kis';
  rawProvider?: 'naver' | 'kis';
}): PitDailyBarDualRow[] {
  const normFrom = normalizePitIsoDate(params.fromDate, 'fromDate');
  const normTo = normalizePitIsoDate(params.toDate, 'toDate');
  const adjProvider = params.adjProvider ?? 'naver';
  const rawProvider = params.rawProvider ?? 'naver';

  const rawByDate = new Map<string, ParsedRawDailyBar>();
  for (const r of params.rawBars) {
    rawByDate.set(normalizePitIsoDate(r.date), r);
  }

  const out: PitDailyBarDualRow[] = [];
  for (const adj of params.adjustedBars) {
    const date = normalizePitIsoDate(adj.date);
    if (date < normFrom || date > normTo) continue;

    const raw = rawByDate.get(date);
    const adjHalted = adj.open === 0 && adj.high === 0 && adj.low === 0 && adj.volume === 0;
    const rawHalted =
      raw !== undefined &&
      ((raw.open === 0 && raw.high === 0 && raw.low === 0 && raw.volume === 0) || raw.volume === 0);
    const halted = adjHalted || (adj.volume === 0 && rawHalted);

    if (raw) {
      const adjFactor = raw.close > 0 ? adj.close / raw.close : null;
      const dualSource =
        adjProvider === rawProvider
          ? `${adjProvider}_dual_raw_adj`
          : `${rawProvider}_raw_${adjProvider}_adj`;
      out.push({
        code: params.code,
        date,
        rawO: raw.open,
        rawH: raw.high,
        rawL: raw.low,
        rawC: raw.close,
        rawV: raw.volume,
        adjO: adj.open,
        adjH: adj.high,
        adjL: adj.low,
        adjC: adj.close,
        adjV: adj.volume,
        adjFactor,
        halted,
        source: dualSource,
      });
    } else {
      out.push({
        code: params.code,
        date,
        rawO: null,
        rawH: null,
        rawL: null,
        rawC: null,
        rawV: null,
        adjO: adj.open,
        adjH: adj.high,
        adjL: adj.low,
        adjC: adj.close,
        adjV: adj.volume,
        adjFactor: null,
        halted,
        source: `${adjProvider}_adj_only`,
      });
    }
  }

  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** KIS `FHKST01010900` 응답 행 최소 계약 (`KisInvestorDailyFlowRow` 구조 호환). */
export interface KisFlowRowLike {
  code: string;
  date: string;
  close: number | null;
  foreignNetBuyQty: number | null;
  instNetBuyQty: number | null;
  retailNetBuyQty: number | null;
  foreignNetBuyAmount: number | null;
  instNetBuyAmount: number | null;
  retailNetBuyAmount: number | null;
  programNetBuyQty: number | null;
  programNetBuyAmount: number | null;
  pensionNetBuyQty: number | null;
  pensionNetBuyAmount: number | null;
}

const KIS_FLOW_AMOUNT_UNIT_KRW = 1_000_000; // FHKST01010900 `*_ntby_tr_pbmn` 단위: 백만 원

function resolveKisNetKrw(
  amountMillionKrw: number | null,
  qty: number | null,
  closeKrw: number | null,
): number | null {
  if (amountMillionKrw !== null && Number.isFinite(amountMillionKrw)) {
    return amountMillionKrw * KIS_FLOW_AMOUNT_UNIT_KRW;
  }
  if (
    qty !== null &&
    Number.isFinite(qty) &&
    closeKrw !== null &&
    Number.isFinite(closeKrw) &&
    closeKrw > 0
  ) {
    return qty * closeKrw;
  }
  return null;
}

/**
 * KIS `FHKST01010900` 행 배열을 원화(`KRW`) 기준 `PitInvestorFlowRow[]`로 변환한다.
 */
export function convertKisFlowRowsToPit(
  rows: readonly KisFlowRowLike[],
  options?: { fromDate?: string; toDate?: string },
): PitInvestorFlowRow[] {
  const normFrom = options?.fromDate ? normalizePitIsoDate(options.fromDate) : null;
  const normTo = options?.toDate ? normalizePitIsoDate(options.toDate) : null;
  const out: PitInvestorFlowRow[] = [];

  for (const r of rows) {
    const date = normalizePitIsoDate(r.date);
    if (normFrom && date < normFrom) continue;
    if (normTo && date > normTo) continue;
    out.push({
      code: r.code.trim(),
      date,
      foreignNetKrw: resolveKisNetKrw(r.foreignNetBuyAmount, r.foreignNetBuyQty, r.close),
      instNetKrw: resolveKisNetKrw(r.instNetBuyAmount, r.instNetBuyQty, r.close),
      pensionNetKrw: resolveKisNetKrw(r.pensionNetBuyAmount, r.pensionNetBuyQty, r.close),
      retailNetKrw: resolveKisNetKrw(r.retailNetBuyAmount, r.retailNetBuyQty, r.close),
      programNetKrw: resolveKisNetKrw(r.programNetBuyAmount, r.programNetBuyQty, r.close),
      foreignExhaustPct: null,
      source: 'kis_fhkst01010900',
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 네이버 금융 투자자별 매매동향 페이지 JSON(`m.stock.naver.com/api/stock/{code}/trend`)을 파싱한다.
 */
export function parseNaverTrendPageJson(
  code: string,
  payload: unknown,
): PitInvestorFlowRow[] {
  if (!Array.isArray(payload)) return [];
  const normCode = code.trim();
  const byDate = new Map<string, PitInvestorFlowRow>();

  for (const item of payload) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawDate = typeof rec.bizdate === 'string' ? rec.bizdate.trim() : '';
    if (!rawDate) continue;
    let date: string;
    try {
      date = normalizePitIsoDate(rawDate);
    } catch {
      continue;
    }
    const close = parseLooseNumber(rec.closePrice);
    const foreignQty = parseLooseNumber(rec.foreignerPureBuyQuant);
    const instQty = parseLooseNumber(rec.organPureBuyQuant);
    const retailQty = parseLooseNumber(rec.individualPureBuyQuant);
    const foreignHold = parseLooseNumber(rec.foreignerHoldRatio);

    if (close === null || close <= 0) {
      // 종가가 확정되지 않은 장전/미결 스텁 행 또는 상폐 후 정리 스텁(`closePrice: '-'`)은 제외(M2)
      continue;
    }

    const foreignNetKrw = foreignQty !== null ? foreignQty * close : null;
    const instNetKrw = instQty !== null ? instQty * close : null;
    const retailNetKrw = retailQty !== null ? retailQty * close : null;
    const foreignExhaustPct =
      foreignHold !== null && foreignHold >= 0 && foreignHold <= 100 ? foreignHold : null;

    if (
      foreignNetKrw === null &&
      instNetKrw === null &&
      retailNetKrw === null &&
      foreignExhaustPct === null
    ) {
      continue;
    }

    byDate.set(date, {
      code: normCode,
      date,
      foreignNetKrw,
      instNetKrw,
      pensionNetKrw: null,
      retailNetKrw,
      programNetKrw: null,
      foreignExhaustPct,
      source: 'naver_trend_krw',
    });
  }

  return [...byDate.values()]
    .filter(
      (r) =>
        r.foreignNetKrw !== null ||
        r.instNetKrw !== null ||
        r.pensionNetKrw !== null ||
        r.retailNetKrw !== null ||
        r.programNetKrw !== null ||
        r.foreignExhaustPct !== null,
    )
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 공개 소스(네이버 5년+ 투자자 수급 + 일봉 외인소진율)와 KIS `FHKST01010900` 수급을 병합한다.
 * - KIS 응답이 존재하는 최근 거래일은 KIS 원화 거래대금을 우선하되, `foreignExhaustPct`를 보강한다.
 * - KIS `fallbackRecommended: true` 또는 과거 구간은 공개 소스 수급으로 결측 없이 채운다.
 */
export function mergeInvestorFlowRows(params: {
  code: string;
  publicRows: readonly PitInvestorFlowRow[];
  kisRows?: readonly PitInvestorFlowRow[];
  foreignExhaustByDate?: ReadonlyMap<string, number>;
  fromDate: string;
  toDate: string;
}): PitInvestorFlowRow[] {
  const normFrom = normalizePitIsoDate(params.fromDate, 'fromDate');
  const normTo = normalizePitIsoDate(params.toDate, 'toDate');
  const byDate = new Map<string, PitInvestorFlowRow>();

  for (const p of params.publicRows) {
    const date = normalizePitIsoDate(p.date);
    if (date < normFrom || date > normTo) continue;
    const chartExhaust = params.foreignExhaustByDate?.get(date) ?? null;
    byDate.set(date, {
      ...p,
      code: params.code,
      date,
      foreignExhaustPct: p.foreignExhaustPct ?? chartExhaust,
    });
  }

  for (const k of params.kisRows ?? []) {
    const date = normalizePitIsoDate(k.date);
    if (date < normFrom || date > normTo) continue;
    const prev = byDate.get(date);
    const chartExhaust = params.foreignExhaustByDate?.get(date) ?? null;
    const mergedExhaust = k.foreignExhaustPct ?? prev?.foreignExhaustPct ?? chartExhaust;
    byDate.set(date, {
      code: params.code,
      date,
      foreignNetKrw: k.foreignNetKrw ?? prev?.foreignNetKrw ?? null,
      instNetKrw: k.instNetKrw ?? prev?.instNetKrw ?? null,
      pensionNetKrw: k.pensionNetKrw ?? prev?.pensionNetKrw ?? null,
      retailNetKrw: k.retailNetKrw ?? prev?.retailNetKrw ?? null,
      programNetKrw: k.programNetKrw ?? prev?.programNetKrw ?? null,
      foreignExhaustPct: mergedExhaust,
      source: prev || chartExhaust !== null ? 'kis_fhkst01010900+naver_exhaust' : k.source,
    });
  }

  return [...byDate.values()]
    .filter(
      (r) =>
        r.foreignNetKrw !== null ||
        r.instNetKrw !== null ||
        r.pensionNetKrw !== null ||
        r.retailNetKrw !== null ||
        r.programNetKrw !== null ||
        r.foreignExhaustPct !== null,
    )
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * FRED 공식 CSV 원문(`DATE,VALUE` 또는 `observation_date,<SERIES>`)을 파싱해 `PitMacroDailyInputRow[]`로 변환한다.
 */
export function parseFredCsvToPitMacroRows(params: {
  seriesId: string;
  csvText: string;
  fromDate?: string;
  toDate?: string;
  source?: string;
}): PitMacroDailyInputRow[] {
  const seriesId = params.seriesId.trim().toUpperCase();
  const normFrom = params.fromDate ? normalizePitIsoDate(params.fromDate) : null;
  const normTo = params.toDate ? normalizePitIsoDate(params.toDate) : null;
  const source = params.source?.trim() || 'fred_csv';

  const lines = params.csvText.split(/\r?\n/);
  const byDate = new Map<string, PitMacroDailyInputRow>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || i === 0) continue;
    const commaIdx = line.indexOf(',');
    if (commaIdx <= 0) continue;
    const rawDate = line.slice(0, commaIdx).trim();
    const rawVal = line.slice(commaIdx + 1).trim();
    if (!rawVal || rawVal === '.' || rawVal === 'ND') continue;
    let date: string;
    try {
      date = normalizePitIsoDate(rawDate);
    } catch {
      continue;
    }
    if (normFrom && date < normFrom) continue;
    if (normTo && date > normTo) continue;
    const value = Number(rawVal);
    if (!Number.isFinite(value)) continue;
    byDate.set(date, {
      date,
      seriesId,
      value,
      source,
    });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * `GET /api/data/etf-pdf?includeConstituents=1&codes=...` 응답 JSON에서
 * 오직 `status === 'verified'`인 스냅샷만 `asOfDate` 그대로 추출한다 (과거 소급 절대 금지).
 */
export function extractVerifiedEtfGraphRows(payload: unknown): PitEtfGraphRow[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const root = payload as Record<string, unknown>;
  if (!Array.isArray(root.snapshots)) return [];

  const dedup = new Map<string, PitEtfGraphRow>();
  for (const snapEntry of root.snapshots) {
    if (typeof snapEntry !== 'object' || snapEntry === null) continue;
    const entry = snapEntry as Record<string, unknown>;
    const verified = entry.latestVerified;
    if (typeof verified !== 'object' || verified === null) continue;
    const vRec = verified as Record<string, unknown>;
    if (vRec.status !== 'verified') continue;

    const rawEtfCode =
      typeof vRec.etfCode === 'string'
        ? vRec.etfCode.trim()
        : typeof entry.etfCode === 'string'
          ? entry.etfCode.trim()
          : '';
    const rawAsOf = typeof vRec.asOfDate === 'string' ? vRec.asOfDate.trim() : '';
    if (!SIX_DIGIT_CODE_RE.test(rawEtfCode) || !rawAsOf) continue;

    let asOfDate: string;
    try {
      asOfDate = normalizePitIsoDate(rawAsOf);
    } catch {
      continue;
    }

    const sourceKind =
      typeof vRec.sourceKind === 'string' && vRec.sourceKind.trim()
        ? `etf_pdf_${vRec.sourceKind.trim()}`
        : 'etf_pdf_verified';

    const constituents = Array.isArray(entry.constituents) ? entry.constituents : [];
    for (const cItem of constituents) {
      if (typeof cItem !== 'object' || cItem === null) continue;
      const cRec = cItem as Record<string, unknown>;
      const constituentCode = typeof cRec.code === 'string' ? cRec.code.trim().toUpperCase() : '';
      const weight = typeof cRec.weight === 'number' ? cRec.weight : parseLooseNumber(cRec.weight);
      if (!constituentCode || weight === null || !Number.isFinite(weight) || weight <= 0) continue;
      const key = `${asOfDate}:${rawEtfCode}:${constituentCode}`;
      dedup.set(key, {
        asOfDate,
        etfCode: rawEtfCode,
        constituentCode,
        weight,
        source: sourceKind,
      });
    }
  }

  return [...dedup.values()].sort((a, b) => {
    if (a.asOfDate !== b.asOfDate) return a.asOfDate.localeCompare(b.asOfDate);
    if (a.etfCode !== b.etfCode) return a.etfCode.localeCompare(b.etfCode);
    return a.constituentCode.localeCompare(b.constituentCode);
  });
}

/** OpenDART 정기보고서 공시 및 단일회사 주요계정 입력 DTO. */
export interface OpenDartFilingAccountInput {
  /** 6자리 종목코드 */
  code: string;
  /** 실제 DART 공시 접수일 (`rcept_dt`, `YYYYMMDD` 또는 `YYYY-MM-DD`) — Look-Ahead 방지의 핵심 키 */
  rceptDt: string;
  /** 사업연도 (`bsns_year`, 예: `'2024'`) */
  bsnsYear: string;
  /** 보고서 코드 (`reprt_code`: `'11013'` 1Q, `'11012'` 반기, `'11014'` 3Q, `'11011'` 사업보고서) */
  reprtCode: string;
  /** 당기 매출액 (원) */
  revenueCurrent?: number | null;
  /** 전기 매출액 (원) */
  revenuePrior?: number | null;
  /** 당기 지배주주순이익 또는 당기순이익 (원) */
  netIncomeCurrent?: number | null;
  /** 연율화 순이익 (원, 선택: 분기/반기/3분기 보고서의 ROE·PER 계절성 보정용; 미제공 시 `netIncomeCurrent` 사용) */
  netIncomeAnnualized?: number | null;
  /** 전기 당기순이익 (원) */
  netIncomePrior?: number | null;
  /** 자본총계 (원) */
  totalEquity?: number | null;
  /** 공시 시점 시가총액 (원, 선택: 제공 시 공시일 기준 trailing/annualized PER·PBR 계산) */
  marketCapAtFiling?: number | null;
}

function reprtCodeToQuarterSuffix(reprtCode: string): string {
  switch (reprtCode.trim()) {
    case '11013':
      return 'Q1';
    case '11012':
      return 'Q2';
    case '11014':
      return 'Q3';
    case '11011':
      return 'FY';
    default:
      return reprtCode.trim();
  }
}

/**
 * OpenDART 정기공시 접수일(`rcept_dt`) 기반 재무 원천 데이터를 `PitFundamentalRow`로 정규화한다.
 * - 회계기간 종료일(예: `2024-12-31`)이 아니라 실제 DART 공시 접수일(예: `2025-03-18`)만 `filingDate`로 저장한다.
 */
export function buildPitFundamentalRowFromOpenDart(
  input: OpenDartFilingAccountInput,
): PitFundamentalRow {
  const filingDate = normalizePitIsoDate(input.rceptDt, 'opendart.rceptDt');
  const year = input.bsnsYear.trim();
  if (!/^\d{4}$/.test(year)) {
    throw new Error(`opendart.bsnsYear 형식이 올바르지 않습니다('${input.bsnsYear}').`);
  }
  const fiscalPeriod = `${year}${reprtCodeToQuarterSuffix(input.reprtCode)}`;

  const eq = input.totalEquity ?? null;
  const niCur = input.netIncomeCurrent ?? null;
  const niAnn = input.netIncomeAnnualized ?? niCur;
  const niPrev = input.netIncomePrior ?? null;
  const revCur = input.revenueCurrent ?? null;
  const revPrev = input.revenuePrior ?? null;
  const mcap = input.marketCapAtFiling ?? null;

  const roe =
    eq !== null && eq > 0 && niAnn !== null && Number.isFinite(niAnn) ? niAnn / eq : null;
  const revenueGrowth =
    revPrev !== null && revPrev > 0 && revCur !== null && Number.isFinite(revCur)
      ? (revCur - revPrev) / revPrev
      : null;
  const epsGrowth =
    niPrev !== null && niPrev > 0 && niCur !== null && Number.isFinite(niCur)
      ? (niCur - niPrev) / niPrev
      : null;
  const per =
    mcap !== null && mcap > 0 && niAnn !== null && niAnn > 0 ? mcap / niAnn : null;
  const pbr =
    mcap !== null && mcap > 0 && eq !== null && eq > 0 ? mcap / eq : null;

  return {
    code: input.code.trim(),
    filingDate,
    fiscalPeriod,
    per,
    pbr,
    roe,
    epsGrowth,
    revenueGrowth,
    source: 'opendart_pit_rcept_dt',
  };
}
