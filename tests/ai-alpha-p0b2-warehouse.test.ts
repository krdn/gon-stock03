import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createSerialRatePacer,
  extractOpenDartAccountMetrics,
  parseCollectAlphaWarehouseCliArgs,
  parseOpenDartAmount,
  resolveLatestCompletedKrxTradingDate,
  runAlphaWarehouseCollection,
  selectLatestPeriodicFilings,
  shouldSkipStockShareQueriesOnResume,
  type WarehouseKisAdapter,
} from '../scripts/collect-alpha-warehouse.ts';
import {
  H0STCNT0_FIELD_COUNT,
  H0STCNT0_INDEX,
  MicrostructureAggregator,
  checkKrxRegularOrderbookSession,
  exportMicrostructureSpoolSnapshot,
  parseH0stcnt0MicrostructureTick,
  readMicrostructureSpoolSnapshot,
  resolveMicrostructureSpoolPath,
} from '../server/microstructure-aggregator.ts';
import {
  buildDualTrackUniversePlan,
  buildPitFundamentalRowFromOpenDart,
  convertKisFlowRowsToPit,
  derivePitQuarterlyUniverseRows,
  extractVerifiedEtfGraphRows,
  mergeDualDailyBars,
  parseFredCsvToPitMacroRows,
  parseNaverAdjustedChartJson,
  parseNaverTrendPageJson,
  parseNaverUnadjustedPricePageJson,
  type MasterInstrumentCandidateInput,
} from '../server/research/alpha-warehouse-adapters.ts';
import {
  ALPHA_WAREHOUSE_DB_ENV_KEY,
  AlphaWarehouseStore,
  normalizeMacroAvailableDate,
  resolveAlphaWarehouseDbPath,
} from '../server/research/alpha-warehouse-store.ts';

function makeTickRow(params: {
  code?: string;
  date?: string;
  hour?: string;
  price?: number;
  acmlVol?: number;
  cntgVol?: string;
  cttr?: string;
  ccldDvsn?: string;
}): string[] {
  const row = Array<string>(H0STCNT0_FIELD_COUNT).fill('0');
  row[H0STCNT0_INDEX.CODE] = params.code ?? '005930';
  row[H0STCNT0_INDEX.CNTG_HOUR] = params.hour ?? '091500';
  row[H0STCNT0_INDEX.PRICE] = String(params.price ?? 70000);
  row[H0STCNT0_INDEX.ACML_VOL] = String(params.acmlVol ?? 100);
  row[H0STCNT0_INDEX.CNTG_VOL] = params.cntgVol ?? '10';
  row[H0STCNT0_INDEX.CTTR] = params.cttr ?? '';
  row[H0STCNT0_INDEX.CCLD_DVSN] = params.ccldDvsn ?? '1';
  row[H0STCNT0_INDEX.BSOP_DATE] = params.date ?? '20261116';
  row[H0STCNT0_INDEX.TRHT_YN] = 'N';
  return row;
}

test('PR-0B2 [m1 & m2]: 실제 0 체결강도 행위 보존 · 15:30 KST 이후/주말/휴장일/수능일 세션 가드 · tickCount>0 필터 · 스풀 내구성/병합', () => {
  // 1) m1(Nit 1): 실제 '0' 체결강도(cntgVol='0', ccldDvsn='0' 동반 포함)는 왜곡 없이 0으로 파싱되고 빈 문자열만 null로 파싱됨
  const zeroTick = parseH0stcnt0MicrostructureTick(
    makeTickRow({ cntgVol: '0', cttr: '0', ccldDvsn: '0' }),
  );
  assert.equal(zeroTick?.cttr, 0);
  const emptyCttrTick = parseH0stcnt0MicrostructureTick(makeTickRow({ cttr: '' }));
  assert.equal(emptyCttrTick?.cttr, null);

  // 2) m2: KRX 정규장 세션 가드 단위 검증 (평일 09:00~15:30, 주말/휴장일 차단, 수능일 10:00~16:30 반영)
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-16T00:00:00.000Z' }).allowed, // 09:00:00 KST (월)
    true,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-16T06:30:00.000Z' }).allowed, // 15:30:00 KST (월)
    true,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-15T23:59:59.000Z' }).allowed, // 08:59:59 KST (장전)
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-16T06:31:00.000Z' }).allowed, // 15:31:00 KST (장후)
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({
      observedAt: '2026-11-16T06:29:50.000Z', // 15:29:50 KST
      asprTime: '153105', // 호가 시각이 15:31:05 -> Fail-Closed 차단
    }).allowed,
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-21T02:00:00.000Z' }).allowed, // 토요일 11:00 KST
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-12-25T02:00:00.000Z' }).allowed, // 성탄절 휴장일 11:00 KST
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-12-31T02:00:00.000Z' }).allowed, // KRX 연말휴장일 11:00 KST
    false,
  );
  // 2026-11-19 수능일(10:00~16:30 KST): 09:30 차단, 16:15 허용, 16:31 차단
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-19T00:30:00.000Z' }).allowed, // 09:30 KST
    false,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-19T07:15:00.000Z' }).allowed, // 16:15 KST
    true,
  );
  assert.equal(
    checkKrxRegularOrderbookSession({ observedAt: '2026-11-19T07:31:00.000Z' }).allowed, // 16:31 KST
    false,
  );

  // 3) m2: MicrostructureAggregator obiClose 덮어쓰기 차단 + tickCount > 0 필터 + 스풀 파일 수거 검증
  const agg = new MicrostructureAggregator();
  agg.recordRawH0stcnt0Row(
    makeTickRow({ code: '005930', date: '20261116', hour: '151000', price: 71000, cttr: '125' }),
  );
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 8000,
    totalAskQty: 2000,
    observedAt: '2026-11-16T06:28:00.000Z', // 15:28 KST -> obi = +0.6
  });
  // 15:31 KST·주말·휴장일 비영 호가 주입 시도 -> 모두 차단되어 +0.6 유지
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 500,
    totalAskQty: 9500,
    observedAt: '2026-11-16T06:31:00.000Z', // 15:31 KST
  });
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 500,
    totalAskQty: 9500,
    observedAt: '2026-11-21T03:00:00.000Z', // 토요일
  });
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 500,
    totalAskQty: 9500,
    observedAt: '2026-12-25T03:00:00.000Z', // 성탄절
  });
  // 체결 틱이 전혀 없는 종목(000660)에 장중 호가만 들어온 경우
  agg.recordOrderbook({
    code: '000660',
    totalBidQty: 6000,
    totalAskQty: 2000,
    observedAt: '2026-11-16T05:00:00.000Z', // 14:00 KST -> tickCount = 0
  });

  assert.deepEqual(agg.getTrackedDates(), ['2026-11-16']);
  const filteredRows = agg.getDailySummaries('2026-11-16');
  assert.equal(filteredRows.length, 1);
  assert.equal(filteredRows[0]?.code, '005930');
  assert.ok(filteredRows[0]?.obiClose !== null && Math.abs(filteredRows[0]!.obiClose! - 0.6) < 1e-12);
  assert.equal(filteredRows[0]?.orderbookSampleCount, 1);

  const rawWithZeroTick = agg.getDailySummaries('2026-11-16', { includeZeroTick: true });
  assert.equal(rawWithZeroTick.length, 2);

  // 스풀 내보내기/읽기 계약 및 내구성·단조 병합(Minor 1 & 2) 검증
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-spool-'));
  const roDir = path.join(tmpDir, 'readonly-dir');
  mkdirSync(roDir, { mode: 0o700 });
  chmodSync(roDir, 0o500);
  try {
    assert.throws(
      () => resolveMicrostructureSpoolPath({ spoolPath: path.join(tmpDir, 'workspace.sqlite') }),
      /SQLite DB 파일/,
    );

    // Minor 1(a): 디스크 쓰기 실패 시 drain: true여도 인메모리 요약이 절대 유실되지 않아야 함
    assert.throws(() =>
      exportMicrostructureSpoolSnapshot({
        aggregator: agg,
        spoolPath: path.join(roDir, 'spool.json'),
        drain: true,
      }),
    );
    assert.equal(
      agg.getDailySummaries('2026-11-16').length,
      1,
      '디스크 쓰기 실패 시 인메모리 미시구조 요약이 보존되어야 한다',
    );

    // Minor 1(b): 기존 스풀 JSON이 손상된 경우 .corrupt-* 로 격리하고 신규 집계를 정상 저장해야 함
    const spoolPath = path.join(tmpDir, 'microstructure-daily-spool.json');
    writeFileSync(spoolPath, '{ broken_json_payload!!!', 'utf8');

    // tickCount를 10건으로 늘린 종일 집계 생성
    for (let k = 0; k < 9; k += 1) {
      agg.recordRawH0stcnt0Row(
        makeTickRow({ code: '005930', date: '20261116', hour: '151500', price: 71100, cttr: '120' }),
      );
    }
    const exp = exportMicrostructureSpoolSnapshot({
      aggregator: agg,
      spoolPath,
      drain: true,
      nowIso: '2026-11-16T07:00:00.000Z',
    });
    assert.ok(exp.quarantinedCorruptPath !== null, '손상된 기존 스풀 파일 격리 경로가 반환되어야 한다');
    assert.equal(exp.exportedCount, 1);
    assert.equal(exp.totalSpooledCount, 1);
    assert.equal(agg.getDailySummaries('2026-11-16', { includeZeroTick: true }).length, 0);

    // Minor 2: 재기동 직후 부분 집계(tickCount=1)를 내보내도 기존 스풀의 종일 집계(tickCount=10)가 덮어써지지 않아야 함
    const partialAgg = new MicrostructureAggregator();
    partialAgg.recordRawH0stcnt0Row(
      makeTickRow({ code: '005930', date: '20261116', hour: '152900', price: 99999, cttr: '50' }),
    );
    exportMicrostructureSpoolSnapshot({
      aggregator: partialAgg,
      spoolPath,
      drain: true,
    });

    const loaded = readMicrostructureSpoolSnapshot({ spoolPath });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.code, '005930');
    assert.equal(loaded[0]?.tickCount, 10, '부분 집계(1틱)가 종일 집계(10틱)를 덮어쓰지 못해야 한다');
  } finally {
    chmodSync(roDir, 0o700);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-0B2 [Store DDL & Isolation]: 운영 SQLite 오픈 차단 · 7테이블 멱등 DDL · 적재 순서 무관 결정론 datasetDigest', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-store-'));
  try {
    // 1) 운영·연구·임대 DB 파일명 지정 시 즉시 거부
    for (const forbidden of [
      'workspace.sqlite',
      'research.sqlite',
      'account-leases.sqlite',
      'kis-ipc.sqlite',
    ]) {
      assert.throws(
        () => resolveAlphaWarehouseDbPath(path.join(tmpDir, forbidden)),
        /FORBIDDEN_LIVE_DB_TARGET/,
      );
    }

    // 심볼릭 링크 DB 경로 거부
    const realFile = path.join(tmpDir, 'real.sqlite');
    writeFileSync(realFile, '');
    const symFile = path.join(tmpDir, 'symlink-warehouse.sqlite');
    symlinkSync(realFile, symFile);
    assert.throws(() => resolveAlphaWarehouseDbPath(symFile), /심볼릭 링크/);

    // 환경변수 오버라이드 우선순위 검증
    const envPath = path.join(tmpDir, 'from-env.sqlite');
    assert.equal(
      resolveAlphaWarehouseDbPath({
        env: { [ALPHA_WAREHOUSE_DB_ENV_KEY]: envPath },
      }),
      envPath,
    );

    // 2) 두 개의 독립 DB에 역순으로 동일 데이터 적재 시 datasetDigest 100% 일치 검증
    const dbFileA = path.join(tmpDir, 'alpha-a.sqlite');
    const storeA = new AlphaWarehouseStore(dbFileA);
    const storeB = new AlphaWarehouseStore(':memory:');
    try {
      // DDL 재호출 멱등성
      storeA.ensureSchema();
      storeA.ensureSchema();

      const uniRows = [
        {
          asOfQuarter: '2024Q1',
          code: '005930',
          track: 'krx_stock_s' as const,
          adv20Krw: 500_000_000_000,
          marketCap: 400_000_000_000_000,
          isDelisted: false,
        },
        {
          asOfQuarter: '2024Q1',
          code: '091990',
          track: 'krx_stock_s' as const,
          adv20Krw: 80_000_000_000,
          marketCap: 15_000_000_000_000,
          isDelisted: true,
        },
        {
          asOfQuarter: '2024Q1',
          code: '069500',
          track: 'krx_etf_e' as const,
          adv20Krw: 250_000_000_000,
          marketCap: 7_000_000_000_000,
          isDelisted: false,
        },
      ];

      const barRows = [
        {
          code: '005930',
          date: '2024-01-02',
          rawO: 78000,
          rawH: 79800,
          rawL: 77800,
          rawC: 79600,
          rawV: 17000000,
          adjO: 78000,
          adjH: 79800,
          adjL: 77800,
          adjC: 79600,
          adjV: 17000000,
          adjFactor: 1,
          halted: false,
          source: 'naver_dual_raw_adj',
        },
        {
          code: '091990',
          date: '2024-01-05',
          rawO: null,
          rawH: null,
          rawL: null,
          rawC: null,
          rawV: null,
          adjO: 0,
          adjH: 0,
          adjL: 0,
          adjC: 75900,
          adjV: 0,
          adjFactor: null,
          halted: true,
          source: 'naver_adj_only',
        },
      ];

      const flowRows = [
        {
          code: '005930',
          date: '2024-01-02',
          foreignNetKrw: 120_000_000_000,
          instNetKrw: 45_000_000_000,
          pensionNetKrw: null,
          retailNetKrw: -165_000_000_000,
          programNetKrw: null,
          foreignExhaustPct: 54.12,
          source: 'naver_trend_krw',
        },
      ];

      const fundRows = [
        {
          code: '005930',
          filingDate: '2024-03-19',
          fiscalPeriod: '2023FY',
          per: 25.1,
          pbr: 1.42,
          roe: 0.056,
          epsGrowth: -0.35,
          revenueGrowth: -0.14,
          source: 'opendart_pit_rcept_dt',
        },
      ];

      const macroRows = [
        { date: '2024-01-02', seriesId: 'SP500', value: 4742.83, source: 'fred_csv' },
        { date: '2024-01-02', seriesId: 'DGS10', value: 3.95, source: 'fred_csv' },
      ];

      const etfRows = [
        {
          asOfDate: '2024-01-02',
          etfCode: '069500',
          constituentCode: '005930',
          weight: 0.3125,
          source: 'etf_pdf_kodex_api',
        },
      ];

      const microRows = [
        {
          code: '005930',
          date: '2024-01-02',
          open30Ret: 0.012,
          vwapDev: 0.003,
          cttrMean: 118.5,
          obiClose: 0.22,
          buyVolumeRatio: 0.58,
          tickCount: 42,
          orderbookSampleCount: 5,
        },
      ];

      // storeA: 정방향 적재 + 메타 로그 1건
      storeA.upsertUniverseMembership(uniRows);
      storeA.upsertDailyBarsDual(barRows);
      storeA.upsertInvestorFlows(flowRows);
      storeA.upsertFundamentals(fundRows);
      storeA.upsertMacroDaily(macroRows);
      storeA.upsertEtfGraph(etfRows);
      storeA.upsertMicrostructureDaily(microRows);
      storeA.recordCollectionRun({
        runId: 'run-a',
        sourceName: 'bars',
        status: 'ok',
        rowsWritten: 2,
        startedAt: '2026-12-18T00:00:00.000Z',
        finishedAt: '2026-12-18T00:00:01.000Z',
      });

      // storeB: 테이블 역순 + 배열 역순 + 중복 업서트 + 상이한 메타 로그
      storeB.upsertMicrostructureDaily([...microRows].reverse());
      storeB.upsertEtfGraph([...etfRows].reverse());
      storeB.upsertMacroDaily([...macroRows].reverse());
      storeB.upsertFundamentals([...fundRows].reverse());
      storeB.upsertInvestorFlows([...flowRows].reverse());
      storeB.upsertDailyBarsDual([...barRows].reverse());
      storeB.upsertUniverseMembership([...uniRows].reverse());
      storeB.upsertUniverseMembership(uniRows); // 멱등 중복 업서트
      storeB.recordCollectionRun({
        runId: 'run-b-different-timestamp',
        sourceName: 'macro',
        status: 'ok',
        rowsWritten: 99,
        startedAt: '2026-12-19T12:34:56.000Z',
        finishedAt: '2026-12-19T12:35:00.000Z',
      });

      const statsA = storeA.getWarehouseStats();
      const statsB = storeB.getWarehouseStats();
      assert.equal(statsA.datasetDigest.length, 64);
      assert.equal(statsA.datasetDigest, statsB.datasetDigest);
      assert.ok(statsA.fileSizeBytes !== null && statsA.fileSizeBytes > 0);
      assert.equal(statsA.universe.totalDistinctCodes, 3);
      assert.equal(statsA.universe.trackSDistinctCodes, 2);
      assert.equal(statsA.universe.trackEDistinctCodes, 1);
      assert.equal(statsA.universe.delistedDistinctCodes, 1);

      // 단일 값 변경 시 datasetDigest 즉시 변경 확인
      storeB.upsertMacroDaily([
        { date: '2024-01-02', seriesId: 'SP500', value: 4742.84, source: 'fred_csv' },
      ]);
      assert.notEqual(storeA.computeDatasetDigest(), storeB.computeDatasetDigest());
    } finally {
      storeA.close();
      storeB.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-0B2 [Look-Ahead Hard Gates]: pit_fundamentals(<T) · DGS10(<=T-2) · SP500(<T) · pit_etf_graph(미래 소급 차단) · microstructure(tickCount>0)', () => {
  const store = new AlphaWarehouseStore(':memory:');
  try {
    // 1) pit_fundamentals: 기준일 T = 2026-05-15에 대해 T-1만 허용되고 T 및 T+1은 절대 배제되어야 함
    store.upsertFundamentals([
      {
        code: '005930',
        filingDate: '2026-05-14', // T - 1 -> 허용
        fiscalPeriod: '2026Q1',
        per: 12.5,
        pbr: 1.2,
        roe: 0.1,
        epsGrowth: 0.2,
        revenueGrowth: 0.15,
        source: 'opendart_pit_rcept_dt',
      },
      {
        code: '005930',
        filingDate: '2026-05-15', // T 당일 장중/장후 공시 가능성 -> 배제!
        fiscalPeriod: '2026Q1_RESTATED',
        per: 99.9,
        pbr: 9.9,
        roe: 0.9,
        epsGrowth: 0.9,
        revenueGrowth: 0.9,
        source: 'opendart_pit_rcept_dt',
      },
      {
        code: '005930',
        filingDate: '2026-08-14', // T + 미래 -> 배제!
        fiscalPeriod: '2026Q2',
        per: 10.0,
        pbr: 1.1,
        roe: 0.12,
        epsGrowth: 0.25,
        revenueGrowth: 0.18,
        source: 'opendart_pit_rcept_dt',
      },
    ]);

    const fundAtMay14 = store.queryFundamentalsAsOf('005930', '2026-05-14');
    assert.equal(fundAtMay14.length, 0, '공시 당일(filing_date === T) 조회는 원천 차단되어야 한다');

    const fundAtMay15 = store.queryFundamentalsAsOf('005930', '2026-05-15');
    assert.equal(fundAtMay15.length, 1);
    assert.equal(fundAtMay15[0]?.filingDate, '2026-05-14');
    assert.equal(fundAtMay15[0]?.fiscalPeriod, '2026Q1');

    // 2) pit_macro_daily: DGS10(H.15 일간+미국공휴일) · SP500(T+1) · DEXKOUS(H.10 주간 공표+미국 월요일 공휴일 완충) 검증(M1 & Minor 4)
    // 2026-11-13(금), 2026-11-16(월, T-2), 2026-11-17(화, T-1), 2026-11-18(수, T)
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-13'), '2026-11-17'); // 금 + 1미영업일(월 16:15 ET) -> 화 KST
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-16'), '2026-11-18'); // 월 -> 수 KST
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17'), '2026-11-19'); // 화 -> 목 KST
    // 2026-11-11(수, 미국 Veterans Day 연방공휴일): 화요일(11-10) DGS10은 목요일(11-12 16:15 ET) 공표 -> 금요일(11-13 KST)부터 가능
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-10'), '2026-11-13');
    // 명시적으로 너무 이른 availableDate('2026-11-17')를 주입해도 최소 T+2('2026-11-19')로 강제 승격, 더 보수적인 날짜는 보존
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17', '2026-11-17'), '2026-11-19');
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17', '2026-11-23'), '2026-11-23');

    // M1: DEXKOUS 주간 H.10 공표 주기 검증
    // 화요일(2026-11-17) 관측치 -> 다음 주 월요일(2026-11-23 16:15 ET) 공표 -> 화요일(2026-11-24 KST)부터 조회 가능
    assert.equal(normalizeMacroAvailableDate('DEXKOUS', '2026-11-17'), '2026-11-24');
    // 미국 노동절(2026-09-07 월요일) 직전 주 화요일(2026-09-01) 관측치 -> 화요일(09-08 16:15 ET) 공표 -> 수요일(2026-09-09 KST)부터 가능
    assert.equal(normalizeMacroAvailableDate('DEXKOUS', '2026-09-01'), '2026-09-09');

    store.upsertMacroDaily([
      { date: '2026-11-13', seriesId: 'DGS10', value: 4.1, source: 'fred_csv' },
      { date: '2026-11-16', seriesId: 'DGS10', value: 4.2, source: 'fred_csv' },
      {
        date: '2026-11-17',
        availableDate: '2026-11-17', // 고의 조기 날짜 주입 시도 -> 자동 교정되어야 함
        seriesId: 'DGS10',
        value: 4.3,
        source: 'fred_csv',
      },
      { date: '2026-11-18', seriesId: 'DGS10', value: 4.4, source: 'fred_csv' },
      { date: '2026-11-17', seriesId: 'SP500', value: 5900, source: 'fred_csv' },
      { date: '2026-11-18', seriesId: 'SP500', value: 5950, source: 'fred_csv' },
      { date: '2026-11-17', seriesId: 'DEXKOUS', value: 1390.5, source: 'fred_csv' },
      { date: '2026-11-18', seriesId: 'DEXKOUS', value: 1395.0, source: 'fred_csv' },
      { date: '2026-09-01', seriesId: 'DEXKOUS', value: 1340.0, source: 'fred_csv' },
    ]);

    // 월요일(2026-11-16) 아침 조회 시 금요일(2026-11-13) DGS10은 아직 미공표(화요일 이용 가능) -> 빈 배열
    assert.deepEqual(store.queryMacroAsOf('DGS10', '2026-11-16'), []);

    // 수요일(T = 2026-11-18) 조회 시 DGS10은 T-2(2026-11-16)까지만 반환되고 T-1(2026-11-17)·T(2026-11-18)는 제외됨
    const dgsAtWed = store.queryMacroAsOf('DGS10', '2026-11-18');
    assert.deepEqual(
      dgsAtWed.map((r) => r.date),
      ['2026-11-13', '2026-11-16'],
    );

    // 수요일(T = 2026-11-18) 조회 시 SP500은 T-1(2026-11-17)까지만 반환되고 당일 T(2026-11-18)는 제외됨
    const spxAtWed = store.queryMacroAsOf('SP500', '2026-11-18');
    assert.deepEqual(
      spxAtWed.map((r) => r.date),
      ['2026-11-17'],
    );

    // M1 핵심 검증: 화요일(2026-11-17) DEXKOUS 관측치는 당주 수요일(11-18)·금요일(11-20)·다음 주 월요일(11-23 KST 아침)에는
    // 절대 조회되지 않으며, 다음 주 화요일(2026-11-24 KST)부터만 조회되어야 한다.
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-11-18', { fromDate: '2026-11-01' }),
      [],
    );
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-11-20', { fromDate: '2026-11-01' }),
      [],
    );
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-11-23', { fromDate: '2026-11-01' }),
      [],
    );
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-11-24', { fromDate: '2026-11-01' }).map((r) => r.date),
      ['2026-11-17', '2026-11-18'],
    );

    // 미국 노동절(2026-09-07 월) 주간 공표 지연: 화요일(2026-09-08 KST)에는 미공표, 수요일(2026-09-09 KST)에 공표 확인
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-09-08', { fromDate: '2026-09-01' }),
      [],
    );
    assert.deepEqual(
      store.queryMacroAsOf('DEXKOUS', '2026-09-09', { fromDate: '2026-09-01' }).map((r) => r.date),
      ['2026-09-01'],
    );

    // 3) pit_etf_graph: 미래 스냅샷 소급 절대 차단 및 as_of_date <= T 최신 스냅샷만 반환
    store.upsertEtfGraph([
      {
        asOfDate: '2026-12-10',
        etfCode: '069500',
        constituentCode: '005930',
        weight: 0.3,
        source: 'etf_pdf_kodex_api',
      },
      {
        asOfDate: '2026-12-17',
        etfCode: '069500',
        constituentCode: '005930',
        weight: 0.32,
        source: 'etf_pdf_kodex_api',
      },
      {
        asOfDate: '2026-12-17',
        etfCode: '069500',
        constituentCode: '000660',
        weight: 0.18,
        source: 'etf_pdf_kodex_api',
      },
    ]);

    assert.deepEqual(
      store.queryEtfGraphAsOf('069500', '2026-12-09'),
      [],
      '최초 수집일 이전(2026-12-09)에 미래 ETF PDF 스냅샷을 소급 반환해서는 안 된다',
    );
    const etfMid = store.queryEtfGraphAsOf('069500', '2026-12-15');
    assert.equal(etfMid.length, 1);
    assert.equal(etfMid[0]?.asOfDate, '2026-12-10');
    assert.equal(etfMid[0]?.weight, 0.3);

    const etfLatest = store.queryEtfGraphAsOf('069500', '2026-12-18');
    assert.equal(etfLatest.length, 2);
    assert.equal(etfLatest[0]?.asOfDate, '2026-12-17');
    assert.equal(etfLatest[0]?.weight, 0.32);

    // 4) pit_microstructure_daily: tickCount <= 0 레코드 업서트 자동 제외 및 구간 조회 검증
    const microWritten = store.upsertMicrostructureDaily([
      {
        code: '005930',
        date: '2026-12-15',
        open30Ret: null,
        vwapDev: null,
        cttrMean: null,
        obiClose: 0.5,
        buyVolumeRatio: null,
        tickCount: 0, // 제외 대상
        orderbookSampleCount: 2,
      },
      {
        code: '005930',
        date: '2026-12-16',
        open30Ret: 0.01,
        vwapDev: 0.002,
        cttrMean: 112,
        obiClose: 0.3,
        buyVolumeRatio: 0.6,
        tickCount: 15,
        orderbookSampleCount: 3,
      },
    ]);
    assert.equal(microWritten, 1);
    const microRows = store.queryMicrostructureAsOf('005930', '2026-12-01', '2026-12-18');
    assert.equal(microRows.length, 1);
    assert.equal(microRows[0]?.date, '2026-12-16');
  } finally {
    store.close();
  }
});

test('PR-0B2 [Adapters]: 300+종 유니버스 · 가짜 raw 미생성 · KIS 수급 단위(백만 원) · verified ETF PDF · OpenDART rcept_dt 파싱', () => {
  // 1) 300+종 듀얼 트랙 유니버스(S=230 보통주+상폐복원, E=98 연금적격 1x ETF = 328종) 구성 검증
  const syntheticMaster: MasterInstrumentCandidateInput[] = [];
  for (let i = 1; i <= 260; i += 1) {
    const code = String(100000 + i).slice(0, 6);
    syntheticMaster.push({
      code,
      name: `테스트보통주${i}`,
      group: 'ST',
      kind: 'stock',
      exchange: 'KOSPI',
      isKospi200: i <= 150,
      approxMarketCapKrw: (300 - i) * 10_000_000_000,
    });
  }
  // 우선주 및 스팩은 자동 배제되어야 함
  syntheticMaster.push({ code: '900010', name: '테스트스팩1호', group: 'ST', kind: 'stock' });
  syntheticMaster.push({ code: '900020', name: '테스트홀딩스우B', group: 'ST', kind: 'stock' });

  const plan = buildDualTrackUniversePlan({
    masterInstruments: syntheticMaster,
    targetTrackSCount: 230,
  });
  const trackS = plan.filter((p) => p.track === 'krx_stock_s');
  const trackE = plan.filter((p) => p.track === 'krx_etf_e');
  assert.equal(trackS.length, 230);
  assert.equal(trackE.length, 98);
  assert.equal(plan.length, 328);
  assert.equal(plan.some((p) => p.code === '900010' || p.code === '900020'), false);
  for (const delistedCode of ['091990', '000060', '008560']) {
    const found = trackS.find((p) => p.code === delistedCode);
    assert.ok(found, `상폐 복원 종목 ${delistedCode} 포함 필수`);
    assert.equal(found.isDelisted, true);
  }

  // 2) 이중 시세 병합: raw가 없는 날짜에 절대 adj를 복사해 가짜 raw를 만들지 않음
  const adjBars = parseNaverAdjustedChartJson([
    {
      localDate: '20210409',
      openPrice: 111197,
      highPrice: 112602,
      lowPrice: 110594,
      closePrice: 112000,
      accumulatedTradingVolume: 788839,
      foreignRetentionRate: 34.18,
    },
    {
      localDate: '20210415',
      openPrice: 120500,
      highPrice: 132500,
      lowPrice: 118000,
      closePrice: 120500,
      accumulatedTradingVolume: 17115015,
      foreignRetentionRate: 33.89,
    },
  ]);
  const rawBars = parseNaverUnadjustedPricePageJson([
    {
      localTradedAt: '2021-04-09',
      openPrice: '556,000',
      highPrice: '563,000',
      lowPrice: '553,000',
      closePrice: '560,000',
      accumulatedTradingVolume: 788839,
    },
  ]);
  const dual = mergeDualDailyBars({
    code: '035720',
    adjustedBars: adjBars,
    rawBars,
    fromDate: '2021-04-01',
    toDate: '2021-04-30',
  });
  assert.equal(dual.length, 2);
  assert.equal(dual[0]?.rawC, 560000);
  assert.equal(dual[0]?.adjC, 112000);
  assert.ok(dual[0]?.adjFactor !== null && Math.abs(dual[0]!.adjFactor! - 0.2) < 1e-12);
  assert.equal(dual[0]?.source, 'naver_dual_raw_adj');
  // 두 번째 날은 raw가 없으므로 null + naver_adj_only
  assert.equal(dual[1]?.rawC, null);
  assert.equal(dual[1]?.adjFactor, null);
  assert.equal(dual[1]?.source, 'naver_adj_only');

  // 3) 분기별 ADV20: 분기 시작일 이전(< qStart) 봉만 사용하고 분기 이후 봉은 절대 참조하지 않음
  const qRows = derivePitQuarterlyUniverseRows({
    symbols: [
      {
        code: '035720',
        name: '카카오',
        track: 'krx_stock_s',
        isDelisted: false,
        approxMarketCapKrw: null,
      },
    ],
    barsByCode: new Map([['035720', dual]]),
    fromDate: '2021-04-01',
    toDate: '2021-09-30',
  });
  const q2 = qRows.find((r) => r.asOfQuarter === '2021Q2');
  const q3 = qRows.find((r) => r.asOfQuarter === '2021Q3');
  assert.equal(q2?.adv20Krw, null, '2021-04-01 이전 일봉이 없으므로 2021Q2 ADV20은 미래 봉을 참조하지 않고 null이어야 한다');
  assert.ok(q3?.adv20Krw !== null && q3!.adv20Krw! > 0, '2021Q3는 2021-07-01 이전 봉으로 ADV20을 산출한다');

  // 4) KIS FHKST01010900 백만 원 단위 변환 및 Naver 수급 파싱·ETF verified 필터·OpenDART rcept_dt 파싱
  const kisPitFlows = convertKisFlowRowsToPit([
    {
      code: '005930',
      date: '2026-12-17',
      close: 180800,
      foreignNetBuyQty: -2197073,
      instNetBuyQty: 1899607,
      retailNetBuyQty: 338497,
      foreignNetBuyAmount: -390287,
      instNetBuyAmount: 337332,
      retailNetBuyAmount: 60203,
      programNetBuyQty: null,
      programNetBuyAmount: null,
      pensionNetBuyQty: null,
      pensionNetBuyAmount: null,
    },
  ]);
  assert.equal(kisPitFlows[0]?.foreignNetKrw, -390_287_000_000);
  assert.equal(kisPitFlows[0]?.instNetKrw, 337_332_000_000);

  const naverFlows = parseNaverTrendPageJson('005930', [
    {
      bizdate: '20261217',
      foreignerPureBuyQuant: '-1,000',
      organPureBuyQuant: '+600',
      individualPureBuyQuant: '+400',
      foreignerHoldRatio: '45.61%',
      closePrice: '180,000',
    },
  ]);
  assert.equal(naverFlows[0]?.foreignNetKrw, -180_000_000);
  assert.equal(naverFlows[0]?.foreignExhaustPct, 45.61);

  const fredMacro = parseFredCsvToPitMacroRows({
    seriesId: 'DGS10',
    csvText: 'observation_date,DGS10\n2026-12-10,4.15\n2026-12-11,.\n2026-12-14,4.22\n',
  });
  assert.equal(fredMacro.length, 2);

  const etfGraph = extractVerifiedEtfGraphRows({
    snapshots: [
      {
        etfCode: '069500',
        latestVerified: { etfCode: '069500', asOfDate: '20261217', status: 'verified', sourceKind: 'kodex_api' },
        constituents: [{ code: '005930', weight: 0.31 }],
      },
      {
        etfCode: '0000D0',
        latestVerified: null,
        latestRejected: { etfCode: '0000D0', asOfDate: '20261217', status: 'rejected' },
        constituents: [{ code: '005930', weight: 0.99 }],
      },
    ],
  });
  assert.equal(etfGraph.length, 1);
  assert.equal(etfGraph[0]?.etfCode, '069500');
  assert.equal(etfGraph[0]?.asOfDate, '2026-12-17');

  const dartRow = buildPitFundamentalRowFromOpenDart({
    code: '005930',
    rceptDt: '20250318',
    bsnsYear: '2024',
    reprtCode: '11011',
    revenueCurrent: 300_000_000_000_000,
    revenuePrior: 250_000_000_000_000,
    netIncomeCurrent: 30_000_000_000_000,
    netIncomePrior: 15_000_000_000_000,
    totalEquity: 300_000_000_000_000,
  });
  assert.equal(dartRow.filingDate, '2025-03-18');
  assert.equal(dartRow.fiscalPeriod, '2024FY');
  assert.ok(dartRow.roe !== null && Math.abs(dartRow.roe - 0.1) < 1e-12);
  assert.ok(dartRow.epsGrowth !== null && Math.abs(dartRow.epsGrowth - 1.0) < 1e-12);
});

test('PR-0B2 [Collector Pipeline]: 오프라인 모킹 수집 · FHKST01010900 폴백 · OPENDART 스킵/활성 · 부분 실패 격리 · 시크릿 마스킹 · --resume', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-collector-'));
  const dbPath = path.join(tmpDir, 'test-alpha-warehouse.sqlite');
  const secretToken = 'SUPER_SECRET_TOKEN_XYZ987654';

  try {
    // 05:15 KST 장전 시각에는 직전 완료 거래일(2026-12-17 목요일)을 최신 기준일로 판정
    assert.equal(
      resolveLatestCompletedKrxTradingDate('2026-12-18', '2026-12-18T05:15:00+09:00'),
      '2026-12-17',
    );

    const httpHits = new Map<string, number>();
    const bumpHit = (key: string) => httpHits.set(key, (httpHits.get(key) ?? 0) + 1);

    const mockTransport: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(urlStr);
      bumpHit(`${u.origin}${u.pathname}`);

      // 로컬 4304 마스터 모킹 (정상 005930, 고의 장애 유도 000660, ETF 069500)
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [
            { code: '005930', name: '삼성전자', group: 'ST', kind: 'stock', exchange: 'KOSPI' },
            { code: '000660', name: 'SK하이닉스', group: 'ST', kind: 'stock', exchange: 'KOSPI' },
            { code: '069500', name: 'KODEX 200', group: 'EF', kind: 'etf', exchange: 'KOSPI' },
          ],
          removed: [],
        });
      }
      if (u.hostname === 'new.real.download.dws.co.kr') {
        return new Response('offline-dws-skip', { status: 503 });
      }
      if (u.pathname === '/api/data/etf-pdf') {
        const includeConst = u.searchParams.get('includeConstituents') === '1';
        return Response.json({
          ok: true,
          snapshots: [
            {
              etfCode: '069500',
              latestVerified: {
                id: 1,
                etfCode: '069500',
                asOfDate: '20261217',
                sourceKind: 'kodex_api',
                status: 'verified',
              },
              ...(includeConst
                ? { constituents: [{ code: '005930', weight: 0.305 }] }
                : {}),
            },
          ],
        });
      }
      if (u.hostname === 'fred.stlouisfed.org') {
        return new Response('DATE,VALUE\n2026-12-15,4.20\n2026-12-16,4.25\n2026-12-17,4.30\n', {
          status: 200,
        });
      }

      // 고의 부분 실패 + 시크릿 노출 에러 메시지 유도 (000060 상폐 종목)
      if (u.pathname.includes('/000060')) {
        throw new Error(`upstream_boom_key=${secretToken}`);
      }

      // 네이버 수정주가 차트
      if (u.hostname === 'api.stock.naver.com') {
        const code = u.pathname.split('/')[4] ?? '';
        const lastDate = code === '091990' ? '20240111' : '20261217';
        return Response.json([
          {
            localDate: '20210104',
            openPrice: 50000,
            highPrice: 51000,
            lowPrice: 49500,
            closePrice: 50500,
            accumulatedTradingVolume: 100000,
            foreignRetentionRate: 30.5,
          },
          {
            localDate: lastDate,
            openPrice: 70000,
            highPrice: 71000,
            lowPrice: 69500,
            closePrice: 70500,
            accumulatedTradingVolume: 200000,
            foreignRetentionRate: 31.2,
          },
        ]);
      }

      // 네이버 원주가(/price) 및 수급(/trend)
      if (u.hostname === 'm.stock.naver.com') {
        const parts = u.pathname.split('/');
        const code = parts[3] ?? '';
        const endpoint = parts[4] ?? '';
        if (endpoint === 'price') {
          if (code === '091990' || code === '008560') {
            return Response.json([]); // 상폐주는 공개 /price 비어 있음 -> KIS raw 보강 경로 검증
          }
          return Response.json([
            {
              localTradedAt: '2026-12-17',
              openPrice: '70,000',
              highPrice: '71,000',
              lowPrice: '69,500',
              closePrice: '70,500',
              accumulatedTradingVolume: 200000,
            },
            {
              localTradedAt: '2021-01-04',
              openPrice: '50,000',
              highPrice: '51,000',
              lowPrice: '49,500',
              closePrice: '50,500',
              accumulatedTradingVolume: 100000,
            },
          ]);
        }
        if (endpoint === 'trend') {
          const lastDate = code === '091990' ? '20240111' : '20261217';
          return Response.json([
            {
              bizdate: lastDate,
              foreignerPureBuyQuant: '+1,000',
              organPureBuyQuant: '-400',
              individualPureBuyQuant: '-600',
              foreignerHoldRatio: '31.20%',
              closePrice: '70,500',
            },
            {
              bizdate: '20210104',
              foreignerPureBuyQuant: '+500',
              organPureBuyQuant: '+200',
              individualPureBuyQuant: '-700',
              foreignerHoldRatio: '30.50%',
              closePrice: '50,500',
            },
          ]);
        }
      }

      if (u.hostname === 'opendart.fss.or.kr') {
        if (u.pathname === '/api/corpCode.xml') {
          return new Response(
            '<result><list><corp_code>00126380</corp_code><stock_code>005930</stock_code></list></result>',
            { status: 200 },
          );
        }
        if (u.pathname === '/api/list.json') {
          return Response.json({
            status: '000',
            list: [{ rcept_dt: '20250318', report_nm: '사업보고서 (2024.12)' }],
          });
        }
        if (u.pathname === '/api/fnlttSinglAcnt.json') {
          return Response.json({
            status: '000',
            list: [
              {
                fs_div: 'CFS',
                account_nm: '매출액',
                thstrm_amount: '300,000,000,000,000',
                frmtrm_amount: '250,000,000,000,000',
              },
              {
                fs_div: 'CFS',
                account_nm: '당기순이익',
                thstrm_amount: '30,000,000,000,000',
                frmtrm_amount: '15,000,000,000,000',
              },
              {
                fs_div: 'CFS',
                account_nm: '자본총계',
                thstrm_amount: '300,000,000,000,000',
                frmtrm_amount: '280,000,000,000,000',
              },
            ],
          });
        }
      }

      return new Response('not_found', { status: 404 });
    };

    const mockKis: WarehouseKisAdapter = {
      fetchInvestorDailyFlows: async () => ({
        ok: false,
        fallbackRecommended: true,
        reason: 'VTS 모의 서버 FHKST01010900 제한 -> 공개 어댑터 자동 폴백',
        msgCd: 'EGW00206',
      }),
      dailyPage: async (input) => {
        if (input.code === '091990') {
          return [
            {
              date: '20210104',
              open: 50000,
              high: 51000,
              low: 49500,
              close: 50500,
              volume: 100000,
            },
          ];
        }
        return [];
      },
      close: () => {},
    };

    const logs: string[] = [];
    const cfg1 = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2021-01-01',
        '--to',
        '2026-12-18',
        '--tracks',
        'S,E',
        '--limit',
        '6',
        '--concurrency',
        '2',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-18T05:20:00+09:00'),
    );

    const res1 = await runAlphaWarehouseCollection({
      config: cfg1,
      transport: mockTransport,
      now: () => new Date('2026-12-18T05:20:00+09:00'),
      log: (line) => logs.push(line),
      skipKisFlock: true,
      resolveSecretsFn: async () => ({
        kisCredentials: {
          key: 'mock-key-1234',
          secret: secretToken,
          account: '12345678',
          product: '01',
        },
        openDartApiKey: null, // 1차: OPENDART_API_KEY 부재 -> 정직 skipped 검증
        extraSecrets: [secretToken],
      }),
      createKisClientFn: () => mockKis,
    });

    assert.ok(res1.stats);
    assert.equal(res1.stats.tables.pit_fundamentals.rowCount, 0);
    assert.ok(res1.stats.tables.pit_daily_bars_dual.rowCount > 0);
    assert.ok(res1.stats.tables.pit_investor_flows.rowCount > 0);
    assert.equal(res1.stats.tables.pit_macro_daily.distinctKeys, 5);
    assert.equal(res1.stats.tables.pit_etf_graph.rowCount, 1);

    // DB 내 수집 실행 이력 검증: OPENDART skipped, 000060 부분 실패 격리 & 시크릿 마스킹, KIS 수급 폴백 성공
    const verifyStore = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const allRuns = verifyStore.queryCollectionRuns({ runId: res1.runId });
      const dartRun = allRuns.find((r) => r.sourceName === 'fundamentals');
      assert.equal(dartRun?.status, 'skipped');
      assert.equal(dartRun?.reason, 'skipped (OPENDART_API_KEY missing)');

      const failedBarRun = allRuns.find((r) => r.sourceName === 'bars' && r.code === '000060');
      assert.equal(failedBarRun?.status, 'failed');
      assert.equal(
        failedBarRun?.reason?.includes(secretToken),
        false,
        '실패 로그에 원본 시크릿이 절대 노출되어서는 안 된다',
      );
      assert.equal(
        logs.some((l) => l.includes(secretToken)),
        false,
        '표준 출력 로그에도 원본 시크릿이 노출되어서는 안 된다',
      );

      // fallbackRecommended=true 시 공개 수급 폴백으로 정상 적재되었는지 검증
      const flowOkRuns = allRuns.filter((r) => r.sourceName === 'flows' && r.status === 'ok');
      assert.ok(flowOkRuns.length >= 4);
    } finally {
      verifyStore.close();
    }

    // 2차 실행: --resume 지정 시 이미 2026-12-17까지 완료된 종목은 네이버 차트 재호출 없이 skipped 처리
    httpHits.clear();
    const cfgResume = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2021-01-01',
        '--to',
        '2026-12-18',
        '--tracks',
        'S,E',
        '--limit',
        '6',
        '--sources',
        'bars,flows',
        '--resume',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-18T05:25:00+09:00'),
    );

    const res2 = await runAlphaWarehouseCollection({
      config: cfgResume,
      transport: mockTransport,
      now: () => new Date('2026-12-18T05:25:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({
        kisCredentials: null,
        openDartApiKey: null,
        extraSecrets: [],
      }),
    });

    const verifyStore2 = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const resumeRuns = verifyStore2.queryCollectionRuns({ runId: res2.runId });
      const skippedResumeCount = resumeRuns.filter(
        (r) => r.status === 'skipped' && r.reason?.startsWith('resume_up_to_date'),
      ).length;
      // 6종목 중 1차에 성공한 5종목(bars 5 + flows 5 = 10건)은 모두 resume_up_to_date로 스킵되고 실패했던 000060만 재시도됨
      assert.equal(skippedResumeCount, 10);
    } finally {
      verifyStore2.close();
    }

    // 3차 실행: OPENDART_API_KEY 존재 시 rcept_dt 공표일 기준 PIT 재무 수집 및 < T 조회 검증
    const cfgDart = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2021-01-01',
        '--to',
        '2026-12-18',
        '--tracks',
        'S',
        '--sources',
        'fundamentals',
      ],
      {},
      new Date('2026-12-18T05:26:00+09:00'),
    );
    await runAlphaWarehouseCollection({
      config: cfgDart,
      transport: mockTransport,
      now: () => new Date('2026-12-18T05:26:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({
        kisCredentials: null,
        openDartApiKey: 'mock-opendart-api-key',
        extraSecrets: ['mock-opendart-api-key'],
      }),
    });

    const verifyStore3 = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      // 공표일(2025-03-18) 당일 조회 시 제외, 익일(2025-03-19) 조회 시 포함
      assert.equal(verifyStore3.queryFundamentalsAsOf('005930', '2025-03-18').length, 0);
      const pitFunds = verifyStore3.queryFundamentalsAsOf('005930', '2025-03-19');
      assert.equal(pitFunds.length, 1);
      assert.equal(pitFunds[0]?.filingDate, '2025-03-18');
      assert.equal(pitFunds[0]?.fiscalPeriod, '2024FY');
    } finally {
      verifyStore3.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-0B2 [1R Audit Regression M2/M3/M4/Minor5/6/9/11]: 장중 toDate 클램프·OpenDART 상태코드/COALESCE·과거 시총 NULL·상폐 분기 정리·dry-run 무인증', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-r1-audit-'));
  const dbPath = path.join(tmpDir, 'r1-audit-warehouse.sqlite');

  try {
    // 1) Minor 9: --dry-run 실행 시 resolveSecretsFn이 절대 호출되지 않아야 함
    let secretCalls = 0;
    const dryCfg = parseCollectAlphaWarehouseCliArgs(
      ['--db', dbPath, '--dry-run', '--tracks', 'S,E', '--limit', '4'],
      {},
      new Date('2026-12-18T10:30:00+09:00'),
    );
    const dryRes = await runAlphaWarehouseCollection({
      config: dryCfg,
      transport: async () => new Response('offline', { status: 503 }),
      now: () => new Date('2026-12-18T10:30:00+09:00'),
      log: () => {},
      resolveSecretsFn: async () => {
        secretCalls += 1;
        throw new Error('dry-run에서는 시크릿 해석기가 호출되어서는 안 됨');
      },
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(secretCalls, 0);

    // 2) M4 + Minor 6 + Minor 11: 과거 분기 market_cap === null, raw/adj 비혼용 일관 ADV20, 상폐 직후 분기 즉시 제외
    const mixedBars = [
      {
        code: '000060',
        date: '2022-12-28',
        rawO: 40000,
        rawH: 41000,
        rawL: 39000,
        rawC: 40000,
        rawV: 1000, // rawTV = 40,000,000
        adjO: 20000,
        adjH: 20500,
        adjL: 19500,
        adjC: 20000,
        adjV: 1000, // adjTV = 20,000,000
        adjFactor: 0.5,
        halted: false,
        source: 'naver_dual_raw_adj',
      },
      {
        code: '000060',
        date: '2022-12-29',
        rawO: null,
        rawH: null,
        rawL: null,
        rawC: null,
        rawV: null, // raw 결측 -> 20일 창 전체를 일관되게 adjC*adjV로 산출해야 함(Minor 6)
        adjO: 20000,
        adjH: 21000,
        adjL: 19800,
        adjC: 20000,
        adjV: 3000, // adjTV = 60,000,000 -> 일관 adj 평균 = 40,000,000 (혼용 시 50,000,000이 되어버림)
        adjFactor: null,
        halted: false,
        source: 'naver_adj_only',
      },
      {
        code: '000060',
        date: '2023-02-20', // 2023Q1 중 상장폐지 -> 2023Q1에는 포함, 2023Q2('2023-04-01')부터는 즉시 제외(Minor 11)
        rawO: null,
        rawH: null,
        rawL: null,
        rawC: null,
        rawV: null,
        adjO: 25000,
        adjH: 25000,
        adjL: 25000,
        adjC: 25000,
        adjV: 1000,
        adjFactor: null,
        halted: false,
        source: 'naver_adj_only',
      },
    ];
    const qMembership = derivePitQuarterlyUniverseRows({
      symbols: [
        {
          code: '000060',
          name: '메리츠화재',
          track: 'krx_stock_s',
          isDelisted: true,
          approxMarketCapKrw: 5_000_000_000_000, // 현재 스냅샷 시총이 있어도 과거 분기에 복사 금지(M4)
        },
      ],
      barsByCode: new Map([['000060', mixedBars]]),
      fromDate: '2023-01-01',
      toDate: '2023-12-31',
    });
    assert.deepEqual(
      qMembership.map((r) => r.asOfQuarter),
      ['2023Q1'],
      '2023-02-20 상폐 종목은 2023Q2 이후 분기에 잔류해서는 안 된다',
    );
    assert.equal(
      qMembership[0]?.marketCap,
      null,
      '현재 스냅샷 시가총액이 과거 분기(2023Q1)에 소급 복사되어서는 안 된다',
    );
    assert.equal(
      qMembership[0]?.adv20Krw,
      40_000_000,
      'raw 일부 결측 시 행별 혼용 없이 일관된 adj 거래대금 평균을 사용해야 한다',
    );

    // 3) Minor 5 & M3 스토어 단위 검증: raw+source 일관 보존, 전 필드 NULL 수급/재무 제외, 재무 COALESCE 비파괴 업서트
    const memStore = new AlphaWarehouseStore(':memory:');
    try {
      memStore.upsertDailyBarsDual([
        {
          code: '091990',
          date: '2023-10-04',
          rawO: 62000,
          rawH: 62500,
          rawL: 60800,
          rawC: 60000,
          rawV: 500000,
          adjO: 62000,
          adjH: 62500,
          adjL: 60800,
          adjC: 60000,
          adjV: 500000,
          adjFactor: 1,
          halted: false,
          source: 'kis_raw_naver_adj',
        },
      ]);
      // 이후 raw가 없는 naver_adj_only로 재업서트되더라도 기존 raw와 출처(kis_raw_naver_adj)가 모순 없이 보존되고 adjFactor가 갱신됨
      memStore.upsertDailyBarsDual([
        {
          code: '091990',
          date: '2023-10-04',
          rawO: null,
          rawH: null,
          rawL: null,
          rawC: null,
          rawV: null,
          adjO: 31000,
          adjH: 31250,
          adjL: 30400,
          adjC: 30000,
          adjV: 1000000,
          adjFactor: null,
          halted: false,
          source: 'naver_adj_only',
        },
      ]);
      const preservedBar = memStore.queryDailyBarsAsOf('091990', '2023-10-04')[0]!;
      assert.equal(preservedBar.rawC, 60000);
      assert.equal(preservedBar.adjC, 30000);
      assert.equal(preservedBar.adjFactor, 0.5);
      assert.equal(preservedBar.source, 'kis_raw_naver_adj');

      // 전 필드 NULL 수급 행 거부
      assert.equal(
        memStore.upsertInvestorFlows([
          {
            code: '005930',
            date: '2026-12-18',
            foreignNetKrw: null,
            instNetKrw: null,
            pensionNetKrw: null,
            retailNetKrw: null,
            programNetKrw: null,
            foreignExhaustPct: null,
            source: 'stub',
          },
        ]),
        0,
      );

      // M3: 전 필드 NULL 재무 행 거부 및 COALESCE로 기존 정상 재무 지표 비파괴 보존
      assert.equal(
        memStore.upsertFundamentals([
          {
            code: '005930',
            filingDate: '2025-03-18',
            fiscalPeriod: '2024FY',
            per: null,
            pbr: null,
            roe: null,
            epsGrowth: null,
            revenueGrowth: null,
            source: 'opendart_pit_rcept_dt',
          },
        ]),
        0,
      );
      memStore.upsertFundamentals([
        {
          code: '005930',
          filingDate: '2025-03-18',
          fiscalPeriod: '2024FY',
          per: 14.2,
          pbr: 1.35,
          roe: 0.095,
          epsGrowth: 0.42,
          revenueGrowth: 0.12,
          source: 'opendart_pit_rcept_dt',
        },
      ]);
      memStore.upsertFundamentals([
        {
          code: '005930',
          filingDate: '2025-03-18',
          fiscalPeriod: '2024FY',
          per: null,
          pbr: null,
          roe: 0.098, // roe만 갱신되고 per/pbr/epsGrowth/revenueGrowth가 NULL로 들어온 경우
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
      ]);
      const preservedFund = memStore.queryFundamentalsAsOf('005930', '2025-03-19')[0]!;
      assert.equal(preservedFund.per, 14.2, '기존 정상 PER가 NULL로 덮어써져서는 안 된다');
      assert.equal(preservedFund.pbr, 1.35, '기존 정상 PBR가 NULL로 덮어써져서는 안 된다');
      assert.equal(preservedFund.roe, 0.098);
      assert.equal(preservedFund.epsGrowth, 0.42);
    } finally {
      memStore.close();
    }

    // 4) M2 통합 검증: 장중(10:30 KST) 수집 시 당일 미완료 봉/수급이 클램프 제외되고,
    //    장마감 후(18:00 KST) --resume 실행 시 영구 스킵되지 않고 정상 적재됨을 검증
    const intradayTransport: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [{ code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' }],
          removed: [],
        });
      }
      if (u.hostname === 'api.stock.naver.com') {
        // 업스트림이 장중 미완료 당일(20261218) 봉까지 반환하는 상황 모사
        return Response.json([
          {
            localDate: '20210104',
            openPrice: 81000,
            highPrice: 84400,
            lowPrice: 80200,
            closePrice: 83000,
            accumulatedTradingVolume: 38000000,
            foreignRetentionRate: 55.7,
          },
          {
            localDate: '20261217',
            openPrice: 175000,
            highPrice: 181000,
            lowPrice: 174000,
            closePrice: 180800,
            accumulatedTradingVolume: 17500000,
            foreignRetentionRate: 45.6,
          },
          {
            localDate: '20261218',
            openPrice: 181000,
            highPrice: 182000,
            lowPrice: 180500,
            closePrice: 181500,
            accumulatedTradingVolume: 1200000,
            foreignRetentionRate: 45.6,
          },
        ]);
      }
      if (u.hostname === 'm.stock.naver.com') {
        const ep = u.pathname.split('/')[4];
        if (ep === 'price') {
          return Response.json([
            {
              localTradedAt: '2026-12-18',
              openPrice: '181,000',
              highPrice: '182,000',
              lowPrice: '180,500',
              closePrice: '181,500',
              accumulatedTradingVolume: 1200000,
            },
            {
              localTradedAt: '2026-12-17',
              openPrice: '175,000',
              highPrice: '181,000',
              lowPrice: '174,000',
              closePrice: '180,800',
              accumulatedTradingVolume: 17500000,
            },
            {
              localTradedAt: '2021-01-04',
              openPrice: '81,000',
              highPrice: '84,400',
              lowPrice: '80,200',
              closePrice: '83,000',
              accumulatedTradingVolume: 38000000,
            },
          ]);
        }
        if (ep === 'trend') {
          return Response.json([
            {
              bizdate: '20261218',
              foreignerPureBuyQuant: '+100',
              organPureBuyQuant: '-50',
              individualPureBuyQuant: '-50',
              foreignerHoldRatio: '45.61%',
              closePrice: '181,500',
            },
            {
              bizdate: '20261217',
              foreignerPureBuyQuant: '-2,000',
              organPureBuyQuant: '+1,500',
              individualPureBuyQuant: '+500',
              foreignerHoldRatio: '45.61%',
              closePrice: '180,800',
            },
            {
              bizdate: '20210104',
              foreignerPureBuyQuant: '+1,000',
              organPureBuyQuant: '-500',
              individualPureBuyQuant: '-500',
              foreignerHoldRatio: '55.70%',
              closePrice: '83,000',
            },
          ]);
        }
      }
      return new Response('offline', { status: 503 });
    };

    // (a) 장중 10:30 KST 실행 (--to 2026-12-18 명시 전달해도 2026-12-17로 강제 클램프)
    const intradayCfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2021-01-01',
        '--to',
        '2026-12-18',
        '--tracks',
        'S',
        '--limit',
        '10',
        '--sources',
        'bars,flows,universe',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-18T10:30:00+09:00'),
    );
    const intradayRes = await runAlphaWarehouseCollection({
      config: intradayCfg,
      transport: intradayTransport,
      now: () => new Date('2026-12-18T10:30:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: null, extraSecrets: [] }),
    });
    assert.equal(
      intradayRes.stats?.tables.pit_daily_bars_dual.maxDateOrKey,
      '2026-12-17',
      '장중(10:30 KST) 수집 시 미완료 당일(2026-12-18) 일봉이 적재되어서는 안 된다',
    );
    assert.equal(
      intradayRes.stats?.tables.pit_investor_flows.maxDateOrKey,
      '2026-12-17',
      '장중(10:30 KST) 수집 시 미완료 당일(2026-12-18) 수급이 적재되어서는 안 된다',
    );

    // (b) 장마감 이후 18:00 KST --resume 실행: 2026-12-18이 영구 스킵되지 않고 이제 정상 수집됨
    const postCloseCfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2021-01-01',
        '--to',
        '2026-12-18',
        '--tracks',
        'S',
        '--limit',
        '10',
        '--sources',
        'bars,flows',
        '--resume',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-18T18:00:00+09:00'),
    );
    const postCloseRes = await runAlphaWarehouseCollection({
      config: postCloseCfg,
      transport: intradayTransport,
      now: () => new Date('2026-12-18T18:00:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: null, extraSecrets: [] }),
    });
    assert.equal(postCloseRes.stats?.tables.pit_daily_bars_dual.maxDateOrKey, '2026-12-18');
    assert.equal(postCloseRes.stats?.tables.pit_investor_flows.maxDateOrKey, '2026-12-18');

    // 5) M3 통합 검증: OpenDART status='013'(empty->skipped), status='020'(한도초과->failed & 잔여 호출 즉시 중단)
    let dartMode: '013' | '020' | '010' = '013';
    let dartListCalls = 0;
    const dartErrorTransport: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [
            { code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' },
            { code: '000660', name: 'SK하이닉스', group: 'ST', kind: 'stock' },
          ],
          removed: [],
        });
      }
      if (u.hostname === 'opendart.fss.or.kr') {
        if (u.pathname === '/api/corpCode.xml') {
          return new Response(
            '<result>' +
              '<list><corp_code>00126380</corp_code><stock_code>005930</stock_code></list>' +
              '<list><corp_code>00164779</corp_code><stock_code>000660</stock_code></list>' +
              '<list><corp_code>00999999</corp_code><stock_code>091990</stock_code></list>' +
              '<list><corp_code>00888888</corp_code><stock_code>000060</stock_code></list>' +
              '</result>',
            { status: 200 },
          );
        }
        if (u.pathname === '/api/list.json') {
          dartListCalls += 1;
          if (dartMode === '013') {
            return Response.json({ status: '013', message: '조회된 데이타가 없습니다.' });
          }
          if (dartMode === '020') {
            return Response.json({ status: '020', message: '요청 제한을 초과하였습니다.' });
          }
          return Response.json({ status: '010', message: '등록되지 않은 키입니다.' });
        }
      }
      return new Response('offline', { status: 503 });
    };

    const dartTestCfg = parseCollectAlphaWarehouseCliArgs(
      ['--db', dbPath, '--tracks', 'S', '--limit', '4', '--sources', 'fundamentals'],
      {},
      new Date('2026-12-18T18:05:00+09:00'),
    );

    // 013: 정상 empty -> skipped, 0행 적재
    const res013 = await runAlphaWarehouseCollection({
      config: dartTestCfg,
      transport: dartErrorTransport,
      now: () => new Date('2026-12-18T18:05:00+09:00'),
      log: () => {},
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: 'k', extraSecrets: [] }),
    });
    const checkStore = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const runs013 = checkStore.queryCollectionRuns({ runId: res013.runId });
      assert.ok(runs013.every((r) => r.status === 'skipped'));
      const uniRuns = checkStore.queryCollectionRuns({ sourceName: 'universe' });
      assert.ok(uniRuns[0]?.summaryJson?.includes('"survivorshipCaveat":true'));
    } finally {
      checkStore.close();
    }

    // 020: 첫 종목에서 한도 초과 감지 즉시 failed 기록 및 잔여 종목 호출 중단(dartListCalls === 1)
    dartMode = '020';
    dartListCalls = 0;
    const res020 = await runAlphaWarehouseCollection({
      config: dartTestCfg,
      transport: dartErrorTransport,
      now: () => new Date('2026-12-18T18:06:00+09:00'),
      log: () => {},
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: 'k', extraSecrets: [] }),
    });
    assert.equal(dartListCalls, 1, 'OpenDART 020 한도 초과 시 잔여 종목 API 호출을 즉시 중단해야 한다');

    // 010: 키 오류 시에도 즉시 failed 기록 및 잔여 호출 중단
    dartMode = '010';
    dartListCalls = 0;
    const res010 = await runAlphaWarehouseCollection({
      config: dartTestCfg,
      transport: dartErrorTransport,
      now: () => new Date('2026-12-18T18:07:00+09:00'),
      log: () => {},
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: 'k', extraSecrets: [] }),
    });
    assert.equal(dartListCalls, 1);

    const checkStore2 = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const runs020 = checkStore2.queryCollectionRuns({ runId: res020.runId });
      assert.ok(runs020.every((r) => r.status === 'failed'));
      assert.ok(runs020.some((r) => r.reason?.includes('rate_limited')));

      const runs010 = checkStore2.queryCollectionRuns({ runId: res010.runId });
      assert.ok(runs010.every((r) => r.status === 'failed'));
    } finally {
      checkStore2.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-0B2 [R2 Audit Regression Major 1]: 부분 기간(--from) 이전 분기 보존 · bars 부분 실패 종목 멤버십 보존 및 partial 기록 · 성공 시 상폐 잔류 분기 정리', async () => {
  // 경량 안전 보완 검증: 수능일(2026-11-19, 16:30 정규장 마감) + 10분 정산 버퍼(16:40 KST)
  assert.equal(
    resolveLatestCompletedKrxTradingDate('2026-11-19', '2026-11-19T16:35:00+09:00'),
    '2026-11-18',
    '수능일 16:30 마감 후 10분 정산 버퍼(16:40 KST) 이전에는 직전 거래일을 반환해야 한다',
  );
  assert.equal(
    resolveLatestCompletedKrxTradingDate('2026-11-19', '2026-11-19T16:40:00+09:00'),
    '2026-11-19',
    '수능일 16:40 KST 정산 버퍼 도달 시 당일 거래일을 완료로 인정해야 한다',
  );

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-r2-audit-'));
  const dbPath = path.join(tmpDir, 'r2-audit-warehouse.sqlite');

  try {
    // 사전 시드:
    // - 2021Q1 과거 분기 멤버십(005930, 091990, 000060): --from 2024-01-01 부분 기간 실행 시 절대 삭제되면 안 됨
    // - 2024Q1 005930 기존 정상 멤버십: 1차 실행에서 005930 bars 실패 시 삭제/덮어쓰기 없이 보존되어야 함
    // - 2024Q2 000060(2023-02-20 상폐) 및 2024Q3 091990(2024-01-11 상폐) 잘못된 상폐 직후 잔류 행: bars 성공 시 범위 내 정리되어야 함
    const seedStore = new AlphaWarehouseStore(dbPath);
    try {
      seedStore.upsertDailyBarsDual([
        {
          code: '000060',
          date: '2023-02-20',
          rawO: 45000,
          rawH: 46000,
          rawL: 44500,
          rawC: 45500,
          rawV: 300000,
          adjO: 45000,
          adjH: 46000,
          adjL: 44500,
          adjC: 45500,
          adjV: 300000,
          adjFactor: 1,
          halted: false,
          source: 'naver_dual_raw_adj',
        },
      ]);
      seedStore.upsertUniverseMembership([
        {
          asOfQuarter: '2021Q1',
          code: '005930',
          track: 'krx_stock_s',
          adv20Krw: 111_000_000_000,
          marketCap: null,
          isDelisted: false,
        },
        {
          asOfQuarter: '2021Q1',
          code: '091990',
          track: 'krx_stock_s',
          adv20Krw: 55_000_000_000,
          marketCap: null,
          isDelisted: true,
        },
        {
          asOfQuarter: '2021Q1',
          code: '000060',
          track: 'krx_stock_s',
          adv20Krw: 22_000_000_000,
          marketCap: null,
          isDelisted: true,
        },
        {
          asOfQuarter: '2024Q1',
          code: '005930',
          track: 'krx_stock_s',
          adv20Krw: 999_000_000_000,
          marketCap: null,
          isDelisted: false,
        },
        {
          asOfQuarter: '2024Q2',
          code: '000060',
          track: 'krx_stock_s',
          adv20Krw: 10_000_000,
          marketCap: null,
          isDelisted: true,
        },
        {
          asOfQuarter: '2024Q3',
          code: '091990',
          track: 'krx_stock_s',
          adv20Krw: 20_000_000,
          marketCap: null,
          isDelisted: true,
        },
      ]);
    } finally {
      seedStore.close();
    }

    let failSamsungBars = true;
    const r2Transport: typeof fetch = async (input) => {
      const u = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [
            { code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' },
            { code: '000660', name: 'SK하이닉스', group: 'ST', kind: 'stock' },
            { code: '069500', name: 'KODEX 200', group: 'EF', kind: 'etf' },
          ],
          removed: [],
        });
      }
      if (u.hostname === 'api.stock.naver.com') {
        const code = u.pathname.split('/')[4] ?? '';
        if (failSamsungBars && code === '005930') {
          return new Response('upstream_error', { status: 500 });
        }
        if (code === '000060') {
          // 2023-02 상폐 종목은 2023-11~2024-12 조회 창에서 신규 봉 0건 반환
          return Response.json([]);
        }
        if (code === '091990') {
          // 2024-01-11 상폐 종목: 2024Q1에는 활성, 2024Q2 이후에는 상폐 완료
          return Response.json([
            {
              localDate: '20231220',
              openPrice: 75000,
              highPrice: 76000,
              lowPrice: 74000,
              closePrice: 75500,
              accumulatedTradingVolume: 400000,
              foreignRetentionRate: 20.1,
            },
            {
              localDate: '20240111',
              openPrice: 76000,
              highPrice: 77000,
              lowPrice: 75000,
              closePrice: 76500,
              accumulatedTradingVolume: 350000,
              foreignRetentionRate: 20.0,
            },
          ]);
        }
        return Response.json([
          {
            localDate: '20231220',
            openPrice: 70000,
            highPrice: 71000,
            lowPrice: 69500,
            closePrice: 70500,
            accumulatedTradingVolume: 200000,
            foreignRetentionRate: 30.0,
          },
          {
            localDate: '20241217',
            openPrice: 80000,
            highPrice: 81000,
            lowPrice: 79500,
            closePrice: 80500,
            accumulatedTradingVolume: 250000,
            foreignRetentionRate: 31.0,
          },
        ]);
      }
      if (u.hostname === 'm.stock.naver.com') {
        const parts = u.pathname.split('/');
        const code = parts[3] ?? '';
        const ep = parts[4] ?? '';
        if (ep === 'price') {
          if (code === '000060' || code === '091990') return Response.json([]);
          return Response.json([
            {
              localTradedAt: '2024-12-17',
              openPrice: '80,000',
              highPrice: '81,000',
              lowPrice: '79,500',
              closePrice: '80,500',
              accumulatedTradingVolume: 250000,
            },
            {
              localTradedAt: '2023-12-20',
              openPrice: '70,000',
              highPrice: '71,000',
              lowPrice: '69,500',
              closePrice: '70,500',
              accumulatedTradingVolume: 200000,
            },
          ]);
        }
      }
      return new Response('offline', { status: 503 });
    };

    // (1) & (2) limit 미지정(limit=null) + --tracks S,E(tracks.length=2) + 부분 기간(--from 2024-01-01) + 005930 bars 1건 실패
    const partialCfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2024-01-01',
        '--to',
        '2024-12-31',
        '--tracks',
        'S,E',
        '--sources',
        'bars,universe',
        '--concurrency',
        '16',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-18T18:00:00+09:00'),
    );
    assert.equal(partialCfg.limit, null);
    assert.equal(partialCfg.tracks.length, 2);

    const partialRes = await runAlphaWarehouseCollection({
      config: partialCfg,
      transport: r2Transport,
      now: () => new Date('2026-12-18T18:00:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: null, extraSecrets: [] }),
    });

    const verifyPartial = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      // [단언 1] --from 2024-01-01 부분 기간 실행 시 이전 분기(2021Q1) 행들이 전체 삭제되지 않고 100% 보존됨
      const q2021 = verifyPartial.queryUniverseAsOfQuarter('2021Q1');
      assert.deepEqual(
        q2021.map((r) => r.code),
        ['000060', '005930', '091990'],
        '--from 부분 기간 실행 시 이전 분기(2021Q1) 멤버십 이력이 삭제되어서는 안 된다',
      );

      // [단언 2] bars 수집이 실패한 005930의 기존 2024Q1 멤버십(adv20Krw=999_000_000_000)이 삭제/훼손 없이 보존되고,
      //          universe 컬렉션 런 status가 'partial'로 정직하게 기록됨
      const q2024Q1 = verifyPartial.queryUniverseAsOfQuarter('2024Q1');
      const samsung2024Q1 = q2024Q1.find((r) => r.code === '005930');
      assert.ok(samsung2024Q1, 'bars 실패 종목(005930)의 기존 2024Q1 멤버십 행이 보존되어야 한다');
      assert.equal(samsung2024Q1.adv20Krw, 999_000_000_000);

      const uniRunPartial = verifyPartial
        .queryCollectionRuns({ runId: partialRes.runId, sourceName: 'universe' })
        .at(0);
      assert.equal(
        uniRunPartial?.status,
        'partial',
        'bars 수집 실패 종목이 존재할 때 universe 런 status는 ok가 아닌 partial이어야 한다',
      );
      assert.ok(uniRunPartial?.reason?.includes('failedBarsPreserved=1'));
    } finally {
      verifyPartial.close();
    }

    // (3) 전 종목 bars 성공 실행: 대상 범위(2024Q1..2024Q4) 내 상폐 직후 잔류 분기 행만 정확히 정리되고 2021Q1은 계속 보존됨
    failSamsungBars = false;
    const okRes = await runAlphaWarehouseCollection({
      config: partialCfg,
      transport: r2Transport,
      now: () => new Date('2026-12-18T18:05:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: null, extraSecrets: [] }),
    });

    const verifyOk = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const uniRunOk = verifyOk
        .queryCollectionRuns({ runId: okRes.runId, sourceName: 'universe' })
        .at(0);
      assert.equal(uniRunOk?.status, 'ok');

      // 2024-01-11 상폐된 091990은 2024Q1에는 존재하고 잔류 시드였던 2024Q3에서는 제거됨
      assert.ok(
        verifyOk.queryUniverseAsOfQuarter('2024Q1').some((r) => r.code === '091990'),
        '2024-01-11 상폐 종목(091990)은 2024Q1에 포함되어야 한다',
      );
      assert.equal(
        verifyOk.queryUniverseAsOfQuarter('2024Q3').some((r) => r.code === '091990'),
        false,
        '범위 내 상폐 직후 잔류 분기(091990 2024Q3) 행은 정리되어야 한다',
      );

      // 2023-02-20 상폐된 000060의 잔류 시드였던 2024Q2 행도 정확히 제거됨
      assert.equal(
        verifyOk.queryUniverseAsOfQuarter('2024Q2').some((r) => r.code === '000060'),
        false,
        '범위 내 상폐 직후 잔류 분기(000060 2024Q2) 행은 정리되어야 한다',
      );

      // 범위 밖(2021Q1) 과거 이력 3건은 여전히 모두 보존됨
      assert.deepEqual(
        verifyOk.queryUniverseAsOfQuarter('2021Q1').map((r) => r.code),
        ['000060', '005930', '091990'],
      );
    } finally {
      verifyOk.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-0B2 [R3 Audit Regression Major 1 & Minor 3]: 분기 중간 --from 실행 시 첫 분기 직전 20거래일 DB 보충·미달 시 기존 adv20_krw 보호·replaceScoped 범위 밖 행 거부', async () => {
  // 1) Minor 3 단위 검증: replaceScopedUniverseMembership에 지정 codes 또는 [startQuarter, endQuarter] 범위 밖 행 전달 시 Fail-Closed 예외 거부
  const scopedGuardStore = new AlphaWarehouseStore(':memory:');
  try {
    scopedGuardStore.upsertUniverseMembership([
      {
        asOfQuarter: '2024Q1',
        code: '005930',
        track: 'krx_stock_s',
        adv20Krw: 500_000_000_000,
        marketCap: null,
        isDelisted: false,
      },
    ]);

    // 범위 밖 분기(2023Q4 < 2024Q1) 전달 -> 예외 발생 및 기존 2024Q1 행 무손상
    assert.throws(
      () =>
        scopedGuardStore.replaceScopedUniverseMembership({
          codes: ['005930'],
          startQuarter: '2024Q1',
          endQuarter: '2024Q4',
          rows: [
            {
              asOfQuarter: '2023Q4',
              code: '005930',
              track: 'krx_stock_s',
              adv20Krw: 100,
              marketCap: null,
              isDelisted: false,
            },
          ],
        }),
      /범위 밖 분기 행/,
    );

    // 대상 codes 밖의 종목(000660) 전달 -> 예외 발생 및 기존 2024Q1 행 무손상
    assert.throws(
      () =>
        scopedGuardStore.replaceScopedUniverseMembership({
          codes: ['005930'],
          startQuarter: '2024Q1',
          endQuarter: '2024Q4',
          rows: [
            {
              asOfQuarter: '2024Q1',
              code: '000660',
              track: 'krx_stock_s',
              adv20Krw: 100,
              marketCap: null,
              isDelisted: false,
            },
          ],
        }),
      /대상 codes 밖의 종목 행/,
    );

    const intact = scopedGuardStore.queryUniverseAsOfQuarter('2024Q1');
    assert.equal(intact.length, 1);
    assert.equal(intact[0]?.adv20Krw, 500_000_000_000);
  } finally {
    scopedGuardStore.close();
  }

  // 2) R3 Major 1 통합 검증: 분기 중간 --from 2026-12-01 --sources bars,universe 실행
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-r3-audit-'));
  const dbPath = path.join(tmpDir, 'r3-audit-warehouse.sqlite');

  try {
    // 2026Q4 시작일(2026-10-01) 직전 60달력일 내(2026-08-17 ~ 2026-09-29) 평일 22거래일 생성
    const preQ4Dates: string[] = [];
    for (
      let ms = Date.parse('2026-08-17T00:00:00Z');
      ms <= Date.parse('2026-09-29T00:00:00Z') && preQ4Dates.length < 22;
      ms += 86_400_000
    ) {
      const d = new Date(ms);
      const wd = d.getUTCDay();
      if (wd >= 1 && wd <= 5) {
        preQ4Dates.push(d.toISOString().slice(0, 10));
      }
    }
    assert.equal(preQ4Dates.length, 22);

    const seedStore = new AlphaWarehouseStore(dbPath);
    try {
      // 005930: DB에 2026-10-01 이전 22거래일 일봉이 이미 저장되어 있음(일별 거래대금 = 100,000 * 1,000,000 = 100_000_000_000)
      seedStore.upsertDailyBarsDual(
        preQ4Dates.map((date) => ({
          code: '005930',
          date,
          rawO: 100_000,
          rawH: 101_000,
          rawL: 99_000,
          rawC: 100_000,
          rawV: 1_000_000,
          adjO: 100_000,
          adjH: 101_000,
          adjL: 99_000,
          adjC: 100_000,
          adjV: 1_000_000,
          adjFactor: 1,
          halted: false,
          source: 'naver_dual_raw_adj',
        })),
      );

      // 000660: DB에 2026-10-01 이전 일봉이 3건(< 20거래일)만 남아 있어 불완전한 상태(절단 평균 시 10_000_000_000이 되어버림)
      seedStore.upsertDailyBarsDual(
        preQ4Dates.slice(-3).map((date) => ({
          code: '000660',
          date,
          rawO: 50_000,
          rawH: 50_000,
          rawL: 50_000,
          rawC: 50_000,
          rawV: 200_000,
          adjO: 50_000,
          adjH: 50_000,
          adjL: 50_000,
          adjC: 50_000,
          adjV: 200_000,
          adjFactor: 1,
          halted: false,
          source: 'naver_dual_raw_adj',
        })),
      );

      // 기존 pit_universe_membership 2026Q4 시드:
      // - 005930: 과거 임시값(77_000_000_000) -> DB 22거래일 보충으로 정확한 100_000_000_000으로 재계산되어야 함
      // - 000660: 기존 정상값(88_800_000_000) -> 직전 일봉 3건(<20)이므로 NULL이나 절단 평균(10_000_000_000)으로 덮어쓰이지 않고 보존되어야 함
      // (035420은 기존 2026Q4 행이 없으므로 비파괴 신규 삽입되어야 함)
      seedStore.upsertUniverseMembership([
        {
          asOfQuarter: '2026Q4',
          code: '005930',
          track: 'krx_stock_s',
          adv20Krw: 77_000_000_000,
          marketCap: null,
          isDelisted: false,
        },
        {
          asOfQuarter: '2026Q4',
          code: '000660',
          track: 'krx_stock_s',
          adv20Krw: 88_800_000_000,
          marketCap: null,
          isDelisted: false,
        },
      ]);
    } finally {
      seedStore.close();
    }

    // 네트워크는 --from 2026-12-01의 50일 워밍업(2026-10-12) 이후 봉(2026-10-15, 2026-12-17)만 반환 (2026-10-01 이전 봉 미반환)
    const midQuarterTransport: typeof fetch = async (input) => {
      const u = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [
            { code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' },
            { code: '000660', name: 'SK하이닉스', group: 'ST', kind: 'stock' },
            { code: '035420', name: 'NAVER', group: 'ST', kind: 'stock' },
          ],
          removed: [],
        });
      }
      if (u.hostname === 'api.stock.naver.com') {
        return Response.json([
          {
            localDate: '20261015',
            openPrice: 120_000,
            highPrice: 121_000,
            lowPrice: 119_000,
            closePrice: 120_000,
            accumulatedTradingVolume: 1_500_000,
            foreignRetentionRate: 40.0,
          },
          {
            localDate: '20261217',
            openPrice: 130_000,
            highPrice: 131_000,
            lowPrice: 129_000,
            closePrice: 130_000,
            accumulatedTradingVolume: 1_600_000,
            foreignRetentionRate: 41.0,
          },
        ]);
      }
      if (u.hostname === 'm.stock.naver.com') {
        const ep = u.pathname.split('/')[4] ?? '';
        if (ep === 'price') {
          return Response.json([
            {
              localTradedAt: '2026-12-17',
              openPrice: '130,000',
              highPrice: '131,000',
              lowPrice: '129,000',
              closePrice: '130,000',
              accumulatedTradingVolume: 1_600_000,
            },
            {
              localTradedAt: '2026-10-15',
              openPrice: '120,000',
              highPrice: '121,000',
              lowPrice: '119,000',
              closePrice: '120,000',
              accumulatedTradingVolume: 1_500_000,
            },
          ]);
        }
      }
      return new Response('offline', { status: 503 });
    };

    const midCfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db',
        dbPath,
        '--from',
        '2026-12-01',
        '--to',
        '2026-12-17',
        '--tracks',
        'S',
        '--limit',
        '40',
        '--sources',
        'bars,universe',
        '--concurrency',
        '8',
        '--delay-ms',
        '0',
      ],
      {},
      new Date('2026-12-17T18:00:00+09:00'),
    );

    await runAlphaWarehouseCollection({
      config: midCfg,
      transport: midQuarterTransport,
      now: () => new Date('2026-12-17T18:00:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: null, extraSecrets: [] }),
    });

    const verifyMid = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const q4Rows = verifyMid.queryUniverseAsOfQuarter('2026Q4');
      const samsungQ4 = q4Rows.find((r) => r.code === '005930');
      const hynixQ4 = q4Rows.find((r) => r.code === '000660');
      const naverQ4 = q4Rows.find((r) => r.code === '035420');

      // 005930: 첫 분기 시작일(2026-10-01) - 60일 DB 일봉 보충으로 NULL이 아닌 정확한 20거래일 평균(100_000_000_000) 산출
      assert.ok(samsungQ4);
      assert.equal(
        samsungQ4.adv20Krw,
        100_000_000_000,
        '분기 중간 --from 실행 시에도 DB 저장 일봉(quarterStart - 60일)을 보충 로드해 정확한 20거래일 ADV20을 산출해야 한다',
      );

      // 000660: 과거 DB 일봉이 20거래일 미만(3건)일 때 기존 정상 adv20_krw(88_800_000_000)가 NULL이나 절단 평균으로 덮어쓰이지 않고 보존됨
      assert.ok(hynixQ4);
      assert.equal(
        hynixQ4.adv20Krw,
        88_800_000_000,
        '과거 DB 일봉이 20거래일 미만인 분기 중간 실행 시 기존 정상 adv20_krw가 덮어쓰이지 않고 보존되어야 한다',
      );

      // 035420: 기존 DB에 2026Q4 행이 없던 종목은 비파괴로 신규 삽입됨
      assert.ok(naverQ4, '기존 DB에 해당 분기 행이 없던 종목은 비파괴로 신규 삽입되어야 한다');
    } finally {
      verifyMid.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Axis5 [OpenDART PIT]: parseOpenDartAmount 빈값 차단 · CFS/OFS 분리 · 정정공시 최신 rcept_dt 선택 · 연율화 및 marketCapAtFiling', async () => {
  // 1) 빈 문자열/하이픈이 Number("")===0으로 오파싱되지 않아야 함
  assert.equal(parseOpenDartAmount(''), null);
  assert.equal(parseOpenDartAmount('   '), null);
  assert.equal(parseOpenDartAmount('-'), null);
  assert.equal(parseOpenDartAmount('—'), null);
  assert.equal(parseOpenDartAmount(null), null);
  assert.equal(parseOpenDartAmount('0'), 0);
  assert.equal(parseOpenDartAmount(' 1,234,567 '), 1234567);

  // 2) CFS 행이 존재하면 매출액이 없는 금융사에서도 OFS 행으로 자본총계가 덮어쓰이지 않아야 함
  const metrics = extractOpenDartAccountMetrics([
    { fs_div: 'CFS', account_nm: '자본총계', thstrm_amount: '50,000', rcept_no: '20250320000111' },
    { fs_div: 'CFS', account_nm: '당기순이익(손실)', thstrm_amount: '5,000', frmtrm_amount: '4,000', thstrm_add_amount: '10,000' },
    { fs_div: 'CFS', account_nm: '당기순이익(비지배지분)', thstrm_amount: '999,999' },
    { fs_div: 'OFS', account_nm: '매출액', thstrm_amount: '999,000', frmtrm_amount: '888,000' },
    { fs_div: 'OFS', account_nm: '자본총계', thstrm_amount: '1,000' },
  ]);
  assert.equal(metrics.revenueCurrent, null);
  assert.equal(metrics.totalEquity, 50000);
  assert.equal(metrics.netIncomeCurrent, 5000);
  assert.equal(metrics.netIncomePrior, 4000);
  assert.equal(metrics.netIncomeCumulative, 10000);
  assert.equal(metrics.latestRceptNoDate, '20250320');

  // 3) 동일 (bsnsYear, reprtCode) 정정공시 중복 시 최신 rcept_dt 1건만 선택 + 비정기보고서 제외
  const selected = selectLatestPeriodicFilings([
    { rcept_dt: '20240318', report_nm: '사업보고서 (2023.12)' },
    { rcept_dt: '20240920', report_nm: '[기재정정]사업보고서 (2023.12)' },
    { rcept_dt: '20240315', report_nm: '감사보고서제출 (2023.12)' },
    { rcept_dt: '20240516', report_nm: '분기보고서 (2024.03)' },
  ]);
  assert.equal(selected.length, 2);
  assert.deepEqual(selected[0], { rceptDt: '20240516', bsnsYear: '2024', reprtCode: '11013' });
  assert.deepEqual(selected[1], { rceptDt: '20240920', bsnsYear: '2023', reprtCode: '11011' });

  // 4) buildPitFundamentalRowFromOpenDart: netIncomeAnnualized 지정 시 roe/per에만 연율화 적용, epsGrowth는 YoY 당기 유지
  const q1Row = buildPitFundamentalRowFromOpenDart({
    code: '005930',
    rceptDt: '20250515',
    bsnsYear: '2025',
    reprtCode: '11013',
    netIncomeCurrent: 100,
    netIncomeAnnualized: 400,
    netIncomePrior: 80,
    totalEquity: 2000,
    marketCapAtFiling: 4000,
  });
  assert.ok(q1Row.roe !== null && Math.abs(q1Row.roe - 0.2) < 1e-12);
  assert.ok(q1Row.per !== null && Math.abs(q1Row.per - 10.0) < 1e-12);
  assert.ok(q1Row.pbr !== null && Math.abs(q1Row.pbr - 2.0) < 1e-12);
  assert.ok(q1Row.epsGrowth !== null && Math.abs(q1Row.epsGrowth - 0.25) < 1e-12);

  // 5) End-to-end: stockTotqySttus + 일봉 raw_c 결합(분할 보정 포함) 및 toDate 이후 정정공시 배제
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-axis5-pit-'));
  const dbPath = path.join(tmpDir, 'axis5.sqlite');
  try {
    const seedStore = new AlphaWarehouseStore({ dbPath });
    try {
      seedStore.upsertDailyBarsDual([
        {
          code: '005930',
          date: '2025-03-10',
          rawO: 1000,
          rawH: 1000,
          rawL: 1000,
          rawC: 1000,
          rawV: 100,
          adjO: 500,
          adjH: 500,
          adjL: 500,
          adjC: 500,
          adjV: 200,
          adjFactor: 0.5,
          halted: false,
          source: 'test',
        },
        {
          code: '005930',
          date: '2025-05-15',
          rawO: 600,
          rawH: 600,
          rawL: 600,
          rawC: 600,
          rawV: 200,
          adjO: 600,
          adjH: 600,
          adjL: 600,
          adjC: 600,
          adjV: 200,
          adjFactor: 1.0,
          halted: false,
          source: 'test',
        },
      ]);
    } finally {
      seedStore.close();
    }

    const transport: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [{ code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' }],
          removed: [],
        });
      }
      if (u.hostname === 'opendart.fss.or.kr') {
        if (u.pathname === '/api/corpCode.xml') {
          return new Response(
            '<result><list><corp_code>00126380</corp_code><stock_code>005930</stock_code></list></result>',
            { status: 200 },
          );
        }
        if (u.pathname === '/api/list.json') {
          return Response.json({
            status: '000',
            list: [
              { rcept_dt: '20250310', report_nm: '사업보고서 (2024.12)' },
              { rcept_dt: '20250515', report_nm: '분기보고서 (2025.03)' },
              { rcept_dt: '20250814', report_nm: '반기보고서 (2025.06)' },
            ],
          });
        }
        if (u.pathname === '/api/fnlttSinglAcnt.json') {
          const rc = u.searchParams.get('reprt_code');
          if (rc === '11011') {
            return Response.json({
              status: '000',
              list: [
                { fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '당기순이익', thstrm_amount: '100,000', frmtrm_amount: '80,000' },
                { fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '자본총계', thstrm_amount: '500,000' },
              ],
            });
          }
          if (rc === '11013') {
            return Response.json({
              status: '000',
              list: [
                { fs_div: 'CFS', rcept_no: '20250515000001', account_nm: '당기순이익', thstrm_amount: '30,000', frmtrm_amount: '25,000' },
                { fs_div: 'CFS', rcept_no: '20250515000001', account_nm: '자본총계', thstrm_amount: '600,000' },
              ],
            });
          }
          return Response.json({
            status: '000',
            list: [
              { fs_div: 'CFS', rcept_no: '20251101000001', account_nm: '당기순이익', thstrm_amount: '99,999' },
              { fs_div: 'CFS', rcept_no: '20251101000001', account_nm: '자본총계', thstrm_amount: '600,000' },
            ],
          });
        }
        if (u.pathname === '/api/stockTotqySttus.json') {
          return Response.json({
            status: '000',
            list: [{ rcept_no: '20250310000001', se: '합계', istc_totqy: '1,000' }],
          });
        }
      }
      return new Response('not_found', { status: 404 });
    };

    const cfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db', dbPath,
        '--tracks', 'S',
        '--sources', 'fundamentals',
        '--from', '2025-01-01',
        '--to', '2025-09-01',
        '--delay-ms', '0',
      ],
      {},
      new Date('2025-09-02T09:00:00+09:00'),
    );
    await runAlphaWarehouseCollection({
      config: cfg,
      transport,
      now: () => new Date('2025-09-02T09:00:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: 'test-key', extraSecrets: [] }),
    });

    const verify = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const rows = verify.queryFundamentalsAsOf('005930', '2026-01-01');
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.fiscalPeriod, '2024FY');
      assert.ok(rows[0]?.pbr !== null && Math.abs(rows[0].pbr - 2.0) < 1e-12);
      assert.ok(rows[0]?.per !== null && Math.abs(rows[0].per - 10.0) < 1e-12);
      assert.equal(rows[1]?.fiscalPeriod, '2025Q1');
      assert.ok(rows[1]?.pbr !== null && Math.abs(rows[1].pbr - 2.0) < 1e-12);
      assert.ok(rows[1]?.per !== null && Math.abs(rows[1].per - 10.0) < 1e-12);
    } finally {
      verify.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Axis5 [OpenDART PIT m1/n4]: 직렬 레이트 페이서 · 부분 PBR 결손 --resume 재수집 · 일시 오류 백오프 복구', async () => {
  // 1) n4: createSerialRatePacer는 동시 호출 시에도 요청 시작 간격을 직렬화하고 cooldown을 반영한다
  let virtualNow = 1000;
  const startTimes: number[] = [];
  const sleepWaits: number[] = [];
  const pacer = createSerialRatePacer(250, {
    nowMs: () => virtualNow,
    sleep: async (ms) => {
      sleepWaits.push(ms);
      await new Promise((r) => setImmediate(r));
      virtualNow += ms;
    },
  });
  await Promise.all([
    pacer.acquire().then(() => {
      startTimes.push(virtualNow);
    }),
    pacer.acquire().then(() => {
      startTimes.push(virtualNow);
    }),
    pacer.acquire().then(() => {
      startTimes.push(virtualNow);
    }),
  ]);
  assert.deepEqual(startTimes, [1000, 1250, 1500]);
  assert.deepEqual(sleepWaits, [250, 250]);
  pacer.cooldown(1000);
  await pacer.acquire();
  assert.equal(virtualNow, 2500);
  assert.deepEqual(sleepWaits, [250, 250, 1000]);

  // 2) m1 단위 판정: 1행만 pbr 보유(부분 결손)면 스킵 금지, 모든 대상 공시 충족 시 스킵 허용
  const accountsByCorpPeriod = new Map<string, Record<string, unknown>[]>([
    [
      '00126380:2024:11011',
      [
        { fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '당기순이익', thstrm_amount: '100,000' },
        { fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '자본총계', thstrm_amount: '500,000' },
      ],
    ],
    [
      '00126380:2025:11012',
      [
        { fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '당기순이익', thstrm_amount: '60,000', thstrm_add_amount: '120,000' },
        { fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '자본총계', thstrm_amount: '600,000' },
      ],
    ],
  ]);
  const filings = [
    { rceptDt: '20250310', bsnsYear: '2024', reprtCode: '11011' },
    { rceptDt: '20250814', bsnsYear: '2025', reprtCode: '11012' },
  ];
  assert.equal(
    shouldSkipStockShareQueriesOnResume({
      existingRows: [
        {
          code: '005930',
          filingDate: '2025-03-10',
          fiscalPeriod: '2024FY',
          per: 10,
          pbr: 2,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
        {
          code: '005930',
          filingDate: '2025-08-14',
          fiscalPeriod: '2025Q2',
          per: null,
          pbr: null,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
      ],
      filings,
      corpCode: '00126380',
      endDe: '20250901',
      accountsByCorpPeriod,
      hasBarOnOrBefore: () => true,
    }),
    false,
    '부분 PBR 결손 종목은 --resume에서 스킵되면 안 된다',
  );
  assert.equal(
    shouldSkipStockShareQueriesOnResume({
      existingRows: [
        {
          code: '005930',
          filingDate: '2025-03-10',
          fiscalPeriod: '2024FY',
          per: 10,
          pbr: 2,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
        {
          code: '005930',
          filingDate: '2025-08-14',
          fiscalPeriod: '2025Q2',
          per: 8,
          pbr: 1.5,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
      ],
      filings,
      corpCode: '00126380',
      endDe: '20250901',
      accountsByCorpPeriod,
      hasBarOnOrBefore: () => true,
    }),
    true,
    '모든 대상 공시의 PER/PBR이 충족된 종목은 --resume에서 스킵되어야 한다',
  );

  // 3) End-to-end: 부분 결손 종목은 --resume 시 stockTotqySttus 재조회 + 일시 ECONNRESET 1회 재시도 복구, 완전 종목은 스킵
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-axis5-m1n4-'));
  const dbPath = path.join(tmpDir, 'axis5-m1n4.sqlite');
  try {
    const seedStore = new AlphaWarehouseStore({ dbPath });
    try {
      for (const code of ['005930', '000660']) {
        seedStore.upsertDailyBarsDual([
          {
            code,
            date: '2025-03-10',
            rawO: 1000,
            rawH: 1000,
            rawL: 1000,
            rawC: 1000,
            rawV: 100,
            adjO: 1000,
            adjH: 1000,
            adjL: 1000,
            adjC: 1000,
            adjV: 100,
            adjFactor: 1.0,
            halted: false,
            source: 'test',
          },
          {
            code,
            date: '2025-08-14',
            rawO: 1200,
            rawH: 1200,
            rawL: 1200,
            rawC: 1200,
            rawV: 100,
            adjO: 1200,
            adjH: 1200,
            adjL: 1200,
            adjC: 1200,
            adjV: 100,
            adjFactor: 1.0,
            halted: false,
            source: 'test',
          },
        ]);
      }
      // 005930: 2024FY만 PBR 존재, 2025Q2는 PBR/PER 누락(부분 실패 상태)
      // 000660: 2024FY, 2025Q2 모두 PBR/PER 충족(완전 상태)
      seedStore.upsertFundamentals([
        {
          code: '005930',
          filingDate: '2025-03-10',
          fiscalPeriod: '2024FY',
          per: 10.0,
          pbr: 2.0,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
        {
          code: '005930',
          filingDate: '2025-08-14',
          fiscalPeriod: '2025Q2',
          per: null,
          pbr: null,
          roe: 0.4,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
        {
          code: '000660',
          filingDate: '2025-03-10',
          fiscalPeriod: '2024FY',
          per: 10.0,
          pbr: 2.0,
          roe: 0.2,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
        {
          code: '000660',
          filingDate: '2025-08-14',
          fiscalPeriod: '2025Q2',
          per: 5.0,
          pbr: 2.0,
          roe: 0.4,
          epsGrowth: null,
          revenueGrowth: null,
          source: 'opendart_pit_rcept_dt',
        },
      ]);
    } finally {
      seedStore.close();
    }

    const shareCalledCorps: string[] = [];
    let transientResetRemaining = 1;
    const transport: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      if (u.pathname === '/api/data/master') {
        return Response.json({
          instruments: [
            { code: '005930', name: '삼성전자', group: 'ST', kind: 'stock' },
            { code: '000660', name: 'SK하이닉스', group: 'ST', kind: 'stock' },
          ],
          removed: [],
        });
      }
      if (u.hostname === 'opendart.fss.or.kr') {
        if (u.pathname === '/api/corpCode.xml') {
          return new Response(
            '<result>' +
              '<list><corp_code>00126380</corp_code><stock_code>005930</stock_code></list>' +
              '<list><corp_code>00164779</corp_code><stock_code>000660</stock_code></list>' +
              '</result>',
            { status: 200 },
          );
        }
        if (u.pathname === '/api/list.json') {
          return Response.json({
            status: '000',
            list: [
              { rcept_dt: '20250310', report_nm: '사업보고서 (2024.12)' },
              { rcept_dt: '20250814', report_nm: '반기보고서 (2025.06)' },
            ],
          });
        }
        if (u.pathname === '/api/fnlttMultiAcnt.json') {
          const rc = u.searchParams.get('reprt_code');
          if (rc === '11011') {
            return Response.json({
              status: '000',
              list: [
                { corp_code: '00126380', fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '당기순이익', thstrm_amount: '100,000' },
                { corp_code: '00126380', fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '자본총계', thstrm_amount: '500,000' },
                { corp_code: '00164779', fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '당기순이익', thstrm_amount: '100,000' },
                { corp_code: '00164779', fs_div: 'CFS', rcept_no: '20250310000001', account_nm: '자본총계', thstrm_amount: '500,000' },
              ],
            });
          }
          return Response.json({
            status: '000',
            list: [
              { corp_code: '00126380', fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '당기순이익', thstrm_amount: '60,000', thstrm_add_amount: '120,000' },
              { corp_code: '00126380', fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '자본총계', thstrm_amount: '600,000' },
              { corp_code: '00164779', fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '당기순이익', thstrm_amount: '60,000', thstrm_add_amount: '120,000' },
              { corp_code: '00164779', fs_div: 'CFS', rcept_no: '20250814000001', account_nm: '자본총계', thstrm_amount: '600,000' },
            ],
          });
        }
        if (u.pathname === '/api/stockTotqySttus.json') {
          const corp = u.searchParams.get('corp_code') ?? '';
          const rc = u.searchParams.get('reprt_code') ?? '';
          shareCalledCorps.push(`${corp}:${rc}`);
          if (rc === '11012' && transientResetRemaining > 0) {
            transientResetRemaining -= 1;
            throw new Error('fetch failed: read ECONNRESET');
          }
          return Response.json({
            status: '000',
            list: [
              {
                rcept_no: rc === '11011' ? '20250310000001' : '20250814000001',
                se: '합계',
                istc_totqy: '1,000',
              },
            ],
          });
        }
      }
      return new Response('not_found', { status: 404 });
    };

    const cfg = parseCollectAlphaWarehouseCliArgs(
      [
        '--db', dbPath,
        '--tracks', 'S',
        '--sources', 'fundamentals',
        '--from', '2025-01-01',
        '--to', '2025-09-01',
        '--resume',
        '--delay-ms', '0',
      ],
      {},
      new Date('2025-09-02T09:00:00+09:00'),
    );
    await runAlphaWarehouseCollection({
      config: cfg,
      transport,
      now: () => new Date('2025-09-02T09:00:00+09:00'),
      log: () => {},
      skipKisFlock: true,
      resolveSecretsFn: async () => ({ kisCredentials: null, openDartApiKey: 'test-key', extraSecrets: [] }),
    });

    // 000660(00164779)은 완전 충족이므로 스킵, 005930(00126380)만 호출되고 11012 1회 ECONNRESET 후 재시도 성공
    assert.ok(shareCalledCorps.every((entry) => entry.startsWith('00126380:')));
    assert.equal(shareCalledCorps.filter((entry) => entry === '00126380:11012').length, 2);

    const verify = new AlphaWarehouseStore({ dbPath, readOnly: true });
    try {
      const rows = verify.queryFundamentalsAsOf('005930', '2026-01-01');
      assert.equal(rows.length, 2);
      const q2 = rows.find((r) => r.fiscalPeriod === '2025Q2');
      assert.ok(q2 && q2.pbr !== null && Math.abs(q2.pbr - 2.0) < 1e-12);
      assert.ok(q2 && q2.per !== null && Math.abs(q2.per - 5.0) < 1e-12);
    } finally {
      verify.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
