/**
 * Alpha AB v1 사전 등록형 모의 전진 검증 Slice 1 단위 테스트 스위트 (`tests/alpha-forward-paper-slice1.test.ts`).
 *
 * 필수 검증 범위:
 * - 픽스처 ① (B1·M1): 휴장일·수능일(`2026-11-19`, `16:30` 마감) 포함 KRX 달력 `stepIndex` 연속성 및 매 거래일 프로세스 재기동 시 오발동 `0건`, 미공지 특수일 Fail-Closed
 * - 픽스처 ② (B2·m3): 배치 미실행 마감 초과 `MISSED_SEAL_HOLD` 무거래 이월(`>5회` 점검 보류) vs 1바이트 변조 `HASH_TAMPER_DETECTED` 영구 중단 분리 + 절단 꼬리(`.corrupt-tail`) 검역 복구
 * - 픽스처 ③ (B3·n4): verified 1:50 액면분할(`CORP_ACTION_APPLIED`, 좌수×50·원가 보존) 및 무상증자 미상장 신주(`unlistedLockedQty`) 상장일 전 매도 제한·상장일 해제
 * - 픽스처 ④ (B3·n2): 거래정지(`volume === 0` `HALTED` 강제청산 `0건`·직전 종가 유지·킬스위치 #2 미산입) 및 상한가 매수 스킵(`LIMIT_LOCKED_BUY_SKIPPED`) / 하한가 매도 이월(`LIMIT_LOCKED_SELL_DEFERRED`)
 * - 픽스처 ⑤ (ADV·세금·마찰): 일간 `(date, code)` 누적 `<= 1.0%` 사전 20일 ADV 부분 청산 다일 이월(5일 초과 시 `LIQUIDITY_EXIT_STALL`), `5bp/10bp` 이중 원장, 일반계좌 현금배당 `15.4%` 원천징수(연금 `0%`) 및 주식 매도 거래세 `20bp` 원 단위 정합성
 * - 픽스처 ⑥ (C1 필수): 미등록 1:50 액면분할(`Open_raw` `-98%` 급변 또는 `adjusted/raw` 계수 변동, verified 이벤트 부재) 시 `CORP_ACTION_PENDING` 즉시 정산·봉인 보류 및 MDD 킬스위치 오발동 `0건` 증명
 * - 보조 검증 (C2·n1·n3·n5·n6·CLI·SQLite·순수성): 공유 enum 무침습 보조 이벤트(합병·상폐·ETF 분배금), 연금 화이트리스트 훅(`n1`), 증인 연속 3회 장애 보류(`n3`), 백테스트 엔진 정규화 경계(`n6`), `journal_mode=DELETE` 읽기 전용 SQLite 뷰 및 오프라인 리플레이 CLI 검증
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runForwardPaperCli, type ForwardOfflineFixturePayload } from '../scripts/alpha-forward-paper-cli.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import {
  CORPORATE_ACTION_EVENT_TYPES,
  CORPORATE_ACTION_RULE_VERSION,
  type CorporateActionEventRecord,
} from '../shared/quant/corporate-actions.ts';
import {
  UNCONFIRMED_SHARE_LISTING_SENTINEL_DATE,
  bootstrapForwardPaperRun,
  catchUpForwardPaperThroughDate,
  computeForwardKrxStepClock,
  computeKrxPriceLimits,
  recordForwardWitnessResult,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  FORWARD_CHAIN_FILENAME,
  appendForwardChainRecord,
  buildSignedChainRecord,
  rebuildForwardPaperSqliteView,
  recoverForwardPaperTruncatedTails,
  resolveSafeForwardLedgerPaths,
  verifyForwardPaperChain,
  verifyWitnessReceiptsAgainstChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FORWARD_PREDICTION_BAND_CAVEAT_NOTE,
  ForwardPaperError,
  freezeAlphaForwardPaperConfig,
  type AlphaForwardPaperConfigInput,
  type CorpActionAppliedPayload,
  type ForwardChainRecord,
  type ForwardCorporateActionBundle,
  type ForwardPaperAuxEvent,
  type ForwardSymbolBarBundle,
} from '../shared/research/alpha-forward-paper-types.ts';
import {
  runPortfolioSimulation,
  type MorningExecutionPlan,
  type MultiAssetStrategyDefinition,
} from '../shared/research/alpha-2024-2026-engine.ts';
import type {
  AlignedAssetSeries,
  MacroSeriesMap,
  ResearchDailyBar,
} from '../shared/research/alpha-2024-2026-types.ts';
import { buildDomesticCommonStockSpec } from '../shared/research/alpha-2024-2026-universe.ts';

const SAMPLE_DOC_SHA256 = 'a'.repeat(64);
const SAMPLE_SOURCE_URL = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260501000001';

function withTempLedgerDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'gon-stock03-fp-slice1-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 지정된 KRX 거래일 배열(`YYYYMMDD[]`)에 대해 완만한 우상향(또는 사용자 지정 함수) 일봉 시퀀스를 생성한다.
 * `R120` 및 `SMA60`, `Vol20`이 첫 평가일부터 유효하도록 130봉 이상의 워밍업 구간과 함께 사용한다.
 */
function buildSyntheticBars(
  ymdDates: readonly string[],
  gen: (idx: number, ymd: string) => {
    open: number;
    high?: number;
    low?: number;
    close: number;
    volume?: number;
    tradingValue?: number;
  },
): ResearchDailyBar[] {
  return ymdDates.map((ymd, idx) => {
    const g = gen(idx, ymd);
    const vol = g.volume ?? (g.open > 0 ? 500_000 : 0);
    const hi = g.high ?? (vol > 0 ? Math.max(g.open, g.close) + 100 : 0);
    const lo = g.low ?? (vol > 0 ? Math.max(1, Math.min(g.open, g.close) - 100) : 0);
    const tv = g.tradingValue ?? (vol > 0 ? g.close * vol : 0);
    return {
      date: ymd,
      open: g.open,
      high: hi,
      low: lo,
      close: g.close,
      volume: vol,
      tradingValue: tv,
    };
  });
}

/**
 * 지그재그 상승 곡선(`Vol20 > 5%`, `Close > SMA60`, `R20/60/120 > 0`)을 만족하는 기본 강세 시계열 생성기.
 */
function makeBullTrendPrice(basePrice: number, idx: number, dailyDrift = 0.0025): number {
  const wave = idx % 2 === 0 ? 1.006 : 0.996;
  const raw = basePrice * Math.pow(1 + dailyDrift, idx) * wave;
  return Math.max(1000, Math.round(raw / 100) * 100);
}

/**
 * 2026년 공식 KRX 거래일 달력에서 충분한 워밍업(135봉) + 평가 구간을 포함하는 표준 합성 시장 데이터셋 빌더.
 */
function createStandard2026FixtureUniverse(options?: {
  overrideSymbol?: (
    code: string,
    allDatesYmd: readonly string[],
    evalStartIdx: number,
  ) => ForwardSymbolBarBundle | null;
}) {
  const allDatesYmd = krxTradingDates('2026-01-02', '2026-12-09');
  assert.ok(allDatesYmd.length >= 220, '2026년 KRX 거래일이 충분해야 합니다.');
  const evalStartIdx = 135; // 충분한 135봉 워밍업 (>= 121봉)

  const baseSpecs: Array<{
    code: string;
    name: string;
    instrumentKind: 'stock' | 'etf';
    startPrice: number;
    drift: number;
    tvWon: number;
  }> = [
    { code: '069500', name: 'KODEX 200', instrumentKind: 'etf', startPrice: 32_000, drift: 0.0022, tvWon: 200_000_000_000 },
    { code: '360750', name: 'TIGER 미국S&P500', instrumentKind: 'etf', startPrice: 18_000, drift: 0.0024, tvWon: 120_000_000_000 },
    { code: '411060', name: 'ACE KRX금현물', instrumentKind: 'etf', startPrice: 15_000, drift: 0.0018, tvWon: 40_000_000_000 },
    { code: '261240', name: 'KODEX 미국달러선물', instrumentKind: 'etf', startPrice: 13_000, drift: 0.0035, tvWon: 50_000_000_000 },
    { code: '005930', name: '삼성전자', instrumentKind: 'stock', startPrice: 60_000, drift: 0.0032, tvWon: 500_000_000_000 },
    { code: '000660', name: 'SK하이닉스', instrumentKind: 'stock', startPrice: 140_000, drift: 0.0029, tvWon: 350_000_000_000 },
    { code: '035420', name: 'NAVER', instrumentKind: 'stock', startPrice: 180_000, drift: 0.0025, tvWon: 150_000_000_000 },
    { code: '005380', name: '현대차', instrumentKind: 'stock', startPrice: 210_000, drift: 0.0021, tvWon: 160_000_000_000 },
  ];

  const symbols = new Map<string, ForwardSymbolBarBundle>();
  for (const sp of baseSpecs) {
    const custom = options?.overrideSymbol?.(sp.code, allDatesYmd, evalStartIdx);
    if (custom) {
      symbols.set(sp.code, custom);
      continue;
    }
    const bars = buildSyntheticBars(allDatesYmd, (idx) => {
      const p = makeBullTrendPrice(sp.startPrice, idx, sp.drift);
      return { open: p, close: p, tradingValue: sp.tvWon };
    });
    symbols.set(sp.code, {
      code: sp.code,
      name: sp.name,
      instrumentKind: sp.instrumentKind,
      rawBars: bars,
      adjustedBars: bars,
    });
  }

  return { allDatesYmd, evalStartIdx, symbols };
}

function sliceBundlesAtYmd(
  symbols: ReadonlyMap<string, ForwardSymbolBarBundle>,
  uptoYmd: string,
): Map<string, ForwardSymbolBarBundle> {
  const out = new Map<string, ForwardSymbolBarBundle>();
  for (const [code, b] of symbols.entries()) {
    out.set(code, {
      ...b,
      rawBars: b.rawBars.filter((x) => x.date <= uptoYmd),
      adjustedBars: b.adjustedBars.filter((x) => x.date <= uptoYmd),
    });
  }
  return out;
}

// ============================================================================
// 픽스처 ① (B1 & M1): 휴장일·수능일(16:30 마감) 포함 KRX 달력 stepIndex 연속성 및 재기동 오발동 0건
// ============================================================================

test('픽스처 ① [B1·M1]: 추석·개천절·한글날 휴장일 및 수능일(2026-11-19 16:30 마감) 구간에서 stepIndex가 연속 유지되고 재기동 시 비리밸런싱일 오발동이 0건이다', () => {
  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, symbols } = createStandard2026FixtureUniverse();
    // 2026-11-12(목)부터 2026-11-26(목)까지 실행 — 중간에 2026-11-19(수능일 10:00~16:30) 포함
    const windowYmd = allDatesYmd.filter((d) => d >= '20261112' && d <= '20261126');
    assert.ok(windowYmd.includes('20261119'), '2026-11-19 수능일이 거래일 창에 포함되어야 합니다.');

    // 수능일(2026-11-19) 확정 폐장 시각 16:30 및 장후 봉인 최소 시각 18:15 확인
    const csatClock = computeForwardKrxStepClock({
      t0Date: toIsoCalendarDate(windowYmd[0]!),
      signalDate: '2026-11-19',
    });
    assert.equal(csatClock.confirmedCloseKst, '16:30');
    assert.equal(csatClock.earliestPostCloseSealKst, '18:15');

    // 추석 연휴(2026-09-24..2026-09-25 휴장) 전후 stepIndex 연속성 확인 (2026-09-23 -> 2026-09-28 바로 +1)
    const preChuseok = computeForwardKrxStepClock({
      t0Date: '2026-09-21',
      signalDate: '2026-09-23',
    });
    const postChuseok = computeForwardKrxStepClock({
      t0Date: '2026-09-21',
      signalDate: '2026-09-28',
    });
    assert.equal(preChuseok.stepIndex, 2);
    assert.equal(postChuseok.stepIndex, 3, '추석 연휴가 끼어도 stepIndex는 정확히 +1 연속 증가해야 합니다.');

    // 내장 확정 특수일(2027-01-04 연초 개장일 · 2027-11-18 수능일)은 정상 계산되고, 미검증 연도(2028-01-03)는 Fail-Closed 거부
    const csat2027Clock = computeForwardKrxStepClock({
      t0Date: '2027-11-15',
      signalDate: '2027-11-18',
    });
    assert.equal(csat2027Clock.stepIndex, 3);
    assert.equal(csat2027Clock.targetExecDate, '2027-11-19');
    assert.throws(
      () =>
        computeForwardKrxStepClock({
          t0Date: '2027-12-29',
          signalDate: '2028-01-03',
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'INVALID_CALENDAR_DAY',
    );

    // T_0 부트스트랩 후 매 거래일마다 독립 호출(프로세스 재기동 시뮬레이션)로 11거래일 연속 실행
    const t0Iso = toIsoCalendarDate(windowYmd[0]!);
    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture1-b1-clock',
      startedDate: t0Iso,
      recordedAtIso: `${t0Iso}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, windowYmd[0]!),
    });
    assert.equal(boot.initialIntentRecord?.payload.stepIndex, 0);
    assert.equal(boot.initialIntentRecord?.payload.isRebalanceDay, true);

    let falseRebalanceTriggers = 0;
    const observedStepIndices: number[] = [0];

    for (let i = 1; i < windowYmd.length; i++) {
      const ymd = windowYmd[i]!;
      const iso = toIsoCalendarDate(ymd);
      const res = stepForwardPaperDay({
        ledgerDir,
        evalDate: iso,
        recordedAtIso: `${iso}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
        expectedConfigFreezeSha256: boot.configFreezeSha256,
      });
      assert.equal(res.status, 'SETTLED_AND_SEALED');
      assert.equal(res.stepIndex, i);
      observedStepIndices.push(res.stepIndex!);

      const intent = res.intentRecord!;
      const expectedReb = i % 5 === 0;
      assert.equal(intent.payload.isRebalanceDay, expectedReb);
      if (!expectedReb) {
        if (
          intent.payload.targets.sleeveA !== null ||
          intent.payload.targets.sleeveBPension !== null
        ) {
          falseRebalanceTriggers += 1;
        }
      } else {
        assert.notEqual(intent.payload.targets.sleeveA, null);
        assert.notEqual(intent.payload.targets.sleeveBPension, null);
      }

      // 같은 날 보조 타이머(19:30 KST) 재실행 시 멱등 무부하(IDEMPOTENT_NOOP) 확인
      const retryNoop = stepForwardPaperDay({
        ledgerDir,
        evalDate: iso,
        recordedAtIso: `${iso}T19:30:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      assert.equal(retryNoop.status, 'IDEMPOTENT_NOOP');
    }

    assert.equal(falseRebalanceTriggers, 0, '프로세스 재기동 시 매일 리밸런싱 오발동은 0건이어야 합니다.');
    assert.deepEqual(
      observedStepIndices,
      windowYmd.map((_, idx) => idx),
    );

    // 동결 설정을 1개라도 변경해 호출하면 CONFIG_FREEZE_MISMATCH로 즉시 차단
    const nextIso = resolveNextAfterWindow(windowYmd[windowYmd.length - 1]!, allDatesYmd);
    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir,
          evalDate: toIsoCalendarDate(nextIso),
          recordedAtIso: `${toIsoCalendarDate(nextIso)}T18:15:00+09:00`,
          symbolsByCode: sliceBundlesAtYmd(symbols, nextIso),
          expectedConfig: { sleeveATopN: 3 }, // Top 4 -> Top 3 무단 변경 시도
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'CONFIG_FREEZE_MISMATCH',
    );
  });
});

function resolveNextAfterWindow(lastYmd: string, allDatesYmd: readonly string[]): string {
  const idx = allDatesYmd.indexOf(lastYmd);
  return allDatesYmd[idx + 1]!;
}

// ============================================================================
// 픽스처 ② (B2 · B-1 · m4 · m5): 단조 연속성·순차 Catch-Up(누락일 기업행위 보존) · 크래시 멱등성 · 읽기전용/꼬리복구 분리 · HASH_TAMPER_DETECTED
// ============================================================================

test('픽스처 ② [B2·B-1·m4·m5]: 건너뛰기·역순 호출은 OUT_OF_ORDER_EVAL_DATE로 차단하고, 순차 catch-up 시 누락일 1:50 분할이 정상 반영되며, 크래시 재실행 멱등성·읽기 전용 검증·1바이트 변조 차단을 모두 만족한다', () => {
  // 2-1) B-1 & B2: 005930 실제 보유 중 d2(verified 1:50 분할일) 배치 누락 후 d3 순차 catch-up 시 분할 정상 적용(허위 MDD 0건) 및 건너뛰기/역순 거부 검증
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const splitIdx = evalStartIdx + 2;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!; // verified 1:50 액면분할일 (이날 장후 배치가 정전으로 누락!)
    const d3 = allDatesYmd[evalStartIdx + 3]!;
    const d5 = allDatesYmd[evalStartIdx + 5]!;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const pre = makeBullTrendPrice(2_000_000, idx, 0.0034);
            const p = idx < splitIdx ? pre : Math.round(pre / 50 / 100) * 100;
            return { open: p, close: p, tradingValue: 500_000_000_000 };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        return null;
      },
    });

    const getPitSymbols = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d2) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d2
              ? { ...b, open: b.open / 50, high: b.high / 50, low: b.low / 50, close: b.close / 50 }
              : b,
          ),
        });
      }
      return base;
    };

    const splitEventD2: CorporateActionEventRecord = {
      eventId: 'ca-f2-005930-split-1to50',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture2-b1-missed-catchup',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configInput: {
        killSwitchThresholds: { maxMissedSealCount: 1 }, // > 1회(즉 2회째) 누락 시 운영 점검 전환 테스트
      },
      initialSymbolsByCode: getPitSymbols(d0),
      corporateActions: { verifiedEvents: [splitEventD2] },
    });

    // d1 정상 정산(005930 포함 초기 포지션 매수 체결) 및 d2 주문서 봉인
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPitSymbols(d1),
      corporateActions: { verifiedEvents: [splitEventD2] },
    });
    assert.equal(r1.settlementMode, 'normal');
    const heldAfterD1 = r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions;
    assert.ok(
      heldAfterD1['005930'] && heldAfterD1['005930'].qty > 0,
      'd1 시가에 005930이 실제로 매수·보유되어야 합니다.',
    );
    const qty005930D1 = heldAfterD1['005930']!.qty;
    const cost005930D1 = heldAfterD1['005930']!.totalCostBasisWon;

    // [B-1 가드 1] d2를 건너뛰고 stepForwardPaperDay(d3)를 직접 호출하면 OUT_OF_ORDER_EVAL_DATE로 즉시 거부!
    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir,
          evalDate: toIsoCalendarDate(d3),
          recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
          symbolsByCode: getPitSymbols(d3),
          corporateActions: { verifiedEvents: [splitEventD2] },
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'OUT_OF_ORDER_EVAL_DATE',
    );

    // [B-1 순차 Catch-Up] d2 장후 배치 미실행 후 d3 장후에 catchUpForwardPaperThroughDate로 복구 실행:
    // -> d2(skipIntentSeal:true)에서 verified 1:50 분할이 정확히 적용되고, d3는 d2 봉인 부재로 MISSED_SEAL_HOLD 처리!
    const catchUpD3 = catchUpForwardPaperThroughDate({
      ledgerDir,
      targetEvalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPitSymbols(d3),
      corporateActions: { verifiedEvents: [splitEventD2] },
    });
    assert.deepEqual(catchUpD3.caughtUpIntermediateDates, [toIsoCalendarDate(d2)]);
    const r3 = catchUpD3.finalStep;
    assert.equal(r3.status, 'SETTLED_AND_SEALED');
    assert.equal(r3.settlementMode, 'missed_seal_hold');
    assert.equal(r3.settlementRecord!.payload.missedSealCount, 1);
    assert.equal(
      r3.settlementRecord!.payload.trades.length,
      0,
      'MISSED_SEAL_HOLD 당일에는 자발적 매수·매도가 0건이어야 합니다.',
    );

    const heldAfterD3 = r3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions;
    assert.equal(
      heldAfterD3['005930']?.qty,
      qty005930D1 * 50,
      '누락일(d2)에 걸린 1:50 액면분할이 순차 catch-up에서 유실 없이 정확히 좌수×50으로 반영되어야 합니다.',
    );
    assert.equal(heldAfterD3['005930']?.totalCostBasisWon, cost005930D1);
    assert.ok(
      (r3.gateSummary?.mdd10bpByPortfolioPct.sleeveA ?? 100) < 5.0,
      '누락일 액면분할 유실로 인한 허위 MDD 폭락(18%+)이 절대 발생해서는 안 됩니다.',
    );

    // [B-1 가드 2] d3 정산 완료 후 과거 날짜(d2)를 역순 호출하면 OUT_OF_ORDER_EVAL_DATE로 즉시 거부!
    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir,
          evalDate: toIsoCalendarDate(d2),
          recordedAtIso: `${toIsoCalendarDate(d3)}T19:00:00+09:00`,
          symbolsByCode: getPitSymbols(d2),
          corporateActions: { verifiedEvents: [splitEventD2] },
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'OUT_OF_ORDER_EVAL_DATE',
    );

    // 다시 d4 배치를 건너뛰고 d5에 catch-up 실행 -> 누적 missedSealCount === 2 (> maxMissedSealCount 1) 초과 -> PAUSED_OPS_INSPECTION
    const catchUpD5 = catchUpForwardPaperThroughDate({
      ledgerDir,
      targetEvalDate: toIsoCalendarDate(d5),
      recordedAtIso: `${toIsoCalendarDate(d5)}T18:15:00+09:00`,
      symbolsByCode: getPitSymbols(d5),
      corporateActions: { verifiedEvents: [splitEventD2] },
    });
    assert.equal(catchUpD5.finalStep.status, 'SETTLED_AND_PAUSED');
    const verifiedPaused = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedPaused.valid, true);
    assert.equal(verifiedPaused.state?.status, 'paused_ops_inspection');
  });

  // 2-2) m5 읽기 전용 verify-chain/rebuild-sqlite 분리 + 명시적 recover-tail + 증인 영수증 꼬리삭제 감사 + 완결 줄 1바이트 변조 차단
  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;

    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture2-tamper-vs-tail',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    const chainPath = join(ledgerDir, FORWARD_CHAIN_FILENAME);

    // (a) 개행(\n) 없이 반쯤 쓰인 절단 꼬리 바이트 주입
    appendFileSync(chainPath, '{"seq":3,"runId":"fixture2-tamper-vs-tail","truncated":', 'utf8');
    const rawWithTruncatedTail = readFileSync(chainPath, 'utf8');

    // m5: 기본 verifyForwardPaperChain 및 rebuildForwardPaperSqliteView는 정본 JSONL을 절대 수정·절단하지 않고 TRUNCATED_TAIL_DETECTED를 보고해야 함!
    const roReport = verifyForwardPaperChain(ledgerDir);
    assert.equal(roReport.valid, false);
    assert.equal(roReport.errorCode, 'TRUNCATED_TAIL_DETECTED');
    assert.equal(
      readFileSync(chainPath, 'utf8'),
      rawWithTruncatedTail,
      '기본 verifyForwardPaperChain은 읽기 전용이어야 하며 정본 JSONL을 1바이트도 수정하면 안 됩니다.',
    );
    assert.throws(
      () => rebuildForwardPaperSqliteView(ledgerDir),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'TRUNCATED_TAIL_DETECTED',
    );
    assert.equal(
      readFileSync(chainPath, 'utf8'),
      rawWithTruncatedTail,
      'rebuildForwardPaperSqliteView 역시 정본 JSONL을 절단 복구해서는 안 됩니다.',
    );

    // 명시적 recoverForwardPaperTruncatedTails(또는 CLI recover-tail) 실행 시에만 .corrupt-tail.* 검역 분리 복구 수행
    const explicitRec = recoverForwardPaperTruncatedTails(ledgerDir);
    assert.equal(explicitRec.chainTailRecovery.recovered, true);
    assert.ok(explicitRec.chainTailRecovery.quarantinedBytes > 10);
    assert.equal(explicitRec.corruptTailFiles.length, 1);
    assert.ok(
      explicitRec.chainTailRecovery.quarantinePath &&
        existsSync(explicitRec.chainTailRecovery.quarantinePath),
      '.corrupt-tail 검역 파일이 디스크에 보존되어야 합니다.',
    );

    const afterRecoverReport = verifyForwardPaperChain(ledgerDir);
    assert.equal(afterRecoverReport.valid, true);
    assert.equal(afterRecoverReport.corruptTailFiles.length, 1);

    // m5 감사 헬퍼: .corrupt-tail 파일이 존재하거나 외부 증인 영수증의 intentSealSha256이 체인에서 삭제된 경우 즉시 검출
    const auditWithCorruptTail = verifyWitnessReceiptsAgainstChain({
      records: afterRecoverReport.records,
      externalReceipts: [
        {
          witnessReceiptId: 'gh-witness-1',
          intentSealSha256: boot.initialIntentRecord!.recordSha256,
        },
      ],
      corruptTailFiles: afterRecoverReport.corruptTailFiles,
    });
    assert.equal(auditWithCorruptTail.valid, false);

    const auditDeletedIntent = verifyWitnessReceiptsAgainstChain({
      records: afterRecoverReport.records,
      externalReceipts: [
        {
          witnessReceiptId: 'gh-witness-deleted-tail',
          intentSealSha256: 'f'.repeat(64),
        },
      ],
      corruptTailFiles: [],
    });
    assert.equal(auditDeletedIntent.valid, false);
    assert.equal(auditDeletedIntent.missingFromChainReceipts.length, 1);

    // 복구 직후 d1 정상 정산·봉인이 문제없이 이어짐
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');

    // (b) 완결된 JSONL 레코드 1바이트 변조 -> HASH_TAMPER_DETECTED 영구 중단!
    const lines = readFileSync(chainPath, 'utf8').split('\n');
    const parsedLine2 = JSON.parse(lines[1]!) as Record<string, unknown>;
    parsedLine2.recordedAtIso = '2026-07-99T99:99:99+09:00';
    lines[1] = JSON.stringify(parsedLine2);
    writeFileSync(chainPath, lines.join('\n'), 'utf8');

    const tamperReport = verifyForwardPaperChain(ledgerDir);
    assert.equal(tamperReport.valid, false);
    assert.equal(tamperReport.errorCode, 'HASH_TAMPER_DETECTED');
    assert.equal(tamperReport.tamperedSeq, 2);

    const d2 = allDatesYmd[evalStartIdx + 2]!;
    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir,
          evalDate: toIsoCalendarDate(d2),
          recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
          symbolsByCode: sliceBundlesAtYmd(symbols, d2),
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'HASH_TAMPER_DETECTED',
    );
  });

  // 2-3) m4 크래시 멱등성: MISSED_SEAL_HOLD 기록 직후 SETTLEMENT_SEALED 이전 크래시 후 재실행 시 missedSealCount가 1->2로 이중 계상되지 않고 중복 레코드가 0건임 증명
  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;

    // initialSymbolsByCode 없이 T_0 부트스트랩만 수행 -> T_1에 사전 봉인 INTENT가 없으므로 T_1은 MISSED_SEAL_HOLD 대상
    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture2-m4-crash-idempotency',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
    });

    // T_1 실행 도중 MISSED_SEAL_HOLD만 기록되고 SETTLEMENT_SEALED 기록 전에 프로세스가 죽은 크래시 상태 재현
    const orphanMissedRec = buildSignedChainRecord({
      seq: 2,
      runId: boot.runId,
      recordType: 'MISSED_SEAL_HOLD',
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      configFreezeSha256: boot.configFreezeSha256,
      prevRecordSha256: boot.bootstrapRecord.recordSha256,
      payload: {
        stepIndex: 0,
        missedTargetExecDate: toIsoCalendarDate(d1),
        missedSealCount: 1,
        reason: `targetExecDate(${toIsoCalendarDate(d1)})에 대응하는 사전 봉인 주문서(INTENT_SEALED)가 누락되어 무거래 보유 유지(MISSED_SEAL_HOLD) 처리함`,
      },
    });
    appendForwardChainRecord(boot.paths, orphanMissedRec);

    const beforeRetry = verifyForwardPaperChain(ledgerDir);
    assert.equal(beforeRetry.valid, true);
    assert.equal(
      beforeRetry.state?.missedSealCount,
      0,
      'SETTLEMENT_SEALED 확정 전 고아 MISSED_SEAL_HOLD의 카운트를 선반영하면 안 됩니다.',
    );
    assert.equal(beforeRetry.state?.orphanPreSettlementWarnings.length, 1);

    // 크래시 후 d1 재시도 슬롯 실행 -> missedSealCount는 정확히 1(2가 아님!), MISSED_SEAL_HOLD 중복 기록도 0건!
    const retriedD1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T19:30:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(retriedD1.status, 'SETTLED_AND_SEALED');
    assert.equal(retriedD1.settlementRecord!.payload.missedSealCount, 1);

    const afterRetry = verifyForwardPaperChain(ledgerDir);
    assert.equal(afterRetry.valid, true);
    assert.equal(afterRetry.state?.missedSealCount, 1);
    assert.equal(afterRetry.state?.orphanPreSettlementWarnings.length, 0);
    const missedRecs = afterRetry.records.filter((r) => r.recordType === 'MISSED_SEAL_HOLD');
    assert.equal(missedRecs.length, 1, '재실행 시 중복 MISSED_SEAL_HOLD가 기록되면 안 됩니다.');
  });
});

// ============================================================================
// 픽스처 ③ (B3 & n4): verified 1:50 액면분할(좌수×50·원가 보존) 및 무상증자 미상장 신주(unlistedLockedQty) 매도 잠금
// ============================================================================

test('픽스처 ③ [B3·n4]: verified 1:50 액면분할 시 좌수×50·원가가 정확히 보존되고, 100% 무상증자 미상장 신주는 listingDate 전까지 매도가 잠겼다가 상장일에 해제·청산된다', () => {
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!; // T_0 신호 봉인 (step 0 리밸런싱)
    const d1 = allDatesYmd[evalStartIdx + 1]!; // T_1 시가 매수 체결
    const d2 = allDatesYmd[evalStartIdx + 2]!; // T_2 005930 verified 1:50 액면분할!
    const d3 = allDatesYmd[evalStartIdx + 3]!; // T_3 000660 verified 100% 무상증자 (신주 상장일 = d7)!
    const d5 = allDatesYmd[evalStartIdx + 5]!; // T_5 정기 리밸런싱(step 5): 069500 약세 전환으로 전량 현금 청산 지시!
    const d6 = allDatesYmd[evalStartIdx + 6]!; // T_6 시가 청산 실행: 000660 구주만 매도되고 미상장 신주는 unlistedLockedQty로 잠금 유지!
    const d7 = allDatesYmd[evalStartIdx + 7]!; // T_7 신주 상장일(listingDate): 잠금 자동 해제 후 나머지 신주 전량 매도 완결!

    const splitIdx = evalStartIdx + 2;
    const bonusIdx = evalStartIdx + 3;
    const bearSwitchIdx = evalStartIdx + 5;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          // d2(splitIdx)부터 raw 가격이 1/50으로 액면분할 (Vol20 > 1% 충족을 위해 지그재그 상승 곡선 사용)
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const preSplitPrice = makeBullTrendPrice(2_000_000, idx, 0.0033);
            const p = idx < splitIdx ? preSplitPrice : Math.round(preSplitPrice / 50 / 100) * 100;
            return { open: p, close: p, tradingValue: 400_000_000_000 };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        if (code === '000660') {
          // d3(bonusIdx)부터 100% 무상증자(1:2)로 raw 가격이 1/2 권리락
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const preBonusPrice = makeBullTrendPrice(160_000, idx, 0.0031);
            const p = idx < bonusIdx ? preBonusPrice : Math.round(preBonusPrice / 2 / 100) * 100;
            return { open: p, close: p, tradingValue: 300_000_000_000 };
          });
          return {
            code,
            name: 'SK하이닉스',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        if (code === '069500') {
          // d5(step 5 리밸런싱 신호일)에 KRX ±30% 제한폭 이내(-18%) 조정으로 SMA60 하방 진입 -> 슬리브 A 전량 청산 신호 유발
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            const bullP = makeBullTrendPrice(32_000, idx, 0.0022);
            const p =
              idx < bearSwitchIdx
                ? bullP
                : Math.round((bars[bearSwitchIdx - 1]!.close * 0.82) / 100) * 100;
            bars.push({
              date: ymd,
              open: p,
              high: p + 100,
              low: p - 100,
              close: p,
              volume: 500_000,
              tradingValue: 200_000_000_000,
            });
          }
          return {
            code,
            name: 'KODEX 200',
            instrumentKind: 'etf',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        return null;
      },
    });

    // 일자별 Point-in-Time adjusted 시계열 구성 헬퍼 (권리락 당일부터 과거 수정주가가 비율만큼 조정됨을 정확히 재현)
    const getPointInTimeSymbols = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d2) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d2
              ? {
                  ...b,
                  open: b.open / 50,
                  high: b.high / 50,
                  low: b.low / 50,
                  close: b.close / 50,
                }
              : b,
          ),
        });
      }
      if (curYmd >= d3) {
        const h = base.get('000660')!;
        base.set('000660', {
          ...h,
          adjustedBars: h.rawBars.map((b) =>
            b.date < d3
              ? {
                  ...b,
                  open: b.open / 2,
                  high: b.high / 2,
                  low: b.low / 2,
                  close: b.close / 2,
                }
              : b,
          ),
        });
      }
      return base;
    };

    const verifiedEvents: CorporateActionEventRecord[] = [
      {
        eventId: 'ca-005930-split-1to50',
        code: '005930',
        eventType: 'split',
        announceDate: toIsoCalendarDate(d0),
        exDate: toIsoCalendarDate(d2),
        ratioNum: 1,
        ratioDen: 50,
        sourceKind: 'dart',
        sourceUrl: SAMPLE_SOURCE_URL,
        sourceDocSha256: SAMPLE_DOC_SHA256,
        ruleVersion: CORPORATE_ACTION_RULE_VERSION,
      },
      {
        eventId: 'ca-000660-bonus-1to2',
        code: '000660',
        eventType: 'bonus_issue',
        announceDate: toIsoCalendarDate(d0),
        exDate: toIsoCalendarDate(d3),
        ratioNum: 1,
        ratioDen: 2,
        sourceKind: 'dart',
        sourceUrl: SAMPLE_SOURCE_URL,
        sourceDocSha256: SAMPLE_DOC_SHA256,
        ruleVersion: CORPORATE_ACTION_RULE_VERSION,
      },
    ];
    const auxEvents: ForwardPaperAuxEvent[] = [
      {
        eventId: 'aux-000660-bonus-listing',
        code: '000660',
        eventType: 'share_listing_or_pay_schedule',
        relatedEventId: 'ca-000660-bonus-1to2',
        announceDate: toIsoCalendarDate(d0),
        exDate: toIsoCalendarDate(d3),
        listingDate: toIsoCalendarDate(d7), // d7에 신주 상장!
        verified: true,
        sourceKind: 'kind',
        sourceUrl: SAMPLE_SOURCE_URL,
        sourceDocSha256: SAMPLE_DOC_SHA256,
        ruleVersion: CORPORATE_ACTION_RULE_VERSION,
      },
    ];
    const caBundle: ForwardCorporateActionBundle = { verifiedEvents, auxEvents };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture3-split-and-bonus-lock',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: getPointInTimeSymbols(d0),
      corporateActions: caBundle,
    });

    // d1: 초기 매수 체결
    const res1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d1),
      corporateActions: caBundle,
    });
    const posSamsungBefore =
      res1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    const posHynixBefore =
      res1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['000660']!;
    assert.ok(posSamsungBefore.qty >= 1);
    assert.ok(posHynixBefore.qty >= 1);

    // d2: 005930 verified 1:50 액면분할 적용 -> 좌수×50, 취득원가 100% 동일 보존!
    const res2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d2),
      corporateActions: caBundle,
    });
    assert.equal(res2.status, 'SETTLED_AND_SEALED');
    const posSamsungAfter =
      res2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.equal(posSamsungAfter.qty, posSamsungBefore.qty * 50);
    assert.equal(posSamsungAfter.totalCostBasisWon, posSamsungBefore.totalCostBasisWon);
    assert.equal(posSamsungAfter.unlistedLockedQty, 0);

    // d3: 000660 verified 100% 무상증자 -> 총 좌수×2(시가평가 반영), 절반은 unlistedLockedQty로 잠금!
    const res3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d3),
      corporateActions: caBundle,
    });
    const posHynixOnEx =
      res3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['000660']!;
    assert.equal(posHynixOnEx.qty, posHynixBefore.qty * 2);
    assert.equal(posHynixOnEx.unlistedLockedQty, posHynixBefore.qty);
    assert.equal(posHynixOnEx.totalCostBasisWon, posHynixBefore.totalCostBasisWon);

    // d4, d5 진행 (d5에 069500 < SMA60 약세 게이트로 슬리브 A 목표 비중 {} 전량 현금 봉인)
    for (const idx of [evalStartIdx + 4, evalStartIdx + 5]) {
      const ymd = allDatesYmd[idx]!;
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: getPointInTimeSymbols(ymd),
        corporateActions: caBundle,
      });
    }

    // d6: 전량 매도 집행일 — 005930은 전량 매도 완료, 000660은 구주(절반)만 매도되고 미상장 신주(unlistedLockedQty)는 매도 불가 잔류!
    const res6 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d6),
      recordedAtIso: `${toIsoCalendarDate(d6)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d6),
      corporateActions: caBundle,
    });
    const sleeveAD6 = res6.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.equal(sleeveAD6.positions['005930'], undefined, '액면분할주(005930)는 전량 청산되어야 합니다.');
    assert.equal(
      sleeveAD6.positions['000660']?.qty,
      posHynixBefore.qty,
      '무상증자 미상장 신주분은 listingDate 전이므로 매도되지 않고 남아야 합니다.',
    );
    assert.equal(sleeveAD6.positions['000660']?.unlistedLockedQty, posHynixBefore.qty);
    assert.equal(
      sleeveAD6.exitStallDaysByCode['000660'] ?? 0,
      0,
      '미상장 신주 잠금으로 인한 미매도일은 킬스위치 #2 청산 지연 카운트에 산입되면 안 됩니다.',
    );

    // d7(listingDate): 신주 상장일 도래 -> 잠금 자동 해제 후 이월된 pendingFullExitCodes로 잔여 신주 전량 매도 완결!
    const res7 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d7),
      recordedAtIso: `${toIsoCalendarDate(d7)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d7),
      corporateActions: caBundle,
    });
    const sleeveAD7 = res7.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.equal(
      sleeveAD7.positions['000660'],
      undefined,
      '신주 상장일(d7)에 잠금이 해제되어 잔여 무상증자 신주가 전량 매도 완료되어야 합니다.',
    );

    const chainReport = verifyForwardPaperChain(ledgerDir);
    assert.equal(chainReport.valid, true);
    assert.ok(chainReport.records.some((r) => r.recordType === 'CORP_ACTION_APPLIED'));
  });
});

// ============================================================================
// 픽스처 ④ (B3 & n2): 거래정지(HALTED 강제청산 0건·킬 #2 미산입) 및 상한가 매수 스킵 / 하한가 매도 이월
// ============================================================================

test('픽스처 ④ [B3·n2]: 거래정지(volume=0) 중 강제청산 0건·직전 종가 유지·킬 #2 미산입을 보장하고, 상한가 매수는 현금 유지 스킵·하한가 매도는 익일 이월한다', () => {
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!; // T_1 초기 매수 시 035420은 상한가(+30%) 잠금 -> LIMIT_LOCKED_BUY_SKIPPED!
    const d5 = allDatesYmd[evalStartIdx + 5]!; // T_5 step 5 리밸런싱: 069500 약세 전환 -> 보유 주식 전량 청산 지시 봉인
    const d6 = allDatesYmd[evalStartIdx + 6]!; // T_6: 005930은 HALTED(6거래일 연속 정지 시작), 000660은 하한가(-30%) 잠금 -> LIMIT_LOCKED_SELL_DEFERRED!

    const haltStartIdx = evalStartIdx + 6;
    const haltEndIdx = evalStartIdx + 11; // 6거래일 연속 거래정지(> 5일이지만 HALTED이므로 킬스위치 #2 미발동!)
    const resumeIdx = evalStartIdx + 12;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '035420') {
          // d1 시가에 직전 종가 대비 정확히 KRX 상한가(upperLimit)로 개장
          const rawBars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            if (idx === evalStartIdx + 1) {
              const prevClose = rawBars[idx - 1]!.close;
              const { upperLimit } = computeKrxPriceLimits(prevClose, false);
              rawBars.push({
                date: ymd,
                open: upperLimit,
                high: upperLimit,
                low: upperLimit,
                close: upperLimit,
                volume: 100_000,
                tradingValue: 30_000_000_000,
              });
            } else {
              const p =
                idx > evalStartIdx + 1
                  ? rawBars[idx - 1]!.close
                  : makeBullTrendPrice(180_000, idx, 0.0026);
              rawBars.push({
                date: ymd,
                open: p,
                high: p + 500,
                low: p - 500,
                close: p,
                volume: 200_000,
                tradingValue: 40_000_000_000,
              });
            }
          }
          return {
            code,
            name: 'NAVER',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        if (code === '005930') {
          // d6..d11 (6거래일 연속) volume === 0 거래정지 후 d12 거래 재개
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            if (idx >= haltStartIdx && idx <= haltEndIdx) {
              bars.push({
                date: ymd,
                open: 0,
                high: 0,
                low: 0,
                close: 0,
                volume: 0,
                tradingValue: 0,
              });
            } else {
              const p =
                idx === resumeIdx
                  ? bars[haltStartIdx - 1]!.close
                  : makeBullTrendPrice(60_000, idx, 0.0032);
              bars.push({
                date: ymd,
                open: p,
                high: p + 200,
                low: p - 200,
                close: p,
                volume: 500_000,
                tradingValue: 300_000_000_000,
              });
            }
          }
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        if (code === '000660') {
          // d6 시가에 직전 종가 대비 정확히 KRX 하한가(lowerLimit)로 개장 -> d6 매도 보류 후 d7 정상 개장 시가 체결
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            if (idx === evalStartIdx + 6) {
              const prevClose = bars[idx - 1]!.close;
              const { lowerLimit } = computeKrxPriceLimits(prevClose, false);
              bars.push({
                date: ymd,
                open: lowerLimit,
                high: lowerLimit,
                low: lowerLimit,
                close: lowerLimit,
                volume: 80_000,
                tradingValue: 20_000_000_000,
              });
            } else {
              const p =
                idx > evalStartIdx + 6
                  ? bars[idx - 1]!.close
                  : makeBullTrendPrice(140_000, idx, 0.0029);
              bars.push({
                date: ymd,
                open: p,
                high: p + 500,
                low: p - 500,
                close: p,
                volume: 300_000,
                tradingValue: 200_000_000_000,
              });
            }
          }
          return {
            code,
            name: 'SK하이닉스',
            instrumentKind: 'stock',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        if (code === '069500') {
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            const bullP = makeBullTrendPrice(32_000, idx, 0.0022);
            const p =
              idx < evalStartIdx + 5
                ? bullP
                : Math.round((bars[evalStartIdx + 4]!.close * 0.82) / 100) * 100;
            bars.push({
              date: ymd,
              open: p,
              high: p + 100,
              low: p - 100,
              close: p,
              volume: 500_000,
              tradingValue: 200_000_000_000,
            });
          }
          return {
            code,
            name: 'KODEX 200',
            instrumentKind: 'etf',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        return null;
      },
    });

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture4-halted-and-limits',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    // d1: 035420 상한가 잠금 -> LIMIT_LOCKED_BUY_SKIPPED 기록 및 보유 0주, 익일(d2 비리밸런싱일)에도 매수 추격 없음!
    const res1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    const naverSkipTrade = res1.settlementRecord!.payload.trades.find(
      (t) =>
        t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' &&
        t.slippageBps === 10 &&
        t.code === '035420',
    );
    assert.equal(naverSkipTrade?.deferReason, 'LIMIT_LOCKED_BUY_SKIPPED');
    assert.equal(naverSkipTrade?.qty, 0);
    assert.equal(
      res1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['035420'],
      undefined,
    );

    // d2(비리밸런싱일): 상한가 스킵된 035420이 이월 매수되지 않고 현금 그대로 유지됨을 확인 (n2 동결 의미론)
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const res2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
    });
    assert.equal(
      res2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['035420'],
      undefined,
      'n2 규칙: 상한가 미체결 매수는 다음 정기 리밸런싱 전까지 추격 매수하지 않아야 합니다.',
    );

    // d3..d5 진행 (d5에서 전량 청산 주문서 봉인)
    for (let idx = evalStartIdx + 3; idx <= evalStartIdx + 5; idx++) {
      const ymd = allDatesYmd[idx]!;
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
    }
    const preHaltClose005930 =
      symbols.get('005930')!.rawBars[haltStartIdx - 1]!.close;

    // d6: 005930은 HALTED_DEFERRED, 000660은 LIMIT_LOCKED_SELL_DEFERRED!
    const res6 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d6),
      recordedAtIso: `${toIsoCalendarDate(d6)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d6),
    });
    const trades6 = res6.settlementRecord!.payload.trades.filter(
      (t) => t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' && t.slippageBps === 10,
    );
    assert.equal(
      trades6.find((t) => t.code === '005930')?.deferReason,
      'HALTED_DEFERRED',
    );
    assert.equal(
      trades6.find((t) => t.code === '000660')?.deferReason,
      'LIMIT_LOCKED_SELL_DEFERRED',
    );
    const sleeveAD6 = res6.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.equal(sleeveAD6.positions['005930']?.lastTradableRawClose, preHaltClose005930);
    assert.equal(sleeveAD6.positions['005930']?.isHaltedToday, true);
    assert.equal(sleeveAD6.exitStallDaysByCode['005930'] ?? 0, 0);
    assert.equal(sleeveAD6.exitStallDaysByCode['000660'] ?? 0, 0);

    // d7: 하한가가 풀린 000660은 이월 매도가 즉시 체결되어 포지션 소멸, 005930은 계속 HALTED 유지
    const d7 = allDatesYmd[evalStartIdx + 7]!;
    const res7 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d7),
      recordedAtIso: `${toIsoCalendarDate(d7)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d7),
    });
    const sleeveAD7 = res7.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.equal(
      sleeveAD7.positions['000660'],
      undefined,
      '하한가 매도 이월분(000660)은 익일 정상 시가에 전량 체결되어야 합니다.',
    );

    // d8..d11 (총 6거래일 연속 정지): 킬스위치 #2(5일 상한)가 발동하지 않고 HALTED 보유 유지되어야 함!
    for (let idx = evalStartIdx + 8; idx <= haltEndIdx; idx++) {
      const ymd = allDatesYmd[idx]!;
      const r = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      assert.equal(r.status, 'SETTLED_AND_SEALED', '6일 연속 거래정지에도 킬스위치가 오발동하면 안 됩니다.');
      assert.equal(r.gateSummary?.killSwitchTriggered, false);
      assert.equal(r.gateSummary?.maxConsecutiveExitStallDays, 0);
    }

    // d12: 거래 재개 즉시 005930 전량 청산 완료
    const d12 = allDatesYmd[resumeIdx]!;
    const res12 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d12),
      recordedAtIso: `${toIsoCalendarDate(d12)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d12),
    });
    assert.equal(
      res12.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930'],
      undefined,
    );
  });
});

// ============================================================================
// 픽스처 ⑤: 일간 <= 1.0% ADV 부분 청산 이월 · 5bp/10bp 이중 원장 · 현금배당 15.4% 원천징수 · 매도 거래세 20bp
// ============================================================================

test('픽스처 ⑤ [ADV·세금·마찰]: 일간 <=1.0% 사전 20일 ADV 부분 청산 다일 이월, 5bp/10bp 이중 원장, 일반계좌 현금배당 15.4% 원천징수(연금 0%) 및 주식 매도 거래세 20bp가 원 단위로 일치한다', () => {
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!; // 초기 매수 (이때 005930 20일 ADV = 500억 -> 1,250만 원 전액 단번에 매수)
    const d2 = allDatesYmd[evalStartIdx + 2]!; // 현금배당 exDate (005930 주당 1,000원, 360750 ETF 분배금 좌당 500원, payDate = d4)
    const d4 = allDatesYmd[evalStartIdx + 4]!; // 배당 지급일 (receivable -> cash 전환)

    // d2 이후부터 005930의 일거래대금이 4억 원으로 급감 -> 20일 뒤인 evalStartIdx + 25 시점에는 사전 20일 중앙값 ADV가 4억 원(1% = 400만 원/일)!
    // 따라서 약 1,300만 원어치 보유 포지션을 전량 청산할 때 하루 최대 400만 원씩 4거래일에 걸쳐 분할 청산됨을 증명!
    const lowLiqStartIdx = evalStartIdx + 2;
    const exitSignalIdx = evalStartIdx + 25; // stepIndex = 25 (% 5 === 0 리밸런싱일, 069500 약세 전환)

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          // exitSignalIdx 직전까지 상승 추세(60일 중앙값 ADV=500억 >= 20억 유지)로 보유를 유지하되,
          // lowLiqStartIdx부터 일거래대금이 4억 원으로 낮아져 23일 뒤(exitSignalIdx) 시점에는 20일 중앙값 ADV=4억 원(1%=400만 원)이 됨!
          const bars = buildSyntheticBars(dates, (idx) => {
            const p = makeBullTrendPrice(50_000, idx, 0.0034);
            const tv = idx >= lowLiqStartIdx ? 400_000_000 : 500_000_000_000;
            return { open: p, close: p, tradingValue: tv };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        if (code === '069500') {
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            const bullP = makeBullTrendPrice(32_000, idx, 0.0022);
            const p =
              idx < exitSignalIdx
                ? bullP
                : Math.round((bars[exitSignalIdx - 1]!.close * 0.82) / 100) * 100;
            bars.push({
              date: ymd,
              open: p,
              high: p + 100,
              low: p - 100,
              close: p,
              volume: 500_000,
              tradingValue: 200_000_000_000,
            });
          }
          return {
            code,
            name: 'KODEX 200',
            instrumentKind: 'etf',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        return null;
      },
    });

    const caBundle: ForwardCorporateActionBundle = {
      verifiedEvents: [
        {
          eventId: 'ca-005930-div-1000',
          code: '005930',
          eventType: 'cash_dividend',
          announceDate: toIsoCalendarDate(d0),
          exDate: toIsoCalendarDate(d2),
          ratioNum: 1,
          ratioDen: 1,
          cashAmount: 1_000,
          sourceKind: 'dart',
          sourceUrl: SAMPLE_SOURCE_URL,
          sourceDocSha256: SAMPLE_DOC_SHA256,
          ruleVersion: CORPORATE_ACTION_RULE_VERSION,
        },
      ],
      auxEvents: [
        {
          eventId: 'aux-005930-div-paydate',
          code: '005930',
          eventType: 'share_listing_or_pay_schedule',
          relatedEventId: 'ca-005930-div-1000',
          announceDate: toIsoCalendarDate(d0),
          exDate: toIsoCalendarDate(d2),
          payDate: toIsoCalendarDate(d4),
          verified: true,
          sourceKind: 'ksd',
          sourceUrl: SAMPLE_SOURCE_URL,
          sourceDocSha256: SAMPLE_DOC_SHA256,
          ruleVersion: CORPORATE_ACTION_RULE_VERSION,
        },
        {
          eventId: 'aux-360750-etf-dist-500',
          code: '360750',
          eventType: 'etf_distribution',
          announceDate: toIsoCalendarDate(d0),
          exDate: toIsoCalendarDate(d2),
          payDate: toIsoCalendarDate(d4),
          cashAmount: 500,
          verified: true,
          sourceKind: 'ksd',
          sourceUrl: SAMPLE_SOURCE_URL,
          sourceDocSha256: SAMPLE_DOC_SHA256,
          ruleVersion: CORPORATE_ACTION_RULE_VERSION,
        },
      ],
    };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture5-adv-tax-dual-slippage',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
      corporateActions: caBundle,
    });

    // d1: 5bp vs 10bp 이중 원장 매수 체결 비교
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
      corporateActions: caBundle,
    });
    const buy5 = r1.settlementRecord!.payload.trades.find(
      (t) =>
        t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' &&
        t.slippageBps === 5 &&
        t.code === '005930',
    )!;
    const buy10 = r1.settlementRecord!.payload.trades.find(
      (t) =>
        t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' &&
        t.slippageBps === 10 &&
        t.code === '005930',
    )!;
    assert.ok(buy10.execPriceRaw >= buy5.execPriceRaw, '10bp 매수 체결단가는 5bp 이상이어야 합니다.');
    assert.equal(buy10.feeWon, Math.round((buy10.grossWon * 2) / 10_000));
    assert.equal(buy10.sellTxTaxWon, 0);

    // d2: 배당락일 — 슬리브 A(일반계좌) 005930 현금배당 15.4% 원천징수 vs BM-2(연금저축) 360750 분배금 0% 과세이연!
    const r2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      corporateActions: caBundle,
    });
    const sleeveAD2 = r2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    const expectedGrossDivA = buy10.qty * 1_000;
    const expectedWithheldA = Math.round(expectedGrossDivA * 0.154);
    const expectedNetDivA = expectedGrossDivA - expectedWithheldA;
    assert.equal(sleeveAD2.receivableDivWon, expectedNetDivA);
    assert.equal(sleeveAD2.cumIncomeTaxWon, expectedWithheldA);

    const bm2D2 = r2.settlementRecord!.payload.portfolios10bp.bm2_tiger_spx_bh;
    const bm2Qty = bm2D2.positions['360750']!.qty;
    assert.equal(bm2D2.receivableDivWon, bm2Qty * 500, '연금저축 분배금은 원천징수 0원 전액 미수 계상되어야 합니다.');
    assert.equal(bm2D2.cumIncomeTaxWon, 0);

    // d3, d4 진행 -> d4(payDate)에 미수배당금이 0원이 되고 cashWon에 정확히 입금 확인
    const cashBeforePayA = sleeveAD2.cashWon;
    for (const idx of [evalStartIdx + 3, evalStartIdx + 4]) {
      const ymd = allDatesYmd[idx]!;
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
        corporateActions: caBundle,
      });
    }
    const verifiedAfterPay = verifyForwardPaperChain(ledgerDir);
    const sleeveAD4 = verifiedAfterPay.state!.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.equal(sleeveAD4.receivableDivWon, 0);
    assert.equal(sleeveAD4.cashWon, cashBeforePayA + expectedNetDivA);

    // d5..d25 진행 (d25에서 전량 청산 주문서 봉인)
    for (let idx = evalStartIdx + 5; idx <= exitSignalIdx; idx++) {
      const ymd = allDatesYmd[idx]!;
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
        corporateActions: caBundle,
      });
    }

    // d26..d29: 005930 사전 20일 ADV = 4억 원 -> 일간 최대 매도 금액 <= 400만 원(1.0% ADV)으로 다일 부분 청산 이월 증명!
    let partialSellDays = 0;
    for (let idx = exitSignalIdx + 1; idx <= exitSignalIdx + 5; idx++) {
      const ymd = allDatesYmd[idx]!;
      const stepRes = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
        corporateActions: caBundle,
      });
      const sell10 = stepRes.settlementRecord!.payload.trades.find(
        (t) =>
          t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' &&
          t.slippageBps === 10 &&
          t.code === '005930' &&
          t.side === 'sell',
      );
      if (sell10 && sell10.qty > 0) {
        partialSellDays += 1;
        assert.ok(
          sell10.exAnte20dAdvPct <= 1.0 + 1e-9,
          `일간 ADV 비중(${sell10.exAnte20dAdvPct}%)은 1.0% 이하여야 합니다.`,
        );
        // 국내 주식 매도 증권거래세 20bp 및 수수료 2bp 원 단위 정합성 검증
        assert.equal(sell10.feeWon, Math.round((sell10.grossWon * 2) / 10_000));
        assert.equal(sell10.sellTxTaxWon, Math.round((sell10.grossWon * 20) / 10_000));
        assert.equal(sell10.withheldTaxWon, 0, '소액주주 국내 보통주 매도차익 원천징수세는 0원이어야 합니다.');
      }
      if (
        !stepRes.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022
          .positions['005930']
      ) {
        break;
      }
    }
    assert.ok(
      partialSellDays >= 3,
      `1.0% ADV 하드 캡으로 인해 최소 3거래일 이상 다일 분할 청산되어야 합니다(실측 ${partialSellDays}일).`,
    );
    const finalChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(
      finalChain.state!.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930'],
      undefined,
    );
    assert.ok(
      (finalChain.state!.latestGateSummary?.taxAlpha10bpSavedWon ?? 0) >= 0,
      '계좌 분리 주력 원장은 단일 일반계좌 38.5% 대조 원장 대비 세금 알파(>= 0원)를 확보해야 합니다.',
    );
  });
});

// ============================================================================
// 픽스처 ⑥ (C1 · M-1 · B-2 필수!): 실제 보유 중 미등록 1:50 분할 CORP_ACTION_PENDING 보류, 다일 영속 종가 동결(pendingCorporateActionHolds) 및 뒤늦은 사후 큐레이션(qty×50) 증명
// ============================================================================

test('픽스처 ⑥ [C1·M-1·B-2 필수]: 실제 보유 중인 005930의 미등록 1:50 액면분할 시 CORP_ACTION_PENDING 보류하고, 마감 초과 강제 보류 시 다음 날(d3) 일반 실행에서도 동결·MDD(<5%)가 유지되며 d4 사후 큐레이션 시 qty×50·원가 보존·보류 해제가 완료된다', () => {
  const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
  const evalStartIdx = 135;
  const d0 = allDatesYmd[evalStartIdx]!;
  const d1 = allDatesYmd[evalStartIdx + 1]!;
  const d2 = allDatesYmd[evalStartIdx + 2]!; // 005930 1:50 액면분할일 (초기에는 verified 이벤트 미등록!)
  const d3 = allDatesYmd[evalStartIdx + 3]!; // 000660 10% 주식배당(-9.1%라 ±30% 이내지만 adj/raw 계수 변동)
  const d4 = allDatesYmd[evalStartIdx + 4]!;
  const splitIdx = evalStartIdx + 2;
  const stockDivIdx = evalStartIdx + 3;

  // 6-A) 당일 재시도 슬롯(19:30 KST) 큐레이션 재개 및 C1 조건 ②(000660 ±30% 이내 adj/raw 괴리) 실보유 검증
  withTempLedgerDir((ledgerDir) => {
    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          // M-1 수리: Vol20 > 1% 및 상위 모멘텀을 갖도록 makeBullTrendPrice로 생성해 d1 실제 보유(qty > 0) 보장!
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const pre = makeBullTrendPrice(2_000_000, idx, 0.0035);
            const p = idx < splitIdx ? pre : Math.round(pre / 50 / 100) * 100;
            return { open: p, close: p, tradingValue: 500_000_000_000 };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        if (code === '000660') {
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const base = makeBullTrendPrice(140_000, idx, 0.0032);
            const p = idx < stockDivIdx ? base : Math.round((base * 10) / 11 / 100) * 100; // -9.1% (±30% 내부!)
            return { open: p, close: p, tradingValue: 300_000_000_000 };
          });
          return {
            code,
            name: 'SK하이닉스',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        return null;
      },
    });

    const getPointInTimeSymbols = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d2) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d2
              ? { ...b, open: b.open / 50, high: b.high / 50, low: b.low / 50, close: b.close / 50 }
              : b,
          ),
        });
      }
      if (curYmd >= d3) {
        const h = base.get('000660')!;
        base.set('000660', {
          ...h,
          adjustedBars: h.rawBars.map((b) =>
            b.date < d3
              ? {
                  ...b,
                  open: (b.open * 10) / 11,
                  high: (b.high * 10) / 11,
                  low: (b.low * 10) / 11,
                  close: (b.close * 10) / 11,
                }
              : b,
          ),
        });
      }
      return base;
    };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture6a-c1-same-day-curation',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: getPointInTimeSymbols(d0),
    });

    // d1: 초기 매수 체결 및 005930 / 000660 실제 보유(qty > 0) 명시 어설션 (M-1 허수 어설션 원천 제거!)
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d1),
    });
    const pos005930D1 =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930'];
    const pos000660D1 =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['000660'];
    assert.ok(pos005930D1 && pos005930D1.qty > 0, 'd1 정산 후 005930을 실제로 보유 중이어야 합니다.');
    assert.ok(pos000660D1 && pos000660D1.qty > 0, 'd1 정산 후 000660을 실제로 보유 중이어야 합니다.');

    const beforePendingChain = verifyForwardPaperChain(ledgerDir);
    const seqBeforeD2 = beforePendingChain.recordCount;

    // 1) d2 18:15 KST 1차 실행: verified 이벤트 없이 1:50 액면분할 시세 유입 -> CORP_ACTION_PENDING 즉시 보류!
    const pendingRes = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d2),
      corporateActions: { verifiedEvents: [] },
    });
    assert.equal(pendingRes.status, 'CORP_ACTION_PENDING');
    assert.equal(pendingRes.settlementRecord, null);
    assert.equal(pendingRes.intentRecord, null);
    assert.ok(
      pendingRes.pendingCorporateActions.some(
        (s) => s.code === '005930' && s.trigger === 'OPEN_OUTSIDE_KRX_PRICE_LIMIT',
      ),
    );

    const afterPendingChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(afterPendingChain.recordCount, seqBeforeD2);
    assert.equal(afterPendingChain.state?.status, 'active');
    assert.equal(afterPendingChain.state?.latestGateSummary?.killSwitchTriggered, false);

    // 2) 당일 19:30 KST 큐레이션 후 재실행 -> 실제 보유 좌수 × 50, 원가 보존, affectedLedgers 비어 있지 않음, MDD < 5%!
    const curatedSplitEvent: CorporateActionEventRecord = {
      eventId: 'ca-005930-curated-split-1to50',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const resumedD2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T19:30:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d2),
      corporateActions: { verifiedEvents: [curatedSplitEvent] },
    });
    assert.equal(resumedD2.status, 'SETTLED_AND_SEALED');
    const pos005930D2 =
      resumedD2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.equal(pos005930D2.qty, pos005930D1.qty * 50);
    assert.equal(pos005930D2.totalCostBasisWon, pos005930D1.totalCostBasisWon);
    assert.ok((resumedD2.gateSummary?.mdd10bpByPortfolioPct.sleeveA ?? 100) < 5.0);

    const chainAfterD2 = verifyForwardPaperChain(ledgerDir);
    const splitAppliedRec = chainAfterD2.records.find(
      (r): r is ForwardChainRecord<'CORP_ACTION_APPLIED'> =>
        r.recordType === 'CORP_ACTION_APPLIED' &&
        (r.payload as CorpActionAppliedPayload).eventId === 'ca-005930-curated-split-1to50',
    );
    assert.ok(splitAppliedRec && splitAppliedRec.payload.affectedLedgers.length > 0);

    // 3) d3: 실제 보유 중인 000660의 ±30% 이내(-9.1%) 미등록 10% 주식배당 -> C1 조건 ② 차단!
    const driftPendingD3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d3),
      corporateActions: { verifiedEvents: [curatedSplitEvent] },
    });
    assert.equal(driftPendingD3.status, 'CORP_ACTION_PENDING');
    assert.ok(
      driftPendingD3.pendingCorporateActions.some(
        (s) =>
          s.code === '000660' &&
          s.trigger === 'RAW_ADJ_FACTOR_DRIFT_WITHOUT_VERIFIED_EVENT',
      ),
    );
  });

  // 6-B) B-2 핵심 실증: d2 미등록 1:50 분할 마감 초과 강제 보류 -> d3 일반 실행에서도 영속 동결 유지(MDD < 5% 불변) -> d4 뒤늦은 exDate=d2 큐레이션 시 qty×50 적용 및 보류 해제!
  withTempLedgerDir((ledgerDir) => {
    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const pre = makeBullTrendPrice(2_000_000, idx, 0.0035);
            const p = idx < splitIdx ? pre : Math.round(pre / 50 / 100) * 100;
            return { open: p, close: p, tradingValue: 500_000_000_000 };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        return null;
      },
    });

    const getPit005930SplitOnly = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d2) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d2
              ? { ...b, open: b.open / 50, high: b.high / 50, low: b.low / 50, close: b.close / 50 }
              : b,
          ),
        });
      }
      return base;
    };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture6b-b2-persistent-hold-and-delayed-curation',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: getPit005930SplitOnly(d0),
    });

    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d1),
    });
    const posD1 =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.ok(posD1 && posD1.qty > 0, '005930 실제 보유 확인');
    const frozenCloseExpected = posD1.lastTradableRawClose;

    // ① d2 1차 일반 실행: CORP_ACTION_PENDING
    const d2Pending = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d2),
    });
    assert.equal(d2Pending.status, 'CORP_ACTION_PENDING');

    // ② d2 마감 초과 강제 보류 전환 -> pendingCorporateActionHolds 영속 봉인
    const d2ForcedHold = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d3)}T08:01:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d2),
      forceMissedSealHoldOnPendingDeadlineExceeded: true,
    });
    assert.equal(d2ForcedHold.status, 'SETTLED_AND_SEALED');
    assert.equal(d2ForcedHold.settlementMode, 'missed_seal_hold');
    assert.equal(d2ForcedHold.settlementRecord!.payload.pendingCorporateActionHolds.length, 1);
    assert.equal(d2ForcedHold.settlementRecord!.payload.pendingCorporateActionHolds[0]?.code, '005930');
    assert.equal(
      d2ForcedHold.settlementRecord!.payload.pendingCorporateActionHolds[0]?.frozenRawClose,
      frozenCloseExpected,
    );
    const mddAfterD2 = d2ForcedHold.gateSummary!.mdd10bpByPortfolioPct.sleeveA;
    assert.ok(mddAfterD2 < 5.0);

    // ③ d3 일반 실행(force 플래그 없음, 아직 미큐레이션!): 동결이 절대 풀리지 않고 frozenRawClose 및 MDD < 5% 유지!
    const d3NormalWhileHeld = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d3),
    });
    assert.equal(d3NormalWhileHeld.status, 'SETTLED_AND_SEALED');
    assert.equal(
      d3NormalWhileHeld.settlementRecord!.payload.pendingCorporateActionHolds.length,
      1,
      'd3 일반 배치가 돌아도 미큐레이션 상태에서는 pendingCorporateActionHolds 동결이 해제되면 안 됩니다.',
    );
    const posD3 =
      d3NormalWhileHeld.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.equal(posD3.qty, posD1.qty);
    assert.equal(posD3.lastTradableRawClose, frozenCloseExpected);
    assert.ok(
      (d3NormalWhileHeld.gateSummary?.mdd10bpByPortfolioPct.sleeveA ?? 100) < 5.0,
      'd3 일반 실행에서 분할 전 좌수×분할 후 가격으로 평가되어 허위 폭락(18%+ MDD)이 봉인되면 안 됩니다.',
    );

    // ④-a d4에 잘못된 비율(1:10)을 큐레이션하면 VERIFIED_EVENT_FACTOR_MISMATCH로 CORP_ACTION_PENDING 거부!
    const wrongRatioEvent: CorporateActionEventRecord = {
      eventId: 'ca-005930-wrong-1to10',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 10,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const d4WrongCuration = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d4),
      recordedAtIso: `${toIsoCalendarDate(d4)}T18:15:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d4),
      corporateActions: { verifiedEvents: [wrongRatioEvent] },
    });
    assert.equal(d4WrongCuration.status, 'CORP_ACTION_PENDING');

    // ④-b d4에 정확한 exDate=d2 verified 1:50 분할 이벤트 큐레이션 후 실행 -> qty×50, 원가 보존, affectedLedgers>0, 보류 완전 해제!
    const delayedSplitEvent: CorporateActionEventRecord = {
      eventId: 'ca-005930-delayed-curated-1to50',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const d4Resolved = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d4),
      recordedAtIso: `${toIsoCalendarDate(d4)}T19:30:00+09:00`,
      symbolsByCode: getPit005930SplitOnly(d4),
      corporateActions: { verifiedEvents: [delayedSplitEvent] },
    });
    assert.equal(d4Resolved.status, 'SETTLED_AND_SEALED');
    assert.equal(
      d4Resolved.settlementRecord!.payload.pendingCorporateActionHolds.length,
      0,
      '정확한 verified 이벤트 큐레이션 적용 직후 pendingCorporateActionHolds가 해제되어야 합니다.',
    );
    const posD4 =
      d4Resolved.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.equal(posD4.qty, posD1.qty * 50);
    assert.equal(posD4.totalCostBasisWon, posD1.totalCostBasisWon);
    assert.ok((d4Resolved.gateSummary?.mdd10bpByPortfolioPct.sleeveA ?? 100) < 5.0);

    const verifiedFinal = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedFinal.valid, true);
    assert.equal(verifiedFinal.state?.pendingCorporateActionHolds.size, 0);
    const appliedRecD4 = verifiedFinal.records.find(
      (r): r is ForwardChainRecord<'CORP_ACTION_APPLIED'> =>
        r.recordType === 'CORP_ACTION_APPLIED' &&
        (r.payload as CorpActionAppliedPayload).eventId === 'ca-005930-delayed-curated-1to50',
    );
    assert.ok(
      appliedRecD4 && appliedRecD4.payload.affectedLedgers.length > 0,
      '사후 큐레이션 CORP_ACTION_APPLIED의 affectedLedgers가 실제로 채워져야 합니다.',
    );
  });
});

// ============================================================================
// 보조 아키텍처·규약 검증: C2 · n1 · n3 · n5 · n6 · SQLite(DELETE) · CLI · 순수성
// ============================================================================

test('보조 검증 [C2·n1·n3·n5]: 공유 enum 무침습 유지, 합병·즉시상폐 0원 정산, n1 연금 화이트리스트 동결, n3 증인 연속 3회 누락 보류 및 n5 배당 주석을 검증한다', () => {
  // C2: 기존 shared/quant/corporate-actions.ts 공유 enum 9종 불변 확인
  assert.deepEqual(CORPORATE_ACTION_EVENT_TYPES, [
    'split',
    'reverse_split',
    'bonus_issue',
    'rights_issue',
    'stock_dividend',
    'capital_reduction',
    'merger',
    'spinoff',
    'cash_dividend',
  ]);

  // n1: pensionEligibleWhitelist 오버라이드 시 configFreezeSha256 변경 및 슬리브 B 후보 제한 확인
  const defaultFrozen = freezeAlphaForwardPaperConfig();
  const whitelistFrozen = freezeAlphaForwardPaperConfig({
    pensionEligibleWhitelist: new Set(['411060']), // 금현물 1종만 허용
  });
  assert.notEqual(defaultFrozen.configFreezeSha256, whitelistFrozen.configFreezeSha256);
  assert.deepEqual(whitelistFrozen.config.pensionEligibleWhitelist, ['411060']);
  assert.equal(defaultFrozen.config.predictionBandCaveatNote, FORWARD_PREDICTION_BAND_CAVEAT_NOTE);

  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'aux-c2-n1-n3-test',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configInput: {
        pensionEligibleWhitelist: new Set(['411060']),
      },
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    // n1 화이트리스트 적용 확인: 슬리브 B 목표 비중에 오직 411060만 편입됨
    assert.deepEqual(boot.initialIntentRecord?.payload.targets.sleeveBPension, {
      '411060': 1.0,
    });
    // 참고 슬리브 B-Full은 선물 261240까지 포함해 경쟁
    assert.ok(
      Object.keys(boot.initialIntentRecord?.payload.targets.shadowBFull ?? {}).length >= 1,
    );

    // n3: 증인 영수증 1회·2회 연속 누락(단발 GitHub 장애)은 active 유지, 3회 연속 누락 시 paused_witness_outage 보류 전환!
    const w1 = recordForwardWitnessResult({
      ledgerDir,
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:20:00+09:00`,
      outcome: { status: 'missing', failureReason: 'GitHub API 502 Bad Gateway #1' },
    });
    assert.equal(w1.consecutiveWitnessMissing, 1);
    assert.equal(w1.pausedByWitnessOutage, false);

    stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
      witnessOutcome: { status: 'missing', failureReason: 'GitHub API 503 #2' },
    });
    assert.equal(verifyForwardPaperChain(ledgerDir).state?.status, 'active');

    const r2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      witnessOutcome: { status: 'missing', failureReason: 'GitHub API 503 #3' },
    });
    assert.equal(r2.status, 'SETTLED_AND_PAUSED');
    assert.equal(verifyForwardPaperChain(ledgerDir).state?.status, 'paused_witness_outage');

    // 증인 채널 복구 후 영수증 앵커링 시 active 복귀 및 C2 즉시 상장폐지(0원 정산) 회계 확인
    recordForwardWitnessResult({
      ledgerDir,
      recordedAtIso: `${toIsoCalendarDate(d2)}T21:00:00+09:00`,
      outcome: { status: 'anchored', witnessReceiptId: 'gh-issuecomment-999123' },
    });
    assert.equal(verifyForwardPaperChain(ledgerDir).state?.status, 'active');

    const delistAux: ForwardPaperAuxEvent = {
      eventId: 'aux-005930-immediate-delist',
      code: '005930',
      eventType: 'delisting',
      announceDate: toIsoCalendarDate(d2),
      exDate: toIsoCalendarDate(d3),
      delistingStage: 'immediate_zero',
      verified: true,
      sourceKind: 'kind',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [delistAux] },
    });
    assert.equal(r3.status, 'SETTLED_AND_SEALED');
    assert.equal(
      r3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930'],
      undefined,
      '즉시 상장폐지(immediate_zero) 종목은 0원으로 정산되어 보유 목록에서 제거되어야 합니다.',
    );
  });
});

test('보조 검증 [n6]: alpha-2024-2026-engine에서 weightSum > 1 정규화 후 비중이 1e-6 이하로 작아진 보유 종목이 2-A 불변식 오발동 예외를 일으키지 않는다', () => {
  const dates = ['20260601', '20260602', '20260603'];
  const mkSeries = (code: string, name: string): AlignedAssetSeries => {
    const bars = buildSyntheticBars(dates, () => ({
      open: 10_000,
      close: 10_000,
      tradingValue: 50_000_000_000,
    }));
    return {
      spec: buildDomesticCommonStockSpec(code, name),
      actualName: name,
      firstBarDate: dates[0]!,
      lastBarDate: dates[dates.length - 1]!,
      median2023TradingValueWon: 50_000_000_000,
      mean2023TradingValueWon: 50_000_000_000,
      warmupBarsBefore2023: 250,
      warmupBarsBefore2024: 500,
      alignedBars: bars,
    };
  };

  const assets = new Map<string, AlignedAssetSeries>([
    ['005930', mkSeries('005930', '삼성전자')],
    ['000660', mkSeries('000660', 'SK하이닉스')],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  // 첫날 005930을 50% 매수한 뒤, 둘째 날 rawW(005930)=1.5e-6 (> 1e-6) 및 rawW(000660)=2.0 (weightSum > 2.0)을 반환해
  // 정규화 후 005930의 targetW가 ~0.75e-6 (<= 1e-6)으로 떨어지는 경계 조건 재현!
  const boundaryStrategy: MultiAssetStrategyDefinition = {
    id: 'n6_boundary_probe',
    label: 'n6 정규화 경계 테스트',
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx): MorningExecutionPlan => {
      if (ctx.dayIndex === 0) {
        const w0: Record<string, number> = { '005930': 0.5 };
        return { openTargetWeights: w0 };
      }
      const w1: Record<string, number> = { '005930': 1.5e-6, '000660': 2.0 };
      return { openTargetWeights: w1 };
    },
  };

  const sim = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['005930', '000660'],
    macro: emptyMacro,
    strategy: boundaryStrategy,
    evalFrom: '20260601',
    evalTo: '20260603',
    costAndTax: {
      initialCapitalWon: 50_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
    },
  });
  assert.equal(sim.equityCurve.length, 3);
  assert.equal(sim.cashFloorViolations, 0);
});

test('보조 검증 [CLI · SQLite DELETE 뷰 · 경로/시계 위생]: 오프라인 CLI 리플레이·체인 검증·읽기 전용 SQLite(journal_mode=DELETE) 조회 및 상시 운영 경로 보호가 완벽히 동작한다', () => {
  // 1) 상시 운영 원장 보호 경로(~/.local/share/gon-stock03/data) 접근 차단 확인
  const liveProtectedPath = join(homedir(), '.local', 'share', 'gon-stock03', 'data', 'sub');
  assert.throws(
    () => resolveSafeForwardLedgerPaths(liveProtectedPath, { ensureDir: true }),
    (err: unknown) =>
      err instanceof ForwardPaperError && err.code === 'UNSAFE_LEDGER_PATH',
  );

  // 2) 오프라인 JSON 픽스처를 통한 CLI replay -> verify-chain -> status -> readOnly SQLite 검증
  withTempLedgerDir((workDir) => {
    const ledgerDir = join(workDir, 'ledger');
    const fixturePath = join(workDir, 'offline-fixture.json');
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const evalSlice = allDatesYmd.slice(evalStartIdx, evalStartIdx + 7).map((d) => toIsoCalendarDate(d));

    const payload: ForwardOfflineFixturePayload = {
      runId: 'cli-e2e-fixture',
      startedDate: evalSlice[0]!,
      evalDates: evalSlice,
      symbols: Array.from(symbols.values()),
    };
    writeFileSync(fixturePath, JSON.stringify(payload), 'utf8');

    const replayLogs: string[] = [];
    const replayOut = runForwardPaperCli(
      ['replay', '--ledger-dir', ledgerDir, '--fixture-file', fixturePath, '--json'],
      (l) => replayLogs.push(l),
    );
    assert.equal(replayOut.exitCode, 0);
    const replayParsed = JSON.parse(replayLogs[0]!) as {
      ok: boolean;
      settledTradingDays: number;
      chainVerified: boolean;
      sqlite: { sqlitePath: string; journalMode: string; integrityCheck: string };
    };
    assert.equal(replayParsed.ok, true);
    assert.equal(replayParsed.settledTradingDays, 6);
    assert.equal(replayParsed.chainVerified, true);
    assert.equal(replayParsed.sqlite.journalMode, 'delete');
    assert.equal(replayParsed.sqlite.integrityCheck, 'ok');

    // -wal / -shm 부수 파일이 0개이고 { readOnly: true } 오픈이 오류 없이 동작하는지 검증
    const dirEntries = readdirSync(ledgerDir);
    assert.equal(
      dirEntries.some((f) => f.endsWith('-wal') || f.endsWith('-shm') || f.endsWith('.tmp')),
      false,
      'journal_mode=DELETE SQLite 뷰에는 -wal/-shm/.tmp 파일이 존재해서는 안 됩니다.',
    );

    const roDb = new DatabaseSync(replayParsed.sqlite.sqlitePath, { readOnly: true });
    try {
      const meta = roDb.prepare('SELECT run_id, settled_trading_days, status FROM forward_run_meta').get() as {
        run_id: string;
        settled_trading_days: number;
        status: string;
      };
      assert.equal(meta.run_id, 'cli-e2e-fixture');
      assert.equal(meta.settled_trading_days, 6);
      assert.equal(meta.status, 'active');
    } finally {
      roDb.close();
    }

    const verifyLogs: string[] = [];
    const verifyOut = runForwardPaperCli(
      ['verify-chain', '--ledger-dir', ledgerDir, '--json'],
      (l) => verifyLogs.push(l),
    );
    assert.equal(verifyOut.exitCode, 0);
    assert.equal((JSON.parse(verifyLogs[0]!) as { valid: boolean }).valid, true);

    const rebuildOut = rebuildForwardPaperSqliteView(ledgerDir);
    assert.equal(rebuildOut.journalMode, 'delete');
    assert.equal(rebuildOut.integrityCheck, 'ok');
  });

  // 3) Slice 1 신규 순수 코어 파일의 기기 시계(Date.now/new Date), process/fetch 및 억제 주석 0건 검증
  const suppressionPattern = new RegExp(
    ['@ts-' + 'ignore', '@ts-expect-' + 'error', 'eslint-' + 'disable'].join('|'),
  );
  const slice1CoreFiles = [
    'shared/research/alpha-forward-paper-types.ts',
    'shared/research/alpha-forward-paper-ledger.ts',
    'shared/research/alpha-forward-paper-engine.ts',
  ];
  for (const rel of slice1CoreFiles) {
    const src = readFileSync(resolve(import.meta.dirname, '..', rel), 'utf8');
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bDate\.now\s*\(/.test(stripped), false, `${rel}에 Date.now()가 포함되어 있습니다.`);
    assert.equal(/\bnew\s+Date\s*\(/.test(stripped), false, `${rel}에 new Date()가 포함되어 있습니다.`);
    assert.equal(/\bprocess\b/.test(stripped), false, `${rel}에 process 식별자가 포함되어 있습니다.`);
    assert.equal(/\bfetch\b/.test(stripped), false, `${rel}에 fetch 식별자가 포함되어 있습니다.`);
    assert.equal(
      suppressionPattern.test(src),
      false,
      `${rel}에 타입/린트 억제 주석이 포함되어 있습니다.`,
    );
  }
  for (const rel of ['scripts/alpha-forward-paper-cli.ts', 'tests/alpha-forward-paper-slice1.test.ts']) {
    const src = readFileSync(resolve(import.meta.dirname, '..', rel), 'utf8');
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bfetch\s*\(/.test(stripped), false, `${rel}에 네트워크 fetch 호출이 포함되어 있습니다.`);
    assert.equal(
      suppressionPattern.test(src),
      false,
      `${rel}에 타입/린트 억제 주석이 포함되어 있습니다.`,
    );
  }
});

test('보조 검증 [M4 킬스위치 양성 발동 · 흡수합병 · 연말 38.5% 종합과세]: 실제 거래 가능일 연속 5일 미청산 시 LIQUIDITY_EXIT_STALL 발동, MDD 상한 돌파 시 MDD_BREACH 발동, 합병 승계 및 연말 23.1%p 추가 과세를 검증한다', () => {
  // (A) 거래 가능일 연속 5거래일 ADV 지연 시 LIQUIDITY_EXIT_STALL 킬스위치 양성 발동 검증
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const exitSignalIdx = evalStartIdx + 25;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          const bars = buildSyntheticBars(dates, (idx) => {
            const p = makeBullTrendPrice(50_000, idx, 0.0034);
            // exitSignalIdx 시점 20일 ADV = 1억 원(1% = 하루 100만 원) -> 1,300만 원 포지션 청산에 13일 소요 -> 5일째에 LIQUIDITY_EXIT_STALL 발동!
            const tv = idx >= evalStartIdx + 2 ? 100_000_000 : 500_000_000_000;
            return { open: p, close: p, tradingValue: tv };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        if (code === '069500') {
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            const bullP = makeBullTrendPrice(32_000, idx, 0.0022);
            const p =
              idx < exitSignalIdx
                ? bullP
                : Math.round((bars[exitSignalIdx - 1]!.close * 0.82) / 100) * 100;
            bars.push({
              date: ymd,
              open: p,
              high: p + 100,
              low: p - 100,
              close: p,
              volume: 500_000,
              tradingValue: 200_000_000_000,
            });
          }
          return {
            code,
            name: 'KODEX 200',
            instrumentKind: 'etf',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        return null;
      },
    });

    const d0 = allDatesYmd[evalStartIdx]!;
    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'm4-exit-stall-positive',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    let haltedRes = null;
    for (let idx = evalStartIdx + 1; idx <= exitSignalIdx + 8; idx++) {
      const ymd = allDatesYmd[idx]!;
      const r = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      if (r.status === 'SETTLED_AND_HALTED') {
        haltedRes = r;
        break;
      }
    }
    assert.ok(haltedRes !== null, '연속 5거래일 ADV 미소진 시 LIQUIDITY_EXIT_STALL로 정지되어야 합니다.');
    assert.equal(haltedRes!.gateSummary?.killSwitchReason, 'LIQUIDITY_EXIT_STALL');
    assert.equal(haltedRes!.gateSummary?.verdict, 'MODEL_FALSIFIED');
  });

  // (B) 합병 승계(merger_terms) 및 연말(2026-12-30) 38.5% 금융소득종합과세(+23.1%p 추가 차감) 정산 검증
  withTempLedgerDir((ledgerDir) => {
    const decDatesYmd = krxTradingDates('2026-05-01', '2026-12-30');
    const last2026Ymd = decDatesYmd[decDatesYmd.length - 1]!; // 2026년 최종 거래일 (다음 거래일은 2027-01-04)
    const d0Idx = decDatesYmd.length - 4;
    const d0 = decDatesYmd[d0Idx]!;
    const d1 = decDatesYmd[d0Idx + 1]!;
    const d2 = decDatesYmd[d0Idx + 2]!;
    const d3 = last2026Ymd;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (_code, _dates) => null,
    });
    // decDatesYmd(2026-12-30까지 포함)로 시계열 확장
    const extSymbols = new Map<string, ForwardSymbolBarBundle>();
    for (const [code, b] of symbols.entries()) {
      const bars = buildSyntheticBars(decDatesYmd, (idx) => {
        const p = makeBullTrendPrice(code === '069500' ? 32_000 : 80_000, idx, 0.0025);
        return { open: p, close: p, tradingValue: 300_000_000_000 };
      });
      extSymbols.set(code, { ...b, rawBars: bars, adjustedBars: bars });
    }

    const caBundle: ForwardCorporateActionBundle = {
      verifiedEvents: [
        {
          // 2,000만 원 종합과세 기준을 초과하는 고액 특별배당(총 배당소득 > 2,000만 원 유발)
          eventId: 'ca-005930-special-div',
          code: '005930',
          eventType: 'cash_dividend',
          announceDate: toIsoCalendarDate(d0),
          exDate: toIsoCalendarDate(d2),
          ratioNum: 1,
          ratioDen: 1,
          cashAmount: 300_000,
          sourceKind: 'dart',
          sourceUrl: SAMPLE_SOURCE_URL,
          sourceDocSha256: SAMPLE_DOC_SHA256,
          ruleVersion: CORPORATE_ACTION_RULE_VERSION,
        },
      ],
      auxEvents: [
        {
          // d2에 035420이 000660으로 2:1 흡수합병(구주 2주당 존속 1주) 승계
          eventId: 'aux-035420-into-000660-merger',
          code: '035420',
          eventType: 'merger_terms',
          announceDate: toIsoCalendarDate(d0),
          exDate: toIsoCalendarDate(d2),
          survivingCode: '000660',
          survivingSharesPerOldNum: 1,
          survivingSharesPerOldDen: 2,
          verified: true,
          sourceKind: 'dart',
          sourceUrl: SAMPLE_SOURCE_URL,
          sourceDocSha256: SAMPLE_DOC_SHA256,
          ruleVersion: CORPORATE_ACTION_RULE_VERSION,
        },
      ],
    };

    // 2027-01-04 특수 개장일 공지 주입(d3=2026-12-30에서 targetExecDate=2027-01-04 계산은 순수 거래일 조회이므로 정상 통과)
    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'merger-and-year-end-385-tax',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(extSymbols, d0),
      corporateActions: caBundle,
    });

    stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(extSymbols, d1),
      corporateActions: caBundle,
    });
    const r2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(extSymbols, d2),
      corporateActions: caBundle,
    });
    assert.equal(
      r2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['035420'],
      undefined,
      '흡수합병 소멸 종목(035420)은 존속법인(000660)으로 좌수·원가가 승계된 뒤 제거되어야 합니다.',
    );

    // d3(2026년 최종 거래일): shadow_single_general_38_5 원장에 2,000만 원 초과분 연말 23.1%p 종합과세 추가 차감 확인!
    const r3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(extSymbols, d3),
      corporateActions: caBundle,
    });
    const singleGenD3 =
      r3.settlementRecord!.payload.portfolios10bp.shadow_single_general_38_5;
    const sleeveAD3 =
      r3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022;
    assert.ok(
      singleGenD3.compTaxSettledYears.includes('2026'),
      '2026년 최종 거래일에 연말 종합과세 정산이 실행되어야 합니다.',
    );
    assert.ok(
      singleGenD3.cumIncomeTaxWon > sleeveAD3.cumIncomeTaxWon,
      '38.5% 종합과세 대조 원장의 누적 소득세는 15.4% 원천징수만 적용된 일반 원장보다 커야 합니다.',
    );
    assert.ok((r3.gateSummary?.taxAlpha10bpSavedWon ?? 0) > 0);
  });

  // (C) 연속 급락(매 거래일 -20%로 KRX ±30% 범위 내 연속 하락)으로 10bp MDD 상한 돌파 시 MDD_BREACH 킬스위치 양성 발동 검증
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const crashStartIdx = evalStartIdx + 2;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        const startP = code === '069500' ? 32_000 : code.startsWith('0') ? 100_000 : 25_000;
        const bars: ResearchDailyBar[] = [];
        for (let idx = 0; idx < dates.length; idx++) {
          const ymd = dates[idx]!;
          const p =
            idx < crashStartIdx
              ? makeBullTrendPrice(startP, idx, 0.003)
              : Math.max(1000, Math.round((bars[idx - 1]!.close * 0.8) / 100) * 100);
          bars.push({
            date: ymd,
            open: p,
            high: p + 50,
            low: Math.max(500, p - 50),
            close: p,
            volume: 500_000,
            tradingValue: 300_000_000_000,
          });
        }
        return {
          code,
          name: code,
          instrumentKind: code === '005930' || code === '000660' || code === '035420' || code === '005380' ? 'stock' : 'etf',
          rawBars: bars,
          adjustedBars: bars,
        };
      },
    });

    const d0 = allDatesYmd[evalStartIdx]!;
    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'm4-mdd-breach-positive',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    let mddHaltRes = null;
    for (let idx = evalStartIdx + 1; idx <= evalStartIdx + 7; idx++) {
      const ymd = allDatesYmd[idx]!;
      const r = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      if (r.status === 'SETTLED_AND_HALTED') {
        mddHaltRes = r;
        break;
      }
    }
    assert.ok(mddHaltRes !== null, 'MDD 상한 돌파 시 MDD_BREACH로 즉시 중단되어야 합니다.');
    assert.equal(mddHaltRes!.gateSummary?.killSwitchReason, 'MDD_BREACH');
    assert.equal(mddHaltRes!.gateSummary?.verdict, 'MODEL_FALSIFIED');
  });
});

// ============================================================================
// 적대적 감사 R2 회귀 테스트: M-2 · m8 · m1 · m2 · m3 · m7 · m9
// ============================================================================

test('R2 감사 회귀 [M-2·m8]: 비보유 유니버스 C1 이상치는 정산을 멈추지 않고 신호 후보에서만 자동 격리하며, 오프라인 수정주가 캐시 리플레이는 rawAdjustedConflated 경고와 함께 완주한다', () => {
  // 1) m8: 비보유·비매수 대상 유니버스 종목(010950 S-Oil)의 미등록 시세 급변 시 전체 원장 정지 없이 quarantinedUniverseSuspects로 격리 제외!
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d5 = allDatesYmd[evalStartIdx + 5]!; // stepIndex=5 리밸런싱 신호일

    const { symbols } = createStandard2026FixtureUniverse();
    // 비보유 후보 종목 010950 추가: d5에 미등록 -90% 급변 발생(유니버스에는 있으나 현재 미보유·당일 매수 대상 아님)
    const soilBars = buildSyntheticBars(allDatesYmd, (idx) => {
      const pre = makeBullTrendPrice(70_000, idx, 0.0045); // 높은 점수를 주어 격리되지 않으면 Top 4 후보에 침투하도록 설정
      const p = idx < evalStartIdx + 5 ? pre : 7_000;
      return { open: p, close: p, tradingValue: 300_000_000_000 };
    });
    symbols.set('010950', {
      code: '010950',
      name: 'S-Oil',
      instrumentKind: 'stock',
      rawBars: soilBars,
      adjustedBars: soilBars,
    });

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'r2-m8-nonheld-quarantine',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      // T_0에서는 010950 제외 후 d1..d5에서 유니버스 감시 동작 확인
      configInput: {
        stock2022Top40Codes: ['005930', '000660', '035420', '005380', '010950'],
      },
      initialSymbolsByCode: (() => {
        const m = sliceBundlesAtYmd(symbols, d0);
        m.delete('010950');
        return m;
      })(),
    });

    for (let idx = evalStartIdx + 1; idx <= evalStartIdx + 4; idx++) {
      const ymd = allDatesYmd[idx]!;
      const r = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      assert.equal(r.status, 'SETTLED_AND_SEALED');
    }

    // d5: 비보유 종목 010950에서 Open_raw -90% 미검증 급변 발생 -> CORP_ACTION_PENDING으로 멈추지 않고 격리 제외 후 정상 봉인!
    const r5 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d5),
      recordedAtIso: `${toIsoCalendarDate(d5)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d5),
    });
    assert.equal(r5.status, 'SETTLED_AND_SEALED');
    assert.ok(
      r5.settlementRecord!.payload.quarantinedUniverseSuspects.some(
        (s) => s.code === '010950' && s.trigger === 'OPEN_OUTSIDE_KRX_PRICE_LIMIT',
      ),
      '비보유 이상치 종목은 quarantinedUniverseSuspects에 기록되어야 합니다.',
    );
    assert.deepEqual(r5.intentRecord!.payload.quarantinedUniverseCodes, ['010950']);
    assert.equal(
      r5.intentRecord!.payload.targets.sleeveA?.['010950'],
      undefined,
      '격리된 비보유 이상치 종목은 익일 매수 목표(targets.sleeveA)에서 자동 제외되어야 합니다.',
    );
  });

  // 2) M-2: 수정주가 역산 정수 반올림(52418 -> 68144, 상한가 68140 대비 +4원) 호환 리플레이 + 로컬 동결 캐시 실제 리플레이 스모크
  withTempLedgerDir((workDir) => {
    const ledgerStrict = join(workDir, 'strict-ledger');
    const ledgerConflated = join(workDir, 'conflated-ledger');
    const fixturePath = join(workDir, 'conflated-rounding-fixture.json');

    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;

    // 보유 대상인 BM-1(069500)에 수정주가 역산 정수 반올림 시세(prevClose=52418 -> open=68144, ETF 상한가=68140 대비 +4원) 주입
    const kodex = symbols.get('069500')!;
    const roundedBars = kodex.rawBars.map((b) => {
      if (b.date === d1) {
        return { ...b, open: 52_418, high: 52_500, low: 52_000, close: 52_418 };
      }
      if (b.date === d2) {
        return { ...b, open: 68_144, high: 68_200, low: 67_500, close: 68_000 };
      }
      return b;
    });
    symbols.set('069500', {
      ...kodex,
      rawBars: roundedBars,
      adjustedBars: roundedBars,
    });

    const fixturePayload: ForwardOfflineFixturePayload = {
      runId: 'm2-rounding-test',
      startedDate: toIsoCalendarDate(d0),
      evalDates: [d0, d1, d2].map((d) => toIsoCalendarDate(d)),
      symbols: Array.from(symbols.values()),
    };
    writeFileSync(fixturePath, JSON.stringify(fixturePayload), 'utf8');

    // 실전 엄격 모드(기본값)에서는 069500(보유/벤치마크) +4원 상한가 초과도 즉시 CORP_ACTION_PENDING으로 차단!
    const strictLogs: string[] = [];
    const strictRes = runForwardPaperCli(
      ['replay', '--ledger-dir', ledgerStrict, '--fixture-file', fixturePath, '--json'],
      (l) => strictLogs.push(l),
    );
    assert.equal(strictRes.exitCode, 1);
    const strictJson = JSON.parse(strictLogs[0]!) as {
      ok: boolean;
      rawAdjustedConflated: boolean;
      lifecycleStatus: string;
    };
    assert.equal(strictJson.ok, false);
    assert.equal(strictJson.rawAdjustedConflated, false);
    assert.equal(strictJson.lifecycleStatus, 'corp_action_pending');

    // --allow-adjusted-conflated-replay 지정 시 1호가 반올림 오차를 허용하고 rawAdjustedConflated: true 경고와 함께 완주!
    const conflatedLogs: string[] = [];
    const conflatedRes = runForwardPaperCli(
      [
        'replay',
        '--ledger-dir',
        ledgerConflated,
        '--fixture-file',
        fixturePath,
        '--allow-adjusted-conflated-replay',
        '--json',
      ],
      (l) => conflatedLogs.push(l),
    );
    assert.equal(conflatedRes.exitCode, 0);
    const conflatedJson = JSON.parse(conflatedLogs[0]!) as {
      ok: boolean;
      rawAdjustedConflated: boolean;
      conflatedReplayWarning: string | null;
      settledTradingDays: number;
    };
    assert.equal(conflatedJson.ok, true);
    assert.equal(conflatedJson.rawAdjustedConflated, true);
    assert.ok((conflatedJson.conflatedReplayWarning ?? '').includes('M-2'));
    assert.equal(conflatedJson.settledTradingDays, 2);

    // 로컬 오프라인 캐시(/tmp/gon-stock03-alpha-2024-2026-cache)가 존재하면 2026-03-05(277630 이슈일) 포함 구간 실캐시 리플레이 스모크 수행!
    const localCacheDir = '/tmp/gon-stock03-alpha-2024-2026-cache';
    if (existsSync(join(localCacheDir, 'manifest.json'))) {
      const cacheLedger = join(workDir, 'real-cache-replay');
      // --strict-dual-series 지정 시 단일 수정주가 캐시를 명시적으로 거부하는지 검증
      assert.throws(() =>
        runForwardPaperCli([
          'replay',
          '--ledger-dir',
          join(workDir, 'strict-cache-reject'),
          '--cache-dir',
          localCacheDir,
          '--from',
          '2026-02-25',
          '--to',
          '2026-03-12',
          '--strict-dual-series',
          '--json',
        ]),
      );

      const cacheLogs: string[] = [];
      const cacheOut = runForwardPaperCli(
        [
          'replay',
          '--ledger-dir',
          cacheLedger,
          '--cache-dir',
          localCacheDir,
          '--from',
          '2026-02-25',
          '--to',
          '2026-03-12',
          '--json',
        ],
        (l) => cacheLogs.push(l),
      );
      assert.equal(cacheOut.exitCode, 0, '2026-03-05(277630 포함) 구간 실캐시 리플레이가 완주해야 합니다.');
      const cacheSummary = JSON.parse(cacheLogs[0]!) as {
        ok: boolean;
        rawAdjustedConflated: boolean;
        chainVerified: boolean;
        settledTradingDays: number;
      };
      assert.equal(cacheSummary.ok, true);
      assert.equal(cacheSummary.rawAdjustedConflated, true);
      assert.equal(cacheSummary.chainVerified, true);
      assert.ok(cacheSummary.settledTradingDays >= 8);
    }
  });
});

test('R2 감사 회귀 [m1·m2·m3·m7·m9]: 이월 매도 분할 스케일/리밸런싱 초기화, 미등록 상장일 Fail-Closed 잠금, 현금배당일 C1 ② 비면제, 단일 슬리피지 티어 실행 및 합병 비율/기준가 Fail-Closed를 검증한다', () => {
  // 1) m2 + m3: 무상증자 listingDate 미등록 시 센티넬('9999-12-31') Fail-Closed 잠금 & 현금배당일 미검증 무상증자 C1 ② 차단
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;
    const bonusIdx = evalStartIdx + 2;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          // d2에 10% 무상증자(10:11) -> 가격은 -9.1%(±30% 이내!)
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const pre = makeBullTrendPrice(110_000, idx, 0.0035);
            const p = idx < bonusIdx ? pre : Math.round((pre * 10) / 11 / 100) * 100;
            return { open: p, close: p, tradingValue: 500_000_000_000 };
          });
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars,
            adjustedBars: rawBars,
          };
        }
        return null;
      },
    });

    const getPit = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d2) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d2
              ? {
                  ...b,
                  open: (b.open * 10) / 11,
                  high: (b.high * 10) / 11,
                  low: (b.low * 10) / 11,
                  close: (b.close * 10) / 11,
                }
              : b,
          ),
        });
      }
      return base;
    };

    // m7: slippageTiersBps: [10] 단일 티어로 동결
    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'r2-m2-m3-m7',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configInput: { slippageTiersBps: [10] },
      initialSymbolsByCode: getPit(d0),
    });

    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPit(d1),
    });
    // m7 검증: 10bp만 실행되어 summaries5bp는 비어 있고 모든 체결은 slippageBps === 10
    assert.equal(r1.settlementRecord!.payload.summaries5bp.length, 0);
    assert.equal(r1.settlementRecord!.payload.summaries10bp.length, 10);
    assert.ok(r1.settlementRecord!.payload.trades.length > 0);
    assert.ok(r1.settlementRecord!.payload.trades.every((t) => t.slippageBps === 10));
    const oldQty =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!.qty;
    assert.ok(oldQty > 0);

    // m3 검증: d2에 verified cash_dividend만 등록되어 있고 10% 무상증자가 미등록이면 면제되지 않고 CORP_ACTION_PENDING으로 차단!
    const cashDivOnly: CorporateActionEventRecord = {
      eventId: 'ca-m3-cash-div',
      code: '005930',
      eventType: 'cash_dividend',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 1,
      cashAmount: 500,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const m3Blocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: getPit(d2),
      corporateActions: { verifiedEvents: [cashDivOnly] },
    });
    assert.equal(m3Blocked.status, 'CORP_ACTION_PENDING');
    assert.ok(
      m3Blocked.pendingCorporateActions.some(
        (s) =>
          s.code === '005930' &&
          s.trigger === 'RAW_ADJ_FACTOR_DRIFT_WITHOUT_VERIFIED_EVENT',
      ),
      '현금배당이 같은 날 있어도 가격 조정형 이벤트 없이 adj/raw가 변동하면 C1 ②가 반드시 차단해야 합니다.',
    );

    // m2 검증: listingDate 보조 일정 없이 bonus_issue만 큐레이션하면 신주가 Fail-Closed(9999-12-31)로 잠김!
    const bonusEvent: CorporateActionEventRecord = {
      eventId: 'ca-m2-bonus-no-schedule',
      code: '005930',
      eventType: 'bonus_issue',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 10,
      ratioDen: 11,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r2 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T19:30:00+09:00`,
      symbolsByCode: getPit(d2),
      corporateActions: { verifiedEvents: [cashDivOnly, bonusEvent] },
    });
    assert.equal(r2.status, 'SETTLED_AND_SEALED');
    const posD2 =
      r2.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    const expectedAdded = Math.floor((oldQty * 11) / 10) - oldQty;
    assert.ok(expectedAdded > 0);
    assert.equal(
      posD2.unlistedLockedQty,
      expectedAdded,
      'listingDate 보조 일정 미등록 시 무상증자 신주는 즉시 매도 가능(Fail-Open)이 아니라 unlistedLockedQty로 잠겨야 합니다.',
    );
    assert.equal(posD2.unlistedLockedLots[0]?.listingDate, UNCONFIRMED_SHARE_LISTING_SENTINEL_DATE);

    // d3에 listingDate=d3 보조 일정을 큐레이션하면 당일 자동 잠금 해제(unlistedLockedQty === 0) 확인!
    const listingScheduleAux: ForwardPaperAuxEvent = {
      eventId: 'aux-m2-schedule-d3',
      code: '005930',
      eventType: 'share_listing_or_pay_schedule',
      relatedEventId: 'ca-m2-bonus-no-schedule',
      announceDate: toIsoCalendarDate(d2),
      exDate: toIsoCalendarDate(d2),
      listingDate: toIsoCalendarDate(d3),
      verified: true,
      sourceKind: 'kind',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPit(d3),
      corporateActions: {
        verifiedEvents: [cashDivOnly, bonusEvent],
        auxEvents: [listingScheduleAux],
      },
    });
    assert.equal(r3.status, 'SETTLED_AND_SEALED');
    const posD3 =
      r3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.equal(posD3.unlistedLockedQty, 0);
  });

  // 2) m1 + m9: 하한가 부분 매도 이월(deferredSellQtyByCode)의 액면분할 비례 스케일링 & 합병 ratioNum/ratioDen 정방향 및 존속법인 기준가 누락 Fail-Closed 검증
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;
    const d4 = allDatesYmd[evalStartIdx + 4]!;
    const d5 = allDatesYmd[evalStartIdx + 5]!; // stepIndex=5 리밸런싱 신호
    const d6 = allDatesYmd[evalStartIdx + 6]!; // d6 시가 리밸런싱 부분 축소 매도 시 005930 하한가 잠금 유발!
    const d7 = allDatesYmd[evalStartIdx + 7]!; // d7에 005930 1:10 액면분할 + 하한가 지속 -> deferredSellQty가 ×10 스케일 확인!

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          const bars: ResearchDailyBar[] = [];
          for (let idx = 0; idx < dates.length; idx++) {
            const ymd = dates[idx]!;
            let openP: number;
            let closeP: number;
            if (idx < evalStartIdx + 2) {
              openP = makeBullTrendPrice(100_000, idx, 0.0035);
              closeP = openP;
            } else if (idx <= evalStartIdx + 5) {
              // d2..d5 급등(+20%/일)으로 비중이 25% -> 45%+로 커져 d5 리밸런싱에서 부분 비중 축소 매도(trimQty > 0) 발생 유도
              const prevC = bars[idx - 1]!.close;
              openP = Math.round((prevC * 1.18) / 100) * 100;
              closeP = openP;
            } else if (idx === evalStartIdx + 6) {
              // d6 시가 정확히 KRX 하한가 잠금! -> trimQty가 deferredSellQtyByCode에 등록됨
              const prevC = bars[idx - 1]!.close;
              const { lowerLimit } = computeKrxPriceLimits(prevC, false);
              openP = lowerLimit;
              closeP = lowerLimit;
            } else if (idx === evalStartIdx + 7) {
              // d7: 1:10 액면분할 + 당일도 분할 기준가의 하한가로 잠가서 체결 전 스케일된 deferredSellQtyByCode를 원장 스냅샷에서 직접 검증!
              const prevC = bars[idx - 1]!.close;
              const { effectiveBasePrice } = {
                effectiveBasePrice: Math.round(prevC / 10 / 50) * 50,
              };
              const { lowerLimit } = computeKrxPriceLimits(effectiveBasePrice, false);
              openP = lowerLimit;
              closeP = effectiveBasePrice;
            } else {
              // d8 이후: 하한가 지속(비리밸런싱 이월 체결 보류 유지) 후 d11(리밸런싱 체결일) 정상 거래로 구 이월량 정리 확인
              const prevC = bars[idx - 1]!.close;
              if (idx <= evalStartIdx + 10) {
                const { lowerLimit } = computeKrxPriceLimits(prevC, false);
                openP = lowerLimit;
                closeP = prevC;
              } else {
                openP = prevC;
                closeP = prevC;
              }
            }
            bars.push({
              date: ymd,
              open: openP,
              high: Math.max(openP, closeP),
              low: Math.min(openP, closeP),
              close: closeP,
              volume: 500_000,
              tradingValue: 500_000_000_000,
            });
          }
          return {
            code,
            name: '삼성전자',
            instrumentKind: 'stock',
            rawBars: bars,
            adjustedBars: bars,
          };
        }
        return null;
      },
    });

    const getPitM1 = (curYmd: string): Map<string, ForwardSymbolBarBundle> => {
      const base = sliceBundlesAtYmd(symbols, curYmd);
      if (curYmd >= d7) {
        const s = base.get('005930')!;
        base.set('005930', {
          ...s,
          adjustedBars: s.rawBars.map((b) =>
            b.date < d7
              ? { ...b, open: b.open / 10, high: b.high / 10, low: b.low / 10, close: b.close / 10 }
              : b,
          ),
        });
      }
      return base;
    };

    const splitD7: CorporateActionEventRecord = {
      eventId: 'ca-m1-split-1to10',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d7),
      ratioNum: 1,
      ratioDen: 10,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'r2-m1-m9-test',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configInput: { rebalanceBandAbs: 0.02 },
      initialSymbolsByCode: getPitM1(d0),
    });

    for (const ymd of [d1, d2, d3, d4, d5]) {
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: getPitM1(ymd),
      });
    }

    const r6 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d6),
      recordedAtIso: `${toIsoCalendarDate(d6)}T18:15:00+09:00`,
      symbolsByCode: getPitM1(d6),
    });
    const defBeforeSplit =
      r6.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.deferredSellQtyByCode['005930'] ?? 0;
    assert.ok(defBeforeSplit > 0, 'd6 하한가 잠금으로 부분 리밸런싱 매도 수량이 이월되어야 합니다.');

    // m9 검증 1: 존속법인(999999) 시세·기준가가 전혀 없는 흡수합병 이벤트 유입 시 1원 폴백 대신 CORP_ACTION_PENDING(EX_DATE_BASE_PRICE_UNRESOLVED) 보류!
    const missingBaseMerger: ForwardPaperAuxEvent = {
      eventId: 'aux-m9-missing-base-merger',
      code: '000660',
      eventType: 'merger_terms',
      announceDate: toIsoCalendarDate(d5),
      exDate: toIsoCalendarDate(d7),
      survivingCode: '999999', // 시세 번들에 없고 survivingBasePriceWon도 미지정!
      survivingSharesPerOldNum: 1,
      survivingSharesPerOldDen: 2,
      verified: true,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r7MissingBase = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d7),
      recordedAtIso: `${toIsoCalendarDate(d7)}T18:15:00+09:00`,
      symbolsByCode: getPitM1(d7),
      corporateActions: { verifiedEvents: [splitD7], auxEvents: [missingBaseMerger] },
    });
    assert.equal(r7MissingBase.status, 'CORP_ACTION_PENDING');
    assert.ok(
      r7MissingBase.pendingCorporateActions.some(
        (s) => s.code === '000660' && s.trigger === 'EX_DATE_BASE_PRICE_UNRESOLVED',
      ),
      '존속법인 기준가 누락 시 1원 폴백이 아니라 EX_DATE_BASE_PRICE_UNRESOLVED로 보류되어야 합니다.',
    );

    // m9 검증 2 + m1 검증: survivingBasePriceWon 명시 후 정산 시 합병 ratioNum=1/ratioDen=2 정방향 기록 및 005930 deferredSellQty ×10 스케일 확인!
    const validMerger: ForwardPaperAuxEvent = {
      ...missingBaseMerger,
      eventId: 'aux-m9-valid-merger-1to2',
      survivingCode: '035420',
      survivingBasePriceWon: 180_000,
    };
    const r7 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d7),
      recordedAtIso: `${toIsoCalendarDate(d7)}T19:30:00+09:00`,
      symbolsByCode: getPitM1(d7),
      corporateActions: { verifiedEvents: [splitD7], auxEvents: [validMerger] },
    });
    assert.equal(r7.status, 'SETTLED_AND_SEALED');
    const defAfterSplit =
      r7.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.deferredSellQtyByCode['005930'] ?? 0;
    assert.equal(
      defAfterSplit,
      defBeforeSplit * 10,
      '1:10 액면분할 시 하한가 이월 매도 수량(deferredSellQtyByCode)도 정확히 10배로 스케일되어야 합니다.',
    );

    const chainAfterR7 = verifyForwardPaperChain(ledgerDir);
    const mergerRec = chainAfterR7.records.find(
      (r): r is ForwardChainRecord<'CORP_ACTION_APPLIED'> =>
        r.recordType === 'CORP_ACTION_APPLIED' &&
        (r.payload as CorpActionAppliedPayload).eventId === 'aux-m9-valid-merger-1to2',
    );
    assert.ok(mergerRec);
    assert.equal(mergerRec!.payload.ratioNum, 1);
    assert.equal(mergerRec!.payload.ratioDen, 2);

    // m1 추가 검증: 다음 정기 리밸런싱 체결일(d11, stepIndex=10 신호분 집행)에 정상 시가 체결되면 구 deferredSellQtyByCode가 이중 매도 없이 0으로 정리됨!
    for (let idx = evalStartIdx + 8; idx <= evalStartIdx + 11; idx++) {
      const ymd = allDatesYmd[idx]!;
      stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: getPitM1(ymd),
        corporateActions: { verifiedEvents: [splitD7], auxEvents: [validMerger] },
      });
    }
    const afterRebalanceChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(
      afterRebalanceChain.state!.portfolios10bp.sleeve_a_b5a_top4_fixed2022.deferredSellQtyByCode['005930'],
      undefined,
      '정기 리밸런싱일(targetWeights !== null) 재산출 집행 후에는 낡은 deferredSellQtyByCode가 남아 이중 매도를 유발하면 안 됩니다.',
    );
  });
});

