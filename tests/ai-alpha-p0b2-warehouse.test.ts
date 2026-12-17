import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  parseCollectAlphaWarehouseCliArgs,
  resolveLatestCompletedKrxTradingDate,
  runAlphaWarehouseCollection,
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

test('PR-0B2 [m1 & m2]: isUnpopulatedZeroFixture 제거 · 15:30 KST 이후/주말/휴장일/수능일 세션 가드 · tickCount>0 필터 · 스풀 수거 계약', () => {
  // 1) m1: 프로덕션 소스코드에 테스트 픽스처 전용 분기(isUnpopulatedZeroFixture)가 존재하지 않음을 검증
  const prodSource = readFileSync(
    path.resolve(import.meta.dirname, '..', 'server', 'microstructure-aggregator.ts'),
    'utf8',
  );
  assert.equal(prodSource.includes('isUnpopulatedZeroFixture'), false);

  // 실제 '0' 체결강도(cntgVol='0', ccldDvsn='0' 동반 포함)는 왜곡 없이 0으로 파싱되고 빈 문자열만 null로 파싱됨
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

  // 스풀 내보내기/읽기 계약 검증
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-p0b2-spool-'));
  try {
    assert.throws(
      () => resolveMicrostructureSpoolPath({ spoolPath: path.join(tmpDir, 'workspace.sqlite') }),
      /SQLite DB 파일/,
    );
    const spoolPath = path.join(tmpDir, 'microstructure-daily-spool.json');
    const exp = exportMicrostructureSpoolSnapshot({
      aggregator: agg,
      spoolPath,
      drain: true,
      nowIso: '2026-11-16T07:00:00.000Z',
    });
    assert.equal(exp.exportedCount, 1);
    assert.equal(exp.totalSpooledCount, 1);
    assert.equal(agg.getDailySummaries('2026-11-16', { includeZeroTick: true }).length, 0);

    const loaded = readMicrostructureSpoolSnapshot({ spoolPath });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.code, '005930');
    assert.equal(loaded[0]?.tickCount, 1);
  } finally {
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

    // 2) pit_macro_daily: DGS10 T+2 영업일 지연 및 SP500/DEXKOUS T+1 지연 검증
    // 2026-11-13(금), 2026-11-16(월, T-2), 2026-11-17(화, T-1), 2026-11-18(수, T)
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-13'), '2026-11-17'); // 금 + 2영업일 = 화
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-16'), '2026-11-18'); // 월 + 2영업일 = 수
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17'), '2026-11-19'); // 화 + 2영업일 = 목
    // 명시적으로 너무 이른 availableDate('2026-11-17')를 주입해도 최소 T+2('2026-11-19')로 강제 승격, 더 보수적인 날짜는 보존
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17', '2026-11-17'), '2026-11-19');
    assert.equal(normalizeMacroAvailableDate('DGS10', '2026-11-17', '2026-11-23'), '2026-11-23');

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
    ]);

    // 월요일(2026-11-16) 아침 조회 시 금요일(2026-11-13) DGS10은 아직 미공표(화요일 이용 가능) -> 빈 배열
    assert.deepEqual(store.queryMacroAsOf('DGS10', '2026-11-16'), []);

    // 수요일(T = 2026-11-18) 조회 시 DGS10은 T-2(2026-11-16)까지만 반환되고 T-1(2026-11-17)·T(2026-11-18)는 제외됨
    const dgsAtWed = store.queryMacroAsOf('DGS10', '2026-11-18');
    assert.deepEqual(
      dgsAtWed.map((r) => r.date),
      ['2026-11-13', '2026-11-16'],
    );

    // 수요일(T = 2026-11-18) 조회 시 SP500 및 DEXKOUS는 T-1(2026-11-17)까지만 반환되고 당일 T(2026-11-18)는 제외됨
    const spxAtWed = store.queryMacroAsOf('SP500', '2026-11-18');
    assert.deepEqual(
      spxAtWed.map((r) => r.date),
      ['2026-11-17'],
    );
    const fxAtWed = store.queryMacroAsOf('DEXKOUS', '2026-11-18');
    assert.deepEqual(
      fxAtWed.map((r) => r.date),
      ['2026-11-17'],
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
