import type { MorningReport } from '../shared/morning.ts';
import { resolveEtfBasketThreeTier } from './etf-pdf-sync.ts';
import type { KisClient } from './kis.ts';
import type { Store } from './store.ts';

/**
 * 장전 보고서(`MorningReport`)의 보유분·후보분 기초 종목 및 업종 노출 한도를 반영한다.
 * - ETF 구성비는 공유 3단계 리졸버(`SQLite 신선 verified 스냅샷 → kis.etfWeights 폴백 → 기존 Fail-Closed`)를 사용한다.
 * - `equity` 비중은 합계 `1`로 재정규화하지 않고 원값 그대로 사용하며 현금(`cash_weight`) 노출은 `0`으로 처리한다.
 * - 잔여 `non_equity_weight`(최대 `0.005`)가 존재하는 경우 노출 `0`으로 숨기지 않고 전 종목·업종 최악 중첩 상한으로 보수 차감한다.
 */
export async function applyExposure(
  report: MorningReport,
  store: Store,
  kis: KisClient,
  nowMs?: number,
) {
  const effectiveNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs)
      ? nowMs
      : Number.isFinite(Date.parse(report.createdAt))
        ? Date.parse(report.createdAt)
        : Date.now();
  const instruments = new Map(store.masterData().instruments.map((i) => [i.code, i]));
  const funds = new Map<string, Map<string, number>>();
  const nonEquityWeights = new Map<string, number>();
  const codes = [...new Set([...report.holdings, ...report.candidates].map((p) => p.code))];
  const held = new Set(report.holdings.map((p) => p.code));
  const missingBaskets = new Set<string>();
  let complete = true;
  for (const code of codes) {
    const instrument = instruments.get(code);
    if (!instrument) {
      complete = false;
      continue;
    }
    if (instrument.kind !== 'etf') continue;
    const resolved = await resolveEtfBasketThreeTier({
      store,
      kis,
      etfCode: code,
      refDay: report.day,
      nowMs: effectiveNowMs,
      masterInstruments: instruments,
    });
    if (resolved.ok) {
      funds.set(code, resolved.weights);
      if (resolved.nonEquityWeight > 0) {
        nonEquityWeights.set(code, resolved.nonEquityWeight);
      }
    } else {
      missingBaskets.add(code);
      report.gaps.push(instrument.name + ' 구성비 전체 확인 불가 · 이 ETF 매수 보류');
      if (held.has(code)) complete = false;
    }
  }
  const exposure = new Map<string, number>();
  let worstCaseNonEquityExposure = 0;
  const components = (code: string) => funds.get(code) ?? new Map([[code, 1]]);
  for (const h of report.holdings) {
    if (h.value === null) {
      complete = false;
      continue;
    }
    for (const [code, weight] of components(h.code))
      exposure.set(code, (exposure.get(code) ?? 0) + h.value * weight);
    const heldNe = nonEquityWeights.get(h.code) ?? 0;
    if (heldNe > 0) {
      worstCaseNonEquityExposure += h.value * heldNe;
    }
  }
  const sectorExposure = new Map<string, number>();
  for (const [code, amount] of exposure) {
    const sector = instruments.get(code)?.sector;
    if (sector) sectorExposure.set(sector, (sectorExposure.get(sector) ?? 0) + amount);
  }
  const openingSector = new Map(sectorExposure);
  const cap = store.read().risk.maxPosition;
  for (const candidate of report.candidates) {
    const effectiveCap = Math.max(0, cap - worstCaseNonEquityExposure);
    const candNe = nonEquityWeights.get(candidate.code) ?? 0;
    const weights = components(candidate.code);
    for (const [code, weight] of weights) {
      candidate.limit = Math.min(
        candidate.limit,
        Math.max(0, Math.floor((effectiveCap - (exposure.get(code) ?? 0)) / (weight + candNe))),
      );
    }
    const sectors = new Map<string, number>();
    for (const [code, weight] of weights) {
      const sector = instruments.get(code)?.sector;
      if (sector) sectors.set(sector, (sectors.get(sector) ?? 0) + weight);
    }
    for (const [sector, weight] of sectors)
      candidate.limit = Math.min(
        candidate.limit,
        Math.max(
          0,
          Math.floor((effectiveCap - (sectorExposure.get(sector) ?? 0)) / (weight + candNe)),
        ),
      );
    if (candNe > 0) {
      let maxExistingExposure = 0;
      for (const amt of exposure.values()) {
        if (amt > maxExistingExposure) maxExistingExposure = amt;
      }
      for (const amt of sectorExposure.values()) {
        if (amt > maxExistingExposure) maxExistingExposure = amt;
      }
      candidate.limit = Math.min(
        candidate.limit,
        Math.max(0, Math.floor((effectiveCap - maxExistingExposure) / candNe)),
      );
    }
    if (!complete || missingBaskets.has(candidate.code)) candidate.limit = 0;
    for (const [sector, weight] of sectors)
      sectorExposure.set(sector, (sectorExposure.get(sector) ?? 0) + candidate.limit * weight);
    for (const [code, weight] of weights)
      exposure.set(code, (exposure.get(code) ?? 0) + candidate.limit * weight);
    if (candNe > 0 && candidate.limit > 0) {
      worstCaseNonEquityExposure += candidate.limit * candNe;
    }
  }
  for (const watch of report.watch) {
    // Until an ETF has a verified basket its discretionary intraday budget is zero.
    const effectiveCap = Math.max(0, cap - worstCaseNonEquityExposure);
    watch.sector = instruments.get(watch.code)?.sector;
    watch.sectorRoom = watch.sector
      ? Math.max(0, effectiveCap - (sectorExposure.get(watch.sector) ?? 0))
      : undefined;
    watch.limit =
      complete && instruments.get(watch.code)?.kind === 'stock'
        ? Math.max(
            0,
            Math.min(
              store.read().risk.maxOrder,
              watch.sectorRoom ?? effectiveCap,
              effectiveCap - (exposure.get(watch.code) ?? 0),
            ),
          )
        : 0;
  }
  report.sectors = [...sectorExposure].map(([sector, planned]) => ({
    sector,
    held: openingSector.get(sector) ?? 0,
    planned,
  }));
  report.exposureComplete = complete;
  if (!complete) report.gaps.push('기초 종목의 중복 보유 확인이 부족해 새 매수를 보류해.');
  else report.gaps = report.gaps.filter((g) => g !== 'ETF 구성 종목 중복 비중 미측정');
  report.retainedCash =
    report.cash === null ? null : report.cash - report.candidates.reduce((v, p) => v + p.limit, 0);
}
