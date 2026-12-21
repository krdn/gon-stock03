import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import {
  CBOE_VIX_CSV_PATH,
  CBOE_VIX_FIXED_ORIGIN,
  EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD,
  FED_H15_CSV_PATH,
  FED_H15_FIXED_ORIGIN,
  FRED_API_FIXED_ORIGIN,
  FRED_API_OBSERVATIONS_PATH,
  FRED_FIXED_CSV_PATH,
  FRED_FIXED_ORIGIN,
  MACRO_CACHE_TTL_MS,
  MACRO_QUERY_TIMEOUT_MS,
  MACRO_SERIES_CBOE_MAX_BYTES,
  MACRO_SERIES_JSON_MAX_BYTES,
  MACRO_SERIES_MAX_BYTES,
  MACRO_SERIES_TIMEOUT_MS,
  MACRO_STALE_FALLBACK_TTL_MS,
  MAX_MACRO_CACHE_ENTRIES,
  MacroHistoryService,
  buildFixedCboeVixCsvUrl,
  buildFixedFedH15Dgs10CsvUrl,
  buildFixedFredApiUrl,
  buildFixedFredCsvUrl,
  clampMacroBucketFromYmd,
  parseCboeVixCsv,
  parseFedH15Dgs10Csv,
  parseFredCsv,
  parseFredJsonObservations,
  resolveMacroBucketPlan,
} from '../server/macro-history.ts';
import { Store } from '../server/store.ts';
import {
  ALLOWED_MACRO_SERIES,
  MIN_MACRO_SERIES_FROM_YMD,
  MacroQueryValidationError,
  macroSeriesResponseSchema,
  parseMacroSeriesSearchParams,
  type MacroSeriesId,
} from '../shared/macro-history.ts';
import { startTestServer } from './test-server.ts';

/** 스냅샷 픽스처: 실제 FRED CSV 형식(BOM, 결측 '.', 레거시 DATE 헤더 포함). */
const FRED_CSV_FIXTURES: Readonly<Record<MacroSeriesId, string>> = {
  SP500: [
    '\uFEFFobservation_date,SP500',
    '2025-12-29,5970.84',
    '2025-12-30,5906.94',
    '2025-12-31,5881.63',
    '2026-01-01,.',
    '2026-01-02,5942.47',
    '2026-01-05,5975.38',
    '2026-11-30,7150.25',
  ].join('\r\n'),
  NASDAQCOM: [
    'observation_date,NASDAQCOM',
    '2025-12-30,19486.78',
    '2025-12-31,19310.79',
    '2026-01-01,.',
    '2026-01-02,19621.68',
    '2026-11-30,23910.12',
  ].join('\n'),
  VIXCLS: [
    'observation_date,VIXCLS',
    '2025-12-30,17.40',
    '2025-12-31,17.35',
    '2026-01-02,16.12',
    '2026-11-30,14.85',
  ].join('\n'),
  DGS10: [
    'DATE,DGS10',
    '2025-12-29,4.55',
    '2025-12-30,4.54',
    '2025-12-31,4.58',
    '2026-01-01,.',
    '2026-01-02,4.60',
    '2026-11-30,4.22',
  ].join('\n'),
};

const CBOE_VIX_CSV_FIXTURE = [
  'DATE,OPEN,HIGH,LOW,CLOSE',
  '12/30/2025,17.100000,17.900000,16.800000,17.400000',
  '12/31/2025,17.400000,17.600000,17.000000,17.350000',
  '01/02/2026,16.500000,16.900000,15.800000,16.120000',
  '11/30/2026,15.200000,15.500000,14.600000,14.850000',
].join('\n');

const FED_H15_DGS10_CSV_FIXTURE = [
  '"Series Description","Market yield on U.S. Treasury securities at 1-month constant maturity","Market yield on U.S. Treasury securities at 10-year constant maturity","Market yield on U.S. Treasury securities at 30-year constant maturity"',
  '"Unit:","Percent:_Per_Year","Percent:_Per_Year","Percent:_Per_Year"',
  '"Multiplier:","1","1","1"',
  '"Currency:","NA","NA","NA"',
  '"Unique Identifier: ","H15/H15/RIFLGFCM01_N.B","H15/H15/RIFLGFCY10_N.B","H15/H15/RIFLGFCY30_N.B"',
  '"Time Period","RIFLGFCM01_N.B","RIFLGFCY10_N.B","RIFLGFCY30_N.B"',
  '2025-12-29,4.30,4.55,4.80',
  '2025-12-30,4.29,4.54,4.79',
  '2025-12-31,4.31,4.58,4.82',
  '2026-01-01,ND,ND,ND',
  '2026-01-02,4.33,4.60,4.84',
  '2026-11-30,4.20,4.22,4.50',
].join('\n');

function makeFredResponse(
  seriesId: MacroSeriesId,
  bodyText: string,
  init: {
    status?: number;
    contentType?: string;
    url?: string;
    headers?: Record<string, string>;
  } = {},
): Response {
  const res = new Response(bodyText, {
    status: init.status ?? 200,
    headers: {
      'content-type': init.contentType ?? 'application/csv; charset=utf-8',
      ...init.headers,
    },
  });
  Object.defineProperty(res, 'url', {
    value:
      init.url ??
      `${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}?id=${seriesId}&cosd=2016-11-26`,
  });
  return res;
}

function makeOriginResponse(
  url: string,
  bodyText: string,
  init: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): Response {
  const res = new Response(bodyText, {
    status: init.status ?? 200,
    headers: {
      'content-type': init.contentType ?? 'text/csv; charset=utf-8',
      ...init.headers,
    },
  });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

function makeKeylessOfficialResponse(input: string): { id: MacroSeriesId; response: Response } {
  const parsed = new URL(input);
  if (parsed.origin === CBOE_VIX_FIXED_ORIGIN && parsed.pathname === CBOE_VIX_CSV_PATH) {
    return { id: 'VIXCLS', response: makeOriginResponse(input, CBOE_VIX_CSV_FIXTURE) };
  }
  if (parsed.origin === FED_H15_FIXED_ORIGIN && parsed.pathname === FED_H15_CSV_PATH) {
    return { id: 'DGS10', response: makeOriginResponse(input, FED_H15_DGS10_CSV_FIXTURE) };
  }
  assert.equal(parsed.origin, FRED_FIXED_ORIGIN);
  assert.equal(parsed.pathname, FRED_FIXED_CSV_PATH);
  const id = parsed.searchParams.get('id') as MacroSeriesId;
  return { id, response: makeFredResponse(id, FRED_CSV_FIXTURES[id], { url: input }) };
}

test('FRED 브리지 기본 보안 상수 및 CSV 스냅샷 파싱(observation_date / DATE 양쪽 헤더·결측 필터·무효일 제외) 검증', () => {
  assert.deepEqual(ALLOWED_MACRO_SERIES, ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10']);
  assert.equal(MACRO_SERIES_TIMEOUT_MS, 8_000);
  assert.equal(MACRO_SERIES_MAX_BYTES, 512 * 1024);
  assert.equal(MACRO_CACHE_TTL_MS, 15 * 60 * 1000);

  const spxRows = parseFredCsv(FRED_CSV_FIXTURES.SP500, 'SP500', '20261209');
  assert.deepEqual(spxRows, [
    { date: '20251229', value: 5970.84 },
    { date: '20251230', value: 5906.94 },
    { date: '20251231', value: 5881.63 },
    { date: '20260102', value: 5942.47 },
    { date: '20260105', value: 5975.38 },
    { date: '20261130', value: 7150.25 },
  ]);

  // 레거시 DATE,DGS10 헤더 허용 확인
  const dgsRows = parseFredCsv(FRED_CSV_FIXTURES.DGS10, 'DGS10', '20261209');
  assert.equal(dgsRows.length, 5);
  assert.deepEqual(dgsRows[0], { date: '20251229', value: 4.55 });
  assert.deepEqual(dgsRows[4], { date: '20261130', value: 4.22 });

  // 무효 달력일(2026-02-30), 미래일(> maxAllowedYmd), 공백 값, 중복 날짜 마지막 보존 검증
  const dirtyCsv = [
    'observation_date,VIXCLS',
    '2026-02-30,19.5',
    '2026-03-02,18.1',
    '2026-03-02,18.4',
    '2026-03-03,   ',
    '2026-03-04,NaN',
    '2026-12-25,15.2',
  ].join('\n');
  assert.deepEqual(parseFredCsv(dirtyCsv, 'VIXCLS', '20261209'), [
    { date: '20260302', value: 18.4 },
  ]);

  // 타 시리즈 헤더, HTML 본문, 유효 행 0건은 모두 안전 예외 발생
  assert.throws(() => parseFredCsv('observation_date,DEXKOUS\n2026-01-02,1450', 'SP500', '20261209'));
  assert.throws(() => parseFredCsv('<!DOCTYPE html><html>error</html>', 'SP500', '20261209'));
  assert.throws(() => parseFredCsv('observation_date,SP500\n2026-01-01,.\n', 'SP500', '20261209'));
});

test('쿼리 입력 검증: 비실재 달력일·1900년 이전 하한 미만·역전 구간·3,660일 초과·미래일(오늘+1일 초과)·미허용 시리즈/임의 파라미터 주입을 거부한다', () => {
  const serverToday = '20261209';
  assert.equal(MIN_MACRO_SERIES_FROM_YMD, '19000101');

  const valid = parseMacroSeriesSearchParams(
    new URLSearchParams('from=20250515&to=20261210&series=SP500,DGS10'),
    serverToday,
  );
  assert.deepEqual(valid, {
    from: '20250515',
    to: '20261210',
    series: ['SP500', 'DGS10'],
  });

  // 하한 경계값(19000101)은 정상 허용
  const minBoundary = parseMacroSeriesSearchParams(
    new URLSearchParams('from=19000101&to=19001231&series=SP500'),
    serverToday,
  );
  assert.deepEqual(minBoundary, {
    from: '19000101',
    to: '19001231',
    series: ['SP500'],
  });

  const invalidQueries = [
    '',
    'from=20260101',
    'from=18991231&to=19000105', // from < 19000101
    'from=18000101&to=18001231', // from, to 모두 < 19000101
    'from=18991231&to=18991231', // 하한 직전 단일일
    'from=20260230&to=20260305', // 존재하지 않는 달력일
    'from=20260501&to=20260430', // from > to
    'from=20161201&to=20261210', // 3,662일 (> 3,660일)
    'from=20260101&to=20261211', // 서버 오늘(20261209) + 1일(20261210) 초과
    'from=20260101&to=20261130&series=DEXKOUS', // 화이트리스트 외 시리즈
    'from=20260101&to=20261130&series=SP500,', // 빈 시리즈 토큰
    'from=20260101&to=20261130&url=https://evil.test/x.csv', // 임의 URL 파라미터 주입
    'from=20260101&from=20260102&to=20261130', // 중복 from
  ];

  for (const qs of invalidQueries) {
    assert.throws(
      () => parseMacroSeriesSearchParams(new URLSearchParams(qs), serverToday),
      err => err instanceof MacroQueryValidationError && !err.message.includes('fred.stlouisfed.org'),
      `Expected query "${qs}" to be rejected with MacroQueryValidationError`,
    );
  }
});

test('1900년 이전 하한 이중 가드: service.query 거부 및 내부 버킷 시작일 하한(19000101) 클램프가 캐시·single-flight 우회를 차단한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');
  let transportCalls = 0;

  // 1) 내부 버킷 하한 클램프 함수 및 URL 빌더 검증
  assert.equal(clampMacroBucketFromYmd('18000101'), '19000101');
  assert.equal(clampMacroBucketFromYmd('18991231'), '19000101');
  assert.equal(clampMacroBucketFromYmd('19000101'), '19000101');
  assert.equal(clampMacroBucketFromYmd('20250101'), '20250101');

  assert.deepEqual(resolveMacroBucketPlan('18500101', '20261209'), {
    bucketKind: 'extended',
    desiredBucketFromYmd: '19000101',
    effectiveRequiredFromYmd: '19000101',
  });
  // 서버 오늘 일자가 1900년 초반인 가상 경계에서도 defaultBucketFromYmd가 19000101 미만으로 내려가지 않음
  assert.deepEqual(resolveMacroBucketPlan('19010101', '19050101'), {
    bucketKind: 'default',
    desiredBucketFromYmd: '19000101',
    effectiveRequiredFromYmd: '19010101',
  });
  assert.equal(
    buildFixedFredCsvUrl('SP500', '18500101'),
    `${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}?id=SP500&cosd=1900-01-01`,
  );

  // 2) MacroHistoryService.query 직접 호출 시에도 from/to < 19000101은 외부 호출 0회로 즉시 MacroQueryValidationError 거부
  const service = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async input => {
      transportCalls += 1;
      const id = new URL(String(input)).searchParams.get('id') as MacroSeriesId;
      return makeFredResponse(id, FRED_CSV_FIXTURES[id]);
    },
  });

  await assert.rejects(
    () =>
      service.query({
        from: '18991231',
        to: '19000105',
        series: ['SP500'],
      }),
    err => err instanceof MacroQueryValidationError && err.status === 400,
  );
  await assert.rejects(
    () =>
      service.query({
        from: '18000101',
        to: '18001231',
        series: ['SP500'],
      }),
    err => err instanceof MacroQueryValidationError && err.status === 400,
  );
  assert.equal(transportCalls, 0);

  // 3) 하한 경계값(19000101) 요청은 확장 버킷(19000101)으로 수집 후 즉시 캐시 적중되어 재호출 시 외부 fetch 0회
  const first = await service.query({
    from: '19000101',
    to: '19050101',
    series: ['SP500'],
  });
  assert.equal(first.series.SP500?.ok, true);
  assert.equal(first.series.SP500?.cached, false);
  assert.equal(transportCalls, 1);

  const second = await service.query({
    from: '19000101',
    to: '19020101',
    series: ['SP500'],
  });
  assert.equal(second.series.SP500?.ok, true);
  assert.equal(second.series.SP500?.cached, true);
  assert.equal(transportCalls, 1);
});

test('네트워크 보안 가드: redirect=error, 응답 origin 재검증, text/html 차단, 512KiB 스트리밍 즉시 중단, 타임아웃을 검증한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');

  // 1) redirect: 'error' 전달 확인 및 302 / 타 origin 응답 거부
  let observedRedirectMode: RequestRedirect | undefined;
  const evilOriginService = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async (_input, init) => {
      observedRedirectMode = init?.redirect;
      return makeFredResponse('SP500', FRED_CSV_FIXTURES.SP500, {
        url: 'https://evil.example.com/graph/fredgraph.csv?id=SP500',
      });
    },
  });

  const evilRes = await evilOriginService.query({
    from: '20260101',
    to: '20261130',
    series: ['SP500'],
  });
  assert.equal(observedRedirectMode, 'error');
  assert.equal(evilRes.series.SP500?.ok, false);
  assert.equal(evilRes.series.SP500?.observations.length, 0);
  assert.ok(!JSON.stringify(evilRes).includes('evil.example.com'));
  assert.ok(!JSON.stringify(evilRes).includes('fred.stlouisfed.org'));
  assert.equal(evilOriginService.cacheSize(), 0);

  // 2) HTTP 302 Location 헤더 응답 거부
  const redirect302Service = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async () =>
      makeFredResponse('SP500', FRED_CSV_FIXTURES.SP500, {
        status: 302,
        headers: { location: 'https://evil.example.com/trap.csv' },
      }),
  });
  const redirRes = await redirect302Service.query({
    from: '20260101',
    to: '20261130',
    series: ['SP500'],
  });
  assert.equal(redirRes.series.SP500?.ok, false);
  assert.equal(redirect302Service.cacheSize(), 0);

  // 3) Content-Type: text/html 즉시 거부
  const htmlService = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async () =>
      makeFredResponse('VIXCLS', '<html><body>Maintenance</body></html>', {
        contentType: 'text/html; charset=utf-8',
      }),
  });
  const htmlRes = await htmlService.query({
    from: '20260101',
    to: '20261130',
    series: ['VIXCLS'],
  });
  assert.equal(htmlRes.series.VIXCLS?.ok, false);
  assert.equal(htmlService.cacheSize(), 0);

  // 4) Content-Length 위조(100B) 상태에서도 20MiB(100청크) 스트림 중 누적 바이트가 512KiB를 초과하는 즉시 스트림을 취소하고 중단
  let streamCancelled = false;
  let chunkIndex = 0;
  const bigChunk = new Uint8Array(200 * 1024).fill(65); // 200 KiB × 3 = 600 KiB > 512 KiB

  const oversizeService = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async () => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            chunkIndex += 1;
            if (chunkIndex <= 100) {
              controller.enqueue(bigChunk);
            } else {
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const res = new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'content-length': '100', // 거짓 작은 Content-Length
        },
      });
      Object.defineProperty(res, 'url', {
        value: `${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}?id=SP500&cosd=2016-11-26`,
      });
      return res;
    },
  });

  const overRes = await oversizeService.query({
    from: '20260101',
    to: '20261130',
    series: ['SP500'],
  });
  assert.equal(overRes.series.SP500?.ok, false);
  assert.match(overRes.series.SP500?.error ?? '', /512KiB/);
  assert.equal(streamCancelled, true);
  assert.equal(chunkIndex, 3); // 100청크 중 정확히 3번째 청크(600KiB > 512KiB) 직후 중단!
  assert.equal(oversizeService.cacheSize(), 0);

  // 5) 타임아웃(AbortSignal 무시 멈춤 transport 포함) 즉시 차단
  let signalAborted = false;
  const timeoutService = new MacroHistoryService({
    now: () => fixedNowMs,
    timeoutMs: 45,
    transport: (_url, init) =>
      new Promise<Response>(() => {
        init?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
      }),
  });
  const timeoutRes = await timeoutService.query({
    from: '20260101',
    to: '20261130',
    series: ['DGS10'],
  });
  assert.equal(timeoutRes.series.DGS10?.ok, false);
  assert.match(timeoutRes.series.DGS10?.error ?? '', /시간이 초과/);
  assert.equal(signalAborted, true);
  assert.equal(timeoutService.cacheSize(), 0);
});

test('single-flight 스탬피드 차단(동시 100건 서로 다른 구간 -> 시리즈당 fetch 1회), 15분 TTL 슬라이싱, 실패 비캐시 즉시 복구 및 캐시 상한 검증', async () => {
  let clockMs = Date.parse('2026-12-09T04:00:00Z');
  const fetchCounts: Record<MacroSeriesId, number> = {
    SP500: 0,
    NASDAQCOM: 0,
    VIXCLS: 0,
    DGS10: 0,
  };
  let failVix = false;
  let emptyDgs = false;

  const service = new MacroHistoryService({
    now: () => clockMs,
    staleTtlMs: 0,
    retryDelaysMs: [],
    stLouisFedSpacingMs: 0,
    transport: async input => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      let id: MacroSeriesId;
      if (parsed.origin === CBOE_VIX_FIXED_ORIGIN && parsed.pathname === CBOE_VIX_CSV_PATH) {
        id = 'VIXCLS';
      } else if (parsed.origin === FED_H15_FIXED_ORIGIN && parsed.pathname === FED_H15_CSV_PATH) {
        id = 'DGS10';
      } else {
        assert.equal(parsed.origin, FRED_FIXED_ORIGIN);
        assert.equal(parsed.pathname, FRED_FIXED_CSV_PATH);
        id = parsed.searchParams.get('id') as MacroSeriesId;
      }
      fetchCounts[id] += 1;

      // 동시 100건이 모두 인플라이트에서 만나도록 짧은 비동기 틱 지연
      await new Promise(resolve => setTimeout(resolve, 15));

      if (id === 'VIXCLS' && failVix) {
        return makeOriginResponse(urlStr, 'upstream error', { status: 503 });
      }
      if (id === 'DGS10' && emptyDgs) {
        return makeOriginResponse(
          urlStr,
          '"Time Period","RIFLGFCY10_N.B"\n2026-01-01,ND\n',
        );
      }
      return makeKeylessOfficialResponse(urlStr).response;
    },
  });

  // 1) 서로 다른 (from, to) 조합 100건 동시 요청 -> 4시리즈 각각 외부 fetch 정확히 1회!
  const concurrentQueries = Array.from({ length: 100 }, (_, idx) => {
    const from = idx % 2 === 0 ? '20260101' : '20251229';
    const to = idx % 3 === 0 ? '20260105' : '20261130';
    return service.query({
      from,
      to,
      series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
    });
  });

  const results = await Promise.all(concurrentQueries);
  assert.deepEqual(fetchCounts, {
    SP500: 1,
    NASDAQCOM: 1,
    VIXCLS: 1,
    DGS10: 1,
  });

  // 슬라이싱 정합성 및 캐시 오염 방지(반환 배열 변이 시 원본 불변) 검증
  const firstNarrow = results[0]; // from=20260101, to=20260105
  assert.deepEqual(
    firstNarrow.series.SP500?.observations.map(o => o.date),
    ['20260102', '20260105'],
  );
  firstNarrow.series.SP500!.observations.push({ date: '20990101', value: 99999 });

  // 14분 경과 (< 15분 TTL): 외부 호출 0회 추가 + 이전 호출자의 배열 변이에 오염되지 않음
  clockMs += 14 * 60 * 1000;
  const cachedHit = await service.query({
    from: '20251230',
    to: '20260102',
    series: ['SP500'],
  });
  assert.equal(fetchCounts.SP500, 1);
  assert.equal(cachedHit.series.SP500?.cached, true);
  assert.deepEqual(
    cachedHit.series.SP500?.observations.map(o => o.date),
    ['20251230', '20251231', '20260102'],
  );

  // 2) TTL 만료(16분 경과) 후 부분 장애(VIX 503, DGS10 유효 0행) 발생 -> 비캐시 확인 및 즉시 복구 검증
  clockMs += 2 * 60 * 1000;
  failVix = true;
  emptyDgs = true;
  const partialRes = await service.query({
    from: '20260101',
    to: '20261130',
    series: ['SP500', 'VIXCLS', 'DGS10'],
  });
  assert.equal(partialRes.series.SP500?.ok, true);
  assert.equal(partialRes.series.VIXCLS?.ok, false);
  assert.equal(partialRes.series.DGS10?.ok, false);

  // 장애 해제 직후(1초 뒤) 재요청하면 VIXCLS·DGS10은 실패가 캐시되지 않았으므로 즉시 정상 복구되고, SP500은 캐시 재사용!
  clockMs += 1_000;
  failVix = false;
  emptyDgs = false;
  const recoveredRes = await service.query({
    from: '20260101',
    to: '20261130',
    series: ['SP500', 'VIXCLS', 'DGS10'],
  });
  assert.equal(recoveredRes.series.SP500?.ok, true);
  assert.equal(recoveredRes.series.SP500?.cached, true);
  assert.equal(fetchCounts.SP500, 2); // 만료 시 1회만 추가됨
  assert.equal(recoveredRes.series.VIXCLS?.ok, true);
  assert.equal(recoveredRes.series.VIXCLS?.cached, false);
  assert.equal(recoveredRes.series.DGS10?.ok, true);
  assert.equal(recoveredRes.series.DGS10?.cached, false);

  // 3) 기본 버킷보다 과거인 extended 버킷 동시 스탬피드(서로 다른 과거 from 20건)도 단일 고정 시작일(1900-01-01)로 합류되어 시리즈당 정확히 1회만 fetch!
  const beforeExtCounts = { ...fetchCounts };
  const observedExtendedCosd = new Set<string>();
  const extService = new MacroHistoryService({
    now: () => clockMs,
    staleTtlMs: 0,
    retryDelaysMs: [],
    stLouisFedSpacingMs: 0,
    transport: async input => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      const { id, response } = makeKeylessOfficialResponse(urlStr);
      if (parsed.origin === FRED_FIXED_ORIGIN) {
        observedExtendedCosd.add(parsed.searchParams.get('cosd') ?? '');
      } else if (parsed.origin === FED_H15_FIXED_ORIGIN) {
        assert.equal(parsed.searchParams.get('lastobs'), '');
      }
      fetchCounts[id] += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      return response;
    },
  });

  const concurrentExtended = Array.from({ length: 20 }, (_, idx) => {
    const year = 1995 + idx; // 19950101 ~ 20140101 (모두 오늘 - 3665일보다 과거 & 서로 다른 from)
    return extService.query({
      from: `${year}0101`,
      to: `${year + 2}1231`,
      series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
    });
  });
  await Promise.all(concurrentExtended);

  assert.equal(EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD, '19000101');
  assert.deepEqual([...observedExtendedCosd], ['1900-01-01']);
  assert.equal(fetchCounts.SP500 - beforeExtCounts.SP500, 1);
  assert.equal(fetchCounts.NASDAQCOM - beforeExtCounts.NASDAQCOM, 1);
  assert.equal(fetchCounts.VIXCLS - beforeExtCounts.VIXCLS, 1);
  assert.equal(fetchCounts.DGS10 - beforeExtCounts.DGS10, 1);

  // 순차로 더 과거의 from(19750101)을 요청해도 단일 확장 버킷 캐시(19000101)에 히트해 추가 fetch 0회!
  const deeperPast = await extService.query({
    from: '19750101',
    to: '19800101',
    series: ['SP500', 'DGS10'],
  });
  assert.equal(deeperPast.series.SP500?.cached, true);
  assert.equal(deeperPast.series.DGS10?.cached, true);
  assert.equal(fetchCounts.SP500 - beforeExtCounts.SP500, 1);
  assert.equal(fetchCounts.DGS10 - beforeExtCounts.DGS10, 1);
  assert.ok(extService.cacheSize() <= MAX_MACRO_CACHE_ENTRIES);
});

test('server/http.ts GET /api/data/macro-series 라우트가 기존 /api/data/* 미들웨어·보안 헤더·에러 처리 체인과 100% 일치한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const macroService = new MacroHistoryService({
    now: () => fixedNowMs,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: async input => makeKeylessOfficialResponse(String(input)).response,
  });

  const server = makeServer(
    store,
    kis,
    [0],
    undefined,
    { now: () => fixedNowMs },
    undefined,
    undefined,
    undefined,
    undefined,
    macroService,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('port missing');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1) 정상 GET 200 + 보안 헤더 체인 + 스키마 일치
    const okRes = await fetch(`${baseUrl}/api/data/macro-series?from=20251229&to=20261130`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(okRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const okBody = macroSeriesResponseSchema.parse(await okRes.json());
    assert.equal(okBody.series.SP500?.ok, true);
    assert.equal(okBody.series.DGS10?.ok, true);

    // 2) 잘못된 쿼리 -> HTTP 400 (업스트림 URL/스택 미노출)
    for (const bad of [
      '',
      '?from=18991231&to=19000105',
      '?from=18000101&to=18001231',
      '?from=20260230&to=20260301',
      '?from=20260101&&to=20261130',
      '?from=20260101&to=20261225',
      '?from=20260101&to=20261130&series=EVIL',
      '?from=20260101&to=20261130&url=https://evil.test',
    ]) {
      const badRes = await fetch(`${baseUrl}/api/data/macro-series${bad}`);
      assert.equal(badRes.status, 400, `Expected 400 for query "${bad}"`);
      const text = await badRes.text();
      assert.ok(!text.includes('fred.stlouisfed.org'));
      assert.ok(!text.includes('at '));
    }

    // 3) POST 등 비-GET 메서드 -> HTTP 405
    const postRes = await fetch(`${baseUrl}/api/data/macro-series?from=20260101&to=20261130`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
      body: '{}',
    });
    assert.equal(postRes.status, 405);

    // 4) 외부 Origin 및 DNS 리바인딩 Host -> HTTP 403 (기존 startTestServer 체인과 동일)
    const crossOrigin = await fetch(
      `${baseUrl}/api/data/macro-series?from=20260101&to=20261130`,
      { headers: { Origin: 'https://evil.test' } },
    );
    assert.equal(crossOrigin.status, 403);

    const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        `${baseUrl}/api/data/macro-series?from=20260101&to=20261130`,
        { method: 'GET', headers: { Host: `evil.test:${addr.port}` } },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    store.close();
  }

  // 기본 startTestServer 헬퍼와도 무충돌 기동 확인
  const store2 = new Store(':memory:');
  const srv2 = await startTestServer(store2, kis);
  try {
    const r = await fetch(`${srv2.url}/api/data/macro-series?from=20990101&to=20990102`);
    assert.equal(r.status, 400);
  } finally {
    await srv2.close();
    store2.close();
  }

  // 예기치 못한 비검증 내부 예외는 HTTP 400이 아닌 일반화된 HTTP 500으로 분리 반환(URL/스택 미노출)
  const store3 = new Store(':memory:');
  const crashingMacroService = {
    queryFromSearchParams: async () => {
      throw new Error('unexpected internal crash https://fred.stlouisfed.org/secret');
    },
    close: () => {},
  } as unknown as MacroHistoryService;
  const server3 = makeServer(
    store3,
    kis,
    [0],
    undefined,
    { now: () => fixedNowMs },
    undefined,
    undefined,
    undefined,
    undefined,
    crashingMacroService,
  );
  server3.listen(0, '127.0.0.1');
  await once(server3, 'listening');
  const addr3 = server3.address();
  if (!addr3 || typeof addr3 === 'string') throw new Error('port missing');
  try {
    const res500 = await fetch(
      `http://127.0.0.1:${addr3.port}/api/data/macro-series?from=20260101&to=20261130`,
    );
    assert.equal(res500.status, 500);
    const errText = await res500.text();
    assert.ok(!errText.includes('fred.stlouisfed.org'));
    assert.ok(!errText.includes('unexpected internal crash'));
  } finally {
    server3.closeAllConnections();
    server3.close();
    await once(server3, 'close');
    store3.close();
  }
});

test('공식 FRED JSON API(FRED_API_KEY 설정 시): 정상 파싱·Origin/Content-Type/2MiB 가드·시크릿 무유출·장애 시 공식 폴백을 검증한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');
  const fakeKey = 'SYNTH_FRED_SECRET_KEY_9876543210';

  // 1) URL 빌더 및 JSON 파서 단위 검증 ('.' 결측, 19000101 하한, 미래일 차단)
  const apiUrl = new URL(buildFixedFredApiUrl('SP500', '20260101', fakeKey));
  assert.equal(apiUrl.origin, FRED_API_FIXED_ORIGIN);
  assert.equal(apiUrl.pathname, FRED_API_OBSERVATIONS_PATH);
  assert.equal(apiUrl.searchParams.get('series_id'), 'SP500');
  assert.equal(apiUrl.searchParams.get('observation_start'), '2026-01-01');
  assert.equal(apiUrl.searchParams.get('file_type'), 'json');
  assert.equal(apiUrl.searchParams.get('api_key'), fakeKey);
  assert.equal(MACRO_SERIES_JSON_MAX_BYTES, 2 * 1024 * 1024);

  const parsedJson = parseFredJsonObservations(
    JSON.stringify({
      observations: [
        { date: '1899-12-31', value: '10.0' },
        { date: '2026-01-01', value: '.' },
        { date: '2026-02-30', value: '5900.0' },
        { date: '2026-01-02', value: '5942.47' },
        { date: '2026-12-11', value: '9999.99' },
      ],
    }),
    '20261210',
  );
  assert.deepEqual(parsedJson, [{ date: '20260102', value: 5942.47 }]);

  // 2) 정상 FRED JSON API 호출 -> 전 4종을 api.stlouisfed.org로 조회하며 응답에 키/URL 무유출
  const seenOrigins = new Set<string>();
  const apiService = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: fakeKey,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: async (input, init) => {
      assert.equal(init?.redirect, 'error');
      const parsed = new URL(String(input));
      seenOrigins.add(parsed.origin);
      assert.equal(parsed.origin, FRED_API_FIXED_ORIGIN);
      assert.equal(parsed.pathname, FRED_API_OBSERVATIONS_PATH);
      assert.equal(parsed.searchParams.get('api_key'), fakeKey);
      const sid = parsed.searchParams.get('series_id') as MacroSeriesId;
      const body = JSON.stringify({
        observations: [
          { date: '2026-01-01', value: '.' },
          { date: '2026-01-02', value: sid === 'DGS10' ? '4.60' : '5942.47' },
        ],
      });
      return makeOriginResponse(String(input), body, {
        contentType: 'application/json; charset=UTF-8',
      });
    },
  });

  const okRes = await apiService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
  });
  assert.deepEqual([...seenOrigins], [FRED_API_FIXED_ORIGIN]);
  for (const sid of ALLOWED_MACRO_SERIES) {
    assert.equal(okRes.series[sid]?.ok, true);
    assert.equal(okRes.series[sid]?.observations.length, 1);
  }
  assert.ok(!JSON.stringify(okRes).includes(fakeKey));
  assert.ok(!JSON.stringify(okRes).includes('api_key'));

  // 3) FRED JSON API 실패(403/500/HTML/비정상 Origin) 시:
  //    - VIXCLS -> CBOE 공식 CSV, DGS10 -> 연준 H.15 공식 CSV, SP500 -> fredgraph.csv 공식 폴백 성공
  //    - 모두 실패해도 응답/에러 메시지에 FRED_API_KEY 및 URL 절대 미포함
  const fallbackTargets: string[] = [];
  const fallbackService = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: fakeKey,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: async input => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      fallbackTargets.push(`${parsed.origin}${parsed.pathname}`);
      if (parsed.origin === FRED_API_FIXED_ORIGIN) {
        return makeOriginResponse(urlStr, `Bad key ${fakeKey}`, {
          status: 429,
          contentType: 'application/json',
        });
      }
      if (parsed.origin === FRED_FIXED_ORIGIN && parsed.searchParams.get('id') === 'NASDAQCOM') {
        throw new Error(`network failure at ${urlStr}`);
      }
      return makeKeylessOfficialResponse(urlStr).response;
    },
  });

  const fbRes = await fallbackService.query({
    from: '20251229',
    to: '20261130',
    series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
  });
  assert.equal(fbRes.series.SP500?.ok, true);
  assert.equal(fbRes.series.VIXCLS?.ok, true);
  assert.equal(fbRes.series.DGS10?.ok, true);
  assert.equal(fbRes.series.NASDAQCOM?.ok, false);
  assert.ok(fallbackTargets.includes(`${CBOE_VIX_FIXED_ORIGIN}${CBOE_VIX_CSV_PATH}`));
  assert.ok(fallbackTargets.includes(`${FED_H15_FIXED_ORIGIN}${FED_H15_CSV_PATH}`));
  assert.ok(fallbackTargets.includes(`${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}`));
  const serializedFb = JSON.stringify(fbRes);
  assert.ok(!serializedFb.includes(fakeKey));
  assert.ok(!serializedFb.includes('api_key'));
  assert.ok(!serializedFb.includes('api.stlouisfed.org'));

  // 4) FRED JSON API의 Content-Type(text/html) 및 jsonMaxBytes 초과 차단 검증
  const badCtService = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: fakeKey,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    jsonMaxBytes: 128,
    transport: async input => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      if (parsed.origin === FRED_API_FIXED_ORIGIN) {
        return makeOriginResponse(urlStr, JSON.stringify({ observations: [{ date: '2026-01-02', value: '1'.repeat(200) }] }), {
          contentType: 'application/json',
        });
      }
      return makeOriginResponse(urlStr, '<html>blocked</html>', {
        status: 403,
        contentType: 'text/html',
      });
    },
  });
  const capRes = await badCtService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(capRes.series.SP500?.ok, false);
  assert.match(capRes.series.SP500?.error ?? '', /허용 상한/);
  assert.ok(!JSON.stringify(capRes).includes(fakeKey));
});

test('무인증 공식 폴백(CBOE VIX CSV · 연준 H.15 DDP CSV): 파싱·ND/결측 필터·1900 하한·Origin/리다이렉트 보안 가드를 검증한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');
  assert.equal(MACRO_SERIES_CBOE_MAX_BYTES, 1024 * 1024);

  // 1) CBOE VIX CSV 파서 검증 (MM/DD/YYYY, 결측/ND/비숫자/19000101 미만/미래일 제거)
  assert.equal(buildFixedCboeVixCsvUrl(), `${CBOE_VIX_FIXED_ORIGIN}${CBOE_VIX_CSV_PATH}`);
  const vixParsed = parseCboeVixCsv(
    [
      '\uFEFFDATE,OPEN,HIGH,LOW,CLOSE',
      '12/31/1899,15.0,15.0,15.0,15.0',
      '02/30/2026,15.0,15.0,15.0,15.0',
      '01/02/2026,16.5,16.9,15.8,16.120000',
      '01/03/2026,16.5,16.9,15.8,ND',
      '12/15/2026,14.0,14.5,13.5,14.100000',
    ].join('\r\n'),
    '20261210',
  );
  assert.deepEqual(vixParsed, [{ date: '20260102', value: 16.12 }]);
  assert.throws(() => parseCboeVixCsv('<html>denied</html>', '20261210'));

  // 2) 연준 H.15 DDP CSV 파서 검증 (RIFLGFCY10_N.B 열 식별, ND/NA/빈 값/1900 미만/미래일 제거)
  const h15DefaultUrl = new URL(buildFixedFedH15Dgs10CsvUrl('default'));
  assert.equal(h15DefaultUrl.origin, FED_H15_FIXED_ORIGIN);
  assert.equal(h15DefaultUrl.pathname, FED_H15_CSV_PATH);
  assert.equal(h15DefaultUrl.searchParams.get('rel'), 'H15');
  assert.equal(h15DefaultUrl.searchParams.get('lastobs'), '3000');
  const h15ExtUrl = new URL(buildFixedFedH15Dgs10CsvUrl('extended'));
  assert.equal(h15ExtUrl.searchParams.get('lastobs'), '');

  const dgsParsed = parseFedH15Dgs10Csv(
    [
      '"Series Description","1M","10Y"',
      '"Time Period","RIFLGFCM01_N.B","RIFLGFCY10_N.B"',
      '1899-12-31,3.00,3.50',
      '2026-01-01,ND,ND',
      '2026-01-02,4.33,4.60',
      '2026-01-03,4.33,',
      '2026-12-15,4.30,4.99',
    ].join('\n'),
    '20261210',
  );
  assert.deepEqual(dgsParsed, [{ date: '20260102', value: 4.6 }]);
  assert.throws(() => parseFedH15Dgs10Csv('"Time Period","OTHER_COL"\n2026-01-02,4.60', '20261210'));

  // 3) CBOE/연준 H.15 Origin 변조 및 302 리다이렉트 거부 검증
  const evilFallbackService = new MacroHistoryService({
    now: () => fixedNowMs,
    transport: async (_input, init) => {
      assert.equal(init?.redirect, 'error');
      return makeOriginResponse(
        'https://evil.example.com/fake.csv',
        CBOE_VIX_CSV_FIXTURE,
      );
    },
  });
  const evilFallbackRes = await evilFallbackService.query({
    from: '20251229',
    to: '20261130',
    series: ['VIXCLS', 'DGS10'],
  });
  assert.equal(evilFallbackRes.series.VIXCLS?.ok, false);
  assert.equal(evilFallbackRes.series.DGS10?.ok, false);
  assert.match(evilFallbackRes.series.VIXCLS?.error ?? '', /출처 검증/);
  assert.match(evilFallbackRes.series.DGS10?.error ?? '', /출처 검증/);
  assert.equal(evilFallbackService.cacheSize(), 0);
});

test('*.stlouisfed.org 직렬화(최대 동시성 1) 및 fredgraph.csv 제한적 백오프 재시도(403->403->200 복구 · 비일시 오류 재시도 0회) 검증', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');

  // 1) FRED JSON API 전 4종 동시 요청 시 *.stlouisfed.org 최대 동시 실행 수가 엄격히 1이어야 한다
  let inFlightStLouis = 0;
  let maxConcurrentStLouis = 0;
  const recordedSleeps: number[] = [];

  const serialService = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: 'SYNTH_SERIAL_KEY',
    stLouisFedSpacingMs: 50,
    retryDelaysMs: [],
    sleep: async ms => {
      recordedSleeps.push(ms);
    },
    transport: async input => {
      inFlightStLouis += 1;
      maxConcurrentStLouis = Math.max(maxConcurrentStLouis, inFlightStLouis);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlightStLouis -= 1;
      return makeOriginResponse(
        String(input),
        JSON.stringify({ observations: [{ date: '2026-01-02', value: '5000.0' }] }),
        { contentType: 'application/json' },
      );
    },
  });

  const serialRes = await serialService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
  });
  assert.equal(maxConcurrentStLouis, 1);
  assert.deepEqual(recordedSleeps, [50, 50, 50]); // 첫 요청 제외 후속 3건 사이 간격
  for (const sid of ALLOWED_MACRO_SERIES) {
    assert.equal(serialRes.series[sid]?.ok, true);
  }

  // 2) fredgraph.csv 403 -> 403 -> 200 백오프 재시도 복구 검증 (주입 sleep으로 결정론 즉시 실행)
  let spxAttempts = 0;
  const retrySleeps: number[] = [];
  const retryService = new MacroHistoryService({
    now: () => fixedNowMs,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [250, 750],
    sleep: async ms => {
      retrySleeps.push(ms);
    },
    transport: async input => {
      spxAttempts += 1;
      if (spxAttempts < 3) {
        return makeFredResponse('SP500', '<HTML><TITLE>Access Denied</TITLE></HTML>', {
          status: 403,
          contentType: 'text/html',
          url: String(input),
        });
      }
      return makeFredResponse('SP500', FRED_CSV_FIXTURES.SP500, { url: String(input) });
    },
  });

  const retryRes = await retryService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(retryRes.series.SP500?.ok, true);
  assert.equal(spxAttempts, 3);
  assert.deepEqual(retrySleeps, [250, 750]);

  // 3) 비일시 보안 위반(302 리다이렉트)은 재시도 없이 1회 만에 즉시 거부
  let redirectAttempts = 0;
  const noRetryRedirectService = new MacroHistoryService({
    now: () => fixedNowMs,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [250, 750],
    sleep: async () => {},
    transport: async input => {
      redirectAttempts += 1;
      return makeFredResponse('SP500', '', {
        status: 302,
        url: String(input),
        headers: { location: 'https://evil.example.com/trap.csv' },
      });
    },
  });
  const noRetryRes = await noRetryRedirectService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(noRetryRes.series.SP500?.ok, false);
  assert.equal(redirectAttempts, 1);
});

test('Stale 스냅샷 폴백(24시간 보관 창): TTL 만료 후 업스트림 장애 시 직전 성공 버킷 반환 · 신선 TTL 미연장 · 24시간 초과 만료 · 콜드 스타트 실패 비캐시 검증', async () => {
  assert.equal(MACRO_STALE_FALLBACK_TTL_MS, 24 * 60 * 60 * 1000);
  let clockMs = Date.parse('2026-12-09T04:00:00Z');
  let failUpstream = true;
  let calls = 0;

  const service = new MacroHistoryService({
    now: () => clockMs,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: async input => {
      calls += 1;
      if (failUpstream) {
        return makeFredResponse('SP500', '<HTML>Access Denied</HTML>', {
          status: 403,
          contentType: 'text/html',
          url: String(input),
        });
      }
      return makeFredResponse('SP500', FRED_CSV_FIXTURES.SP500, { url: String(input) });
    },
  });

  // 1) 콜드 스타트 실패 -> 절대 캐시하지 않음
  const coldFail = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(coldFail.series.SP500?.ok, false);
  assert.equal(service.cacheSize(), 0);
  assert.equal(calls, 1);

  // 2) 정상 수집 성공 -> 15분 신선 + 24시간 stale 후보 저장
  failUpstream = false;
  const firstOk = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(firstOk.series.SP500?.ok, true);
  assert.equal(firstOk.series.SP500?.cached, false);
  const firstFetchedAt = firstOk.series.SP500?.fetchedAt;
  assert.equal(calls, 2);

  // 3) 16분 경과(신선 TTL 만료) 후 업스트림 403 장애 -> 24시간 내 직전 성공 스냅샷으로 그레이스풀 방어
  clockMs += 16 * 60 * 1000;
  failUpstream = true;
  const staleRes = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(staleRes.series.SP500?.ok, true);
  assert.equal(staleRes.series.SP500?.cached, true);
  assert.equal(staleRes.series.SP500?.fetchedAt, firstFetchedAt);
  assert.equal(staleRes.series.SP500?.observations.length, 2);
  assert.equal(calls, 3);

  // 4) 1초 뒤 장애 해제 -> stale 폴백이 신선 TTL을 연장하지 않았으므로 즉시 최신 재조회 성공
  clockMs += 1_000;
  failUpstream = false;
  const refreshedRes = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(refreshedRes.series.SP500?.ok, true);
  assert.equal(refreshedRes.series.SP500?.cached, false);
  assert.notEqual(refreshedRes.series.SP500?.fetchedAt, firstFetchedAt);
  assert.equal(calls, 4);

  // 5) 25시간 경과(24시간 stale 창 초과) 후 장애 -> 만료 스냅샷 제거 및 ok: false 반환
  clockMs += 25 * 60 * 60 * 1000;
  failUpstream = true;
  const expiredFail = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(expiredFail.series.SP500?.ok, false);
  assert.equal(service.cacheSize(), 0);
  assert.equal(calls, 5);
});

test('R2 Major: FRED 지연·중단 시 전체 조회 시간 예산(queryTimeoutMs) 내에서 CBOE/연준 H.15 공식 CSV 및 적격 24h stale 스냅샷을 즉시 반환한다', async () => {
  assert.equal(MACRO_QUERY_TIMEOUT_MS, 12_000);
  let clockMs = Date.parse('2026-12-09T04:00:00Z');
  let hangFred = false;
  const fakeKey = 'SYNTH_BUDGET_KEY_12345';

  const service = new MacroHistoryService({
    now: () => clockMs,
    fredApiKey: fakeKey,
    timeoutMs: 80,
    queryTimeoutMs: 140,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [250, 750],
    transport: (input, init) => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      // FRED 호스트(JSON API + CSV 모두)가 무한 대기하는 장애 상황 시뮬레이션
      if (
        hangFred &&
        (parsed.origin === FRED_API_FIXED_ORIGIN || parsed.origin === FRED_FIXED_ORIGIN)
      ) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (parsed.origin === FRED_API_FIXED_ORIGIN) {
        const sid = parsed.searchParams.get('series_id') as MacroSeriesId;
        return Promise.resolve(
          makeOriginResponse(
            urlStr,
            JSON.stringify({
              observations: [{ date: '2026-01-02', value: sid === 'DGS10' ? '4.60' : '5942.47' }],
            }),
            { contentType: 'application/json; charset=UTF-8' },
          ),
        );
      }
      return Promise.resolve(makeKeylessOfficialResponse(urlStr).response);
    },
  });

  // 1) SP500만 사전 성공 캐시(24h stale 후보) 적재 후 16분 경과(신선 TTL 만료)
  const warm = await service.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(warm.series.SP500?.ok, true);
  const warmFetchedAt = warm.series.SP500?.fetchedAt;

  clockMs += 16 * 60 * 1000;
  hangFred = true;

  // 2) FRED 전면 무한 지연 중 기본 4종 동시 조회 -> 전체 예산(140ms) 근방에서 종료 (기존 80s+ 누적 대기 완전 차단)
  const t0 = Date.now();
  const res = await service.query({
    from: '20251229',
    to: '20261130',
    series: ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'],
  });
  const elapsedMs = Date.now() - t0;

  // 4종×(JSON+CSV 재시도) 직렬 합산이 아니라 queryTimeoutMs 예산 내 종료 검증
  assert.ok(elapsedMs < 350, `전체 조회 시간이 예산을 크게 초과했습니다: ${elapsedMs}ms`);
  // 독립 무인증 공식 원천(CBOE VIX, 연준 H.15)은 FRED 타임아웃 직후 예약된 폴백 여유로 즉시 성공!
  assert.equal(res.series.VIXCLS?.ok, true);
  assert.equal(res.series.VIXCLS?.cached, false);
  assert.equal(res.series.DGS10?.ok, true);
  assert.equal(res.series.DGS10?.cached, false);
  // 24h stale 후보가 있는 SP500은 예산 내 즉시 stale 스냅샷으로 방어!
  assert.equal(res.series.SP500?.ok, true);
  assert.equal(res.series.SP500?.cached, true);
  assert.equal(res.series.SP500?.fetchedAt, warmFetchedAt);
  // 콜드 스타트 NASDAQCOM은 예산 내 깔끔히 실패(시크릿 무유출)
  assert.equal(res.series.NASDAQCOM?.ok, false);
  assert.match(res.series.NASDAQCOM?.error ?? '', /시간이 초과/);
  assert.ok(!JSON.stringify(res).includes(fakeKey));
});

test('R2 Minor 1 & 2: fetch redirect:error 예외 비재시도(0회 재시도) 및 HTTP 200 잘못된 MIME(JSON/CSV) 엄격 차단을 검증한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');

  // 1) 실제 Node/undici fetch(redirect: 'error')와 동일한 TypeError('fetch failed', { cause: Error('unexpected redirect') }) 거부 시 0회 재시도
  let fetchRedirectAttempts = 0;
  const fetchRedirectService = new MacroHistoryService({
    now: () => fixedNowMs,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [250, 750],
    sleep: async () => {},
    transport: async () => {
      fetchRedirectAttempts += 1;
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    },
  });
  const redirRejectRes = await fetchRedirectService.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  assert.equal(redirRejectRes.series.SP500?.ok, false);
  assert.match(redirRejectRes.series.SP500?.error ?? '', /출처 검증/);
  assert.equal(fetchRedirectAttempts, 1, 'redirect:error 거부는 절대 재시도하면 안 된다');

  // 2) HTTP 200 JSON 응답의 엄격한 RFC 6838 §4.2 media type 검증 (재시도 활성 상태 0회 재시도 + 구두점 시작/128자 초과 거부 + 127자 유효 허용)
  const over127Subtype = `${'a'.repeat(123)}+json`; // 128자
  assert.equal(over127Subtype.length, 128);
  for (const badJsonMime of [
    'text/html; charset=utf-8',
    'text/plain; note=application/json',
    'application/xml',
    'image/png',
    'application/+json',
    'application/.bad+json',
    'application/-bad+json',
    'application/a/b+json',
    'application/foo bar+json',
    `application/${over127Subtype}`,
    '',
  ]) {
    let apiCalls = 0;
    const svc = new MacroHistoryService({
      now: () => fixedNowMs,
      fredApiKey: 'SYNTH_MIME_KEY',
      stLouisFedSpacingMs: 0,
      retryDelaysMs: [0, 0],
      sleep: async () => {},
      transport: async input => {
        const urlStr = String(input);
        const parsed = new URL(urlStr);
        if (parsed.origin === FRED_API_FIXED_ORIGIN) {
          apiCalls += 1;
          return makeOriginResponse(
            urlStr,
            JSON.stringify({ observations: [{ date: '2026-01-02', value: '5000.0' }] }),
            { status: 200, contentType: badJsonMime },
          );
        }
        return makeOriginResponse(urlStr, '<html>fallback-bad</html>', {
          status: 200,
          contentType: 'text/html',
        });
      },
    });
    const r = await svc.query({ from: '20260101', to: '20260110', series: ['SP500'] });
    assert.equal(r.series.SP500?.ok, false, `잘못된 JSON MIME(${badJsonMime})이 허용되면 안 된다`);
    assert.match(r.series.SP500?.error ?? '', /JSON 응답 형식/);
    assert.equal(apiCalls, 1, `잘못된 JSON MIME(${badJsonMime})은 재시도 활성 상태에서도 1회 만에 거부되어야 한다`);
    assert.equal(svc.cacheSize(), 0);
  }

  // 유효한 단일 RFC 6838 §4.2 subtype(+json 및 정확히 127자 경계)은 정상 허용된다
  const exact127Subtype = `${'a'.repeat(122)}+json`; // 127자
  assert.equal(exact127Subtype.length, 127);
  for (const goodJsonMime of [
    'application/vnd.fred+json; charset=utf-8',
    `application/${exact127Subtype}; charset=utf-8`,
  ]) {
    const plusJsonSvc = new MacroHistoryService({
      now: () => fixedNowMs,
      fredApiKey: 'SYNTH_MIME_KEY',
      stLouisFedSpacingMs: 0,
      retryDelaysMs: [0, 0],
      sleep: async () => {},
      transport: async input =>
        makeOriginResponse(
          String(input),
          JSON.stringify({ observations: [{ date: '2026-01-02', value: '5000.0' }] }),
          { status: 200, contentType: goodJsonMime },
        ),
    });
    const plusJsonRes = await plusJsonSvc.query({
      from: '20260101',
      to: '20260110',
      series: ['SP500'],
    });
    assert.equal(plusJsonRes.series.SP500?.ok, true, `유효한 JSON MIME(${goodJsonMime})이 허용되어야 한다`);
  }

  // 3) HTTP 200 CSV 응답의 엄격한 media type 검증 (application/xml, image/png, application/json, text/html, 빈 헤더 거부)
  for (const badCsvMime of [
    'application/xml',
    'image/png',
    'application/json',
    'text/html; charset=utf-8',
    '',
  ]) {
    let csvCalls = 0;
    const svc = new MacroHistoryService({
      now: () => fixedNowMs,
      stLouisFedSpacingMs: 0,
      retryDelaysMs: [250],
      sleep: async () => {},
      transport: async input => {
        csvCalls += 1;
        return makeOriginResponse(String(input), FRED_CSV_FIXTURES.SP500, {
          status: 200,
          contentType: badCsvMime,
        });
      },
    });
    const r = await svc.query({ from: '20260101', to: '20260110', series: ['SP500'] });
    assert.equal(r.series.SP500?.ok, false, `잘못된 CSV MIME(${badCsvMime})이 허용되면 안 된다`);
    assert.match(r.series.SP500?.error ?? '', /CSV 응답 형식/);
    assert.equal(csvCalls, 1, `잘못된 CSV MIME(${badCsvMime})은 재시도 없이 즉시 거부되어야 한다`);
    assert.equal(svc.cacheSize(), 0);
  }
});

test('R3 Major: single-flight 후행 호출은 선행 호출의 이른 마감에 묶여 실패하지 않고(진행 중 공식 CSV 완료 + 필요 시 재획득) 적격 stale 없이도 정상 성공한다', async () => {
  const fixedNowMs = Date.parse('2026-12-09T04:00:00Z');

  // 1) 시나리오 A: 선행 호출(leader)이 느린 FRED 이후 CBOE 응답 대기 중 후행 호출(follower)이 합류
  //    -> 선행은 자기 마감(110ms)에서 즉시 타임아웃하지만, 후행의 연장된 예산 덕분에 진행 중 CBOE 응답이 중단되지 않고 완료되어 후행은 적격 stale 없이 ok:true 반환!
  let cboeCalls = 0;
  let cboeAborted = false;
  const serviceA = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: 'SYNTH_SF_KEY',
    timeoutMs: 120,
    queryTimeoutMs: 110,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: (input, init) => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      if (parsed.origin === FRED_API_FIXED_ORIGIN) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      // CBOE 응답은 65ms 소요 (leader 시작 0ms -> FRED 72ms 만료 -> CBOE 72~137ms > leader 마감 110ms)
      cboeCalls += 1;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(makeOriginResponse(urlStr, CBOE_VIX_CSV_FIXTURE));
        }, 65);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          cboeAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    },
  });

  const leaderStart = Date.now();
  const leaderPromise = serviceA.query({
    from: '20251229',
    to: '20261130',
    series: ['VIXCLS'],
  });
  // 85ms 뒤(선행이 이미 CBOE 요청을 시작한 시점, 선행 마감 25ms 전)에 후행 호출 합류(자체 마감 = 85+110 = 195ms)
  await new Promise(resolve => setTimeout(resolve, 85));
  const followerPromise = serviceA.query({
    from: '20251229',
    to: '20261130',
    series: ['VIXCLS'],
  });

  const leaderRes = await leaderPromise;
  const leaderElapsed = Date.now() - leaderStart;
  const followerRes = await followerPromise;

  assert.equal(leaderRes.series.VIXCLS?.ok, false);
  assert.match(leaderRes.series.VIXCLS?.error ?? '', /시간이 초과/);
  assert.ok(leaderElapsed < 170, `선행 호출은 자신의 마감 내에 종료해야 합니다: ${leaderElapsed}ms`);
  assert.equal(followerRes.series.VIXCLS?.ok, true, '후행 호출은 충분한 자체 예산으로 정상 성공해야 합니다');
  assert.equal(followerRes.series.VIXCLS?.observations.length, 4);
  assert.equal(cboeAborted, false, '후행 호출이 대기 중인 CBOE 응답을 선행 마감이 중단하면 안 됩니다');
  assert.equal(cboeCalls, 1, '중복 CBOE 요청 없이 단일 single-flight로 완료되어야 합니다');

  // 2) 시나리오 B: 선행 호출의 single-flight 작업 자체가 선행 타임아웃으로 거부된 직후에도
  //    충분한 자체 예산이 남은 후행 호출이 새 single-flight 작업을 1회 재획득해 성공한다 (stale 캐시 0건 상태).
  let spxCalls = 0;
  const serviceB = new MacroHistoryService({
    now: () => fixedNowMs,
    timeoutMs: 55,
    queryTimeoutMs: 140,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: (input, init) => {
      spxCalls += 1;
      const urlStr = String(input);
      if (spxCalls === 1) {
        // 1차 시도는 선행 attempt 타임아웃(55ms)으로 실패하도록 무한 대기
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return Promise.resolve(makeFredResponse('SP500', FRED_CSV_FIXTURES.SP500, { url: urlStr }));
    },
  });

  const firstCall = serviceB.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  const secondCall = serviceB.query({
    from: '20260101',
    to: '20260110',
    series: ['SP500'],
  });
  const [firstOut, secondOut] = await Promise.all([firstCall, secondCall]);
  assert.equal(firstOut.series.SP500?.ok, false);
  assert.equal(secondOut.series.SP500?.ok, true, '선행 타임아웃 이후 후행 호출은 재획득으로 복구되어야 합니다');
  assert.equal(secondOut.series.SP500?.observations.length, 2);
  assert.equal(spxCalls, 2);

  // 3) 시나리오 C (R4 Major 1): 선행 호출에서 FRED JSON API가 비타임아웃 오류(HTTP 500)로 실패한 뒤
  //    공식 CSV 폴백(CBOE)이 자체 시도 상한에서 타임아웃될 때도 timedOut 신호가 보존되어
  //    충분한 남은 예산을 가진 후행 호출이 재획득해 ok:true로 복구한다 (stale 캐시 0건).
  let mixedCboeCalls = 0;
  const serviceC = new MacroHistoryService({
    now: () => fixedNowMs,
    fredApiKey: 'SYNTH_MIXED_KEY',
    timeoutMs: 55,
    queryTimeoutMs: 160,
    stLouisFedSpacingMs: 0,
    retryDelaysMs: [],
    transport: (input, init) => {
      const urlStr = String(input);
      const parsed = new URL(urlStr);
      if (parsed.origin === FRED_API_FIXED_ORIGIN) {
        return Promise.resolve(
          makeOriginResponse(urlStr, JSON.stringify({ error_code: 500 }), {
            status: 500,
            contentType: 'application/json',
          }),
        );
      }
      mixedCboeCalls += 1;
      if (mixedCboeCalls === 1) {
        // 1차 CBOE 폴백은 자체 시도 타임아웃(55ms) 초과
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return Promise.resolve(makeOriginResponse(urlStr, CBOE_VIX_CSV_FIXTURE));
    },
  });

  const mixedLeader = serviceC.query({
    from: '20251229',
    to: '20261130',
    series: ['VIXCLS'],
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  const mixedFollower = serviceC.query({
    from: '20251229',
    to: '20261130',
    series: ['VIXCLS'],
  });
  const [mixedLeaderOut, mixedFollowerOut] = await Promise.all([mixedLeader, mixedFollower]);
  assert.equal(mixedLeaderOut.series.VIXCLS?.ok, false);
  assert.match(mixedLeaderOut.series.VIXCLS?.error ?? '', /시간이 초과/);
  assert.equal(
    mixedFollowerOut.series.VIXCLS?.ok,
    true,
    'FRED 비타임아웃 오류 + 공식 CSV 폴백 타임아웃 혼합 경로에서도 후행 호출은 재획득으로 복구되어야 합니다',
  );
  assert.equal(mixedFollowerOut.series.VIXCLS?.observations.length, 4);
  assert.equal(mixedCboeCalls, 2);
});
