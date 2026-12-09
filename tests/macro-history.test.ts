import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import {
  EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD,
  FRED_FIXED_CSV_PATH,
  FRED_FIXED_ORIGIN,
  MACRO_CACHE_TTL_MS,
  MACRO_SERIES_MAX_BYTES,
  MACRO_SERIES_TIMEOUT_MS,
  MAX_MACRO_CACHE_ENTRIES,
  MacroHistoryService,
  buildFixedFredCsvUrl,
  clampMacroBucketFromYmd,
  parseFredCsv,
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
    transport: async input => {
      const parsed = new URL(String(input));
      assert.equal(parsed.origin, FRED_FIXED_ORIGIN);
      assert.equal(parsed.pathname, FRED_FIXED_CSV_PATH);
      const id = parsed.searchParams.get('id') as MacroSeriesId;
      fetchCounts[id] += 1;

      // 동시 100건이 모두 인플라이트에서 만나도록 짧은 비동기 틱 지연
      await new Promise(resolve => setTimeout(resolve, 15));

      if (id === 'VIXCLS' && failVix) {
        return makeFredResponse(id, 'upstream error', { status: 503 });
      }
      if (id === 'DGS10' && emptyDgs) {
        return makeFredResponse(id, 'DATE,DGS10\n2026-01-01,.\n');
      }
      return makeFredResponse(id, FRED_CSV_FIXTURES[id]);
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
    transport: async input => {
      const parsed = new URL(String(input));
      const id = parsed.searchParams.get('id') as MacroSeriesId;
      observedExtendedCosd.add(parsed.searchParams.get('cosd') ?? '');
      fetchCounts[id] += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      return makeFredResponse(id, FRED_CSV_FIXTURES[id]);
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
    transport: async input => {
      const id = new URL(String(input)).searchParams.get('id') as MacroSeriesId;
      return makeFredResponse(id, FRED_CSV_FIXTURES[id]);
    },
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
