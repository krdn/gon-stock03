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
  bootstrapForwardPaperRun,
  computeForwardKrxStepClock,
  computeKrxPriceLimits,
  recordForwardWitnessResult,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  FORWARD_CHAIN_FILENAME,
  rebuildForwardPaperSqliteView,
  resolveSafeForwardLedgerPaths,
  verifyForwardPaperChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FORWARD_PREDICTION_BAND_CAVEAT_NOTE,
  ForwardPaperError,
  freezeAlphaForwardPaperConfig,
  type AlphaForwardPaperConfigInput,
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

    // 공지 미등록 특수일(2027-11-18 수능 예정일)은 Fail-Closed 거부
    assert.throws(
      () =>
        computeForwardKrxStepClock({
          t0Date: '2027-11-15',
          signalDate: '2027-11-18',
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'UNCONFIRMED_KRX_SESSION_NOTICE',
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
// 픽스처 ② (B2 & m3): MISSED_SEAL_HOLD 무거래 복구 vs HASH_TAMPER_DETECTED 영구 중단 + 절단 꼬리 검역
// ============================================================================

test('픽스처 ② [B2·m3]: 배치 누락 마감 초과 시 MISSED_SEAL_HOLD로 무거래 이월(>5회 점검 전환)하고, 절단 꼬리는 검역 복구하되 완결 줄 1바이트 변조는 HASH_TAMPER_DETECTED로 영구 차단한다', () => {
  // 2-1) MISSED_SEAL_HOLD 무거래 보유 유지 및 >5회 누적 시 PAUSED_OPS_INSPECTION 전환 검증
  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture2-missed-seal',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configInput: {
        killSwitchThresholds: { maxMissedSealCount: 1 }, // > 1회(즉 2회째) 누락 시 운영 점검 전환 테스트
      },
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    // d1 정상 정산(초기 포지션 매수 체결) 및 d2 주문서 봉인
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.settlementMode, 'normal');
    const heldAfterD1 = r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions;
    assert.ok(Object.keys(heldAfterD1).length > 0, 'd1 시가에 슬리브 A 매수가 체결되어야 합니다.');

    // d2 장후 배치가 정전으로 미실행되어 d2 정산/d3 봉인을 건너뛰고 d3 장후에 도달한 상황 시뮬레이션!
    // (d2에 봉인된 targetExecDate===d3 주문서가 없으므로 d3는 MISSED_SEAL_HOLD로 복구되어야 함)
    const r3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
    });
    assert.equal(r3.status, 'SETTLED_AND_SEALED');
    assert.equal(r3.settlementMode, 'missed_seal_hold');
    assert.equal(r3.settlementRecord!.payload.missedSealCount, 1);
    assert.equal(
      r3.settlementRecord!.payload.trades.length,
      0,
      'MISSED_SEAL_HOLD 당일에는 자발적 매수·매도가 0건이어야 합니다.',
    );

    // 보유 좌수와 취득원가가 d1 상태 그대로 100% 보존되었는지 확인
    const heldAfterD3 = r3.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions;
    for (const [code, pos1] of Object.entries(heldAfterD1)) {
      assert.equal(heldAfterD3[code]?.qty, pos1.qty);
      assert.equal(heldAfterD3[code]?.totalCostBasisWon, pos1.totalCostBasisWon);
    }

    // 다시 d4를 건너뛰고 d5에 도달해 누적 missedSealCount === 2 (> maxMissedSealCount 1) 초과 유발 -> PAUSED_OPS_INSPECTION
    const d5 = allDatesYmd[evalStartIdx + 5]!;
    const r5 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d5),
      recordedAtIso: `${toIsoCalendarDate(d5)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d5),
    });
    assert.equal(r5.status, 'SETTLED_AND_PAUSED');
    const verifiedPaused = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedPaused.valid, true);
    assert.equal(verifiedPaused.state?.status, 'paused_ops_inspection');
  });

  // 2-2) m3 개행 전 절단 꼬리(.corrupt-tail) 자동 검역 복구 vs 완결 줄 1바이트 변조 시 HASH_TAMPER_DETECTED 영구 중단
  withTempLedgerDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createStandard2026FixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'fixture2-tamper-vs-tail',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    const chainPath = join(ledgerDir, FORWARD_CHAIN_FILENAME);

    // (a) 프로세스 강제 종료로 개행(\n) 없이 반쯤 쓰인 절단 꼬리 바이트 주입 -> 검역 파일 분리 후 정상 복구
    appendFileSync(chainPath, '{"seq":3,"runId":"fixture2-tamper-vs-tail","truncated":', 'utf8');
    const recoveredReport = verifyForwardPaperChain(ledgerDir, { quarantineTruncatedTail: true });
    assert.equal(recoveredReport.valid, true);
    assert.equal(recoveredReport.chainTailRecovery.recovered, true);
    assert.ok(recoveredReport.chainTailRecovery.quarantinedBytes > 10);
    assert.ok(
      recoveredReport.chainTailRecovery.quarantinePath &&
        existsSync(recoveredReport.chainTailRecovery.quarantinePath),
      '.corrupt-tail 검역 파일이 디스크에 보존되어야 합니다.',
    );

    // 복구 직후 d1 정상 정산·봉인이 문제없이 이어짐
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');

    // (b) 완결된 JSONL 레코드 1바이트 변조(runId 문자 1개 수정) -> HASH_TAMPER_DETECTED 영구 중단!
    const lines = readFileSync(chainPath, 'utf8').split('\n');
    const parsedLine2 = JSON.parse(lines[1]!) as Record<string, unknown>;
    parsedLine2.recordedAtIso = '2026-07-99T99:99:99+09:00'; // 단 1필드 사후 변조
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
// 픽스처 ⑥ (C1 필수!): 미등록 1:50 액면분할 발생 시 CORP_ACTION_PENDING 즉시 보류 및 MDD 킬스위치 오발동 0건 증명
// ============================================================================

test('픽스처 ⑥ [C1 필수]: 미등록 1:50 액면분할(Open_raw -98% 급변 및 adj/raw 계수 변동, verified 이벤트 부재) 시 CORP_ACTION_PENDING으로 정산·봉인을 즉시 보류하고 MDD 킬스위치가 절대 오발동하지 않는다', () => {
  withTempLedgerDir((ledgerDir) => {
    const allDatesYmd = krxTradingDates('2026-01-02', '2026-10-30');
    const evalStartIdx = 135;
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!; // 005930 1:50 액면분할일 (초기에는 verified 이벤트 미등록!)
    const d3 = allDatesYmd[evalStartIdx + 3]!; // 000660 10% 주식배당(-9.1%라 ±30% 이내지만 adj/raw 계수가 20/22 변동, 미등록!)
    const splitIdx = evalStartIdx + 2;
    const stockDivIdx = evalStartIdx + 3;

    const { symbols } = createStandard2026FixtureUniverse({
      overrideSymbol: (code, dates) => {
        if (code === '005930') {
          const rawBars = buildSyntheticBars(dates, (idx) => {
            const pre = 2_650_000;
            const p = idx < splitIdx ? pre + idx * 1_000 : 53_000; // 1:50 액면분할 (-98% 원주가 단가 변경)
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
            const base = makeBullTrendPrice(140_000, Math.min(idx, stockDivIdx - 1), 0.0029);
            const p = idx < stockDivIdx ? base : Math.round((base * 10) / 11 / 100) * 100; // -9.1% (가격제한폭 ±30% 내부!)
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
      runId: 'fixture6-c1-unverified-split-guard',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: getPointInTimeSymbols(d0),
    });

    // d1: 초기 매수 체결 (005930 보유 진입)
    stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d1),
    });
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
      '005930의 Open_raw -98% 이탈이 C1 조건 ①에 의해 정확히 탐지되어야 합니다.',
    );

    // 정본 체인에 단 1줄도 오염 기록되지 않았고, MDD 킬스위치 오발동이 0건임을 확인!
    const afterPendingChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(afterPendingChain.recordCount, seqBeforeD2);
    assert.equal(afterPendingChain.state?.status, 'active');
    assert.equal(afterPendingChain.state?.latestGateSummary?.killSwitchTriggered, false);

    // 2) 당일 19:30 KST 재시도 슬롯 전 운영자가 DART 공시 대조 후 verified 1:50 이벤트를 큐레이션하여 재실행 -> 정상 정산·봉인!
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
    assert.equal(resumedD2.gateSummary?.killSwitchTriggered, false);
    assert.ok(
      (resumedD2.gateSummary?.mdd10bpByPortfolioPct.sleeveA ?? 100) < 5.0,
      '1:50 분할 큐레이션 후 MDD는 정상(< 5%)이어야 하며 -98% 폭락이 절대 발생하면 안 됩니다.',
    );

    // 3) d3: ±30% 가격제한폭 이내(-9.1%)이지만 adjusted/raw 계수가 변동한 미등록 10% 주식배당 -> C1 조건 ②가 CORP_ACTION_PENDING으로 차단!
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
      '±30% 이내라도 adjusted/raw 계수 변동에 대응하는 verified 이벤트가 없으면 C1 조건 ②가 차단해야 합니다.',
    );

    // 4) 마감(targetExecDate 08:00 KST) 초과 시 MISSED_SEAL_HOLD 안전 전환에서도 의심 종목은 직전 종가로 동결되어 허위 MDD 폭락이 0건임을 증명
    const deadlineHoldD3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: getPointInTimeSymbols(d3),
      corporateActions: { verifiedEvents: [curatedSplitEvent] },
      forceMissedSealHoldOnPendingDeadlineExceeded: true,
    });
    assert.equal(deadlineHoldD3.status, 'SETTLED_AND_SEALED');
    assert.equal(deadlineHoldD3.settlementMode, 'missed_seal_hold');
    assert.equal(deadlineHoldD3.gateSummary?.killSwitchTriggered, false);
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

