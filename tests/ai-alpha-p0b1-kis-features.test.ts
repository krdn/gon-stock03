import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  INVESTOR_DAILY_FLOW_ENDPOINT,
  INVESTOR_DAILY_FLOW_TR_ID,
  KisClient,
  PAPER_KIS_REST_ORIGIN,
  assertPaperKisRestEndpoint,
  assertPaperKisTrId,
  fetchInvestorDailyFlows,
} from '../server/kis.ts';
import {
  H0STCNT0_FIELD_COUNT,
  H0STCNT0_INDEX,
  MicrostructureAggregator,
  checkKrxRegularOrderbookSession,
  computeKisOrderbookImbalance,
  computeOrderbookImbalance,
  drainDailySummaries,
  getDailySummaries,
  parseH0stcnt0MicrostructureTick,
  resetDailySummaries,
  sharedMicrostructureAggregator,
} from '../server/microstructure-aggregator.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime, type AutopilotRealtimeTick, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const CREDENTIALS = {
  key: 'fixture-key-secret',
  secret: 'fixture-app-secret',
  account: '12345678',
  product: '01',
};

const WS_AES_KEY = '0123456789abcdef0123456789abcdef';
const WS_AES_IV = '0123456789abcdef';

class FakeWsSocket extends EventEmitter {
  sent: string[] = [];
  closed = false;
  send(raw: string) {
    this.sent.push(raw);
  }
  pong(_raw: string) {}
  terminate() {
    this.closed = true;
    this.emit('close');
  }
  frame(raw: string) {
    this.emit('message', Buffer.from(raw), false);
  }
  acknowledge(codes: readonly string[] = ['005930']) {
    for (const code of codes) {
      this.frame(
        JSON.stringify({
          header: { tr_id: 'H0STCNT0', tr_key: code },
          body: { rt_cd: '0', output: { key: WS_AES_KEY, iv: WS_AES_IV } },
        }),
      );
    }
    this.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: 'fixture-hts' },
        body: { rt_cd: '0', output: { key: WS_AES_KEY, iv: WS_AES_IV } },
      }),
    );
  }
}

interface BuildH0stcnt0RowInput {
  code?: string;
  hour: string;
  price: number;
  acmlVol: number;
  date?: string;
  cntgVol?: number | string;
  cttr?: number | string;
  ccldDvsn?: string;
  vwap?: number | string;
  openPrice?: number | string;
  stopped?: 'Y' | 'N';
}

function buildH0stcnt0Row(input: BuildH0stcnt0RowInput): string[] {
  const row = Array<string>(H0STCNT0_FIELD_COUNT).fill('0');
  row[H0STCNT0_INDEX.CODE] = input.code ?? '005930';
  row[H0STCNT0_INDEX.CNTG_HOUR] = input.hour;
  row[H0STCNT0_INDEX.PRICE] = String(input.price);
  row[H0STCNT0_INDEX.REPORTED_VWAP] = input.vwap !== undefined ? String(input.vwap) : '0';
  row[H0STCNT0_INDEX.OPEN_PRICE] = input.openPrice !== undefined ? String(input.openPrice) : '0';
  row[H0STCNT0_INDEX.CNTG_VOL] = input.cntgVol !== undefined ? String(input.cntgVol) : '0';
  row[H0STCNT0_INDEX.ACML_VOL] = String(input.acmlVol);
  row[H0STCNT0_INDEX.CTTR] = input.cttr !== undefined ? String(input.cttr) : '';
  row[H0STCNT0_INDEX.CCLD_DVSN] = input.ccldDvsn ?? '0';
  row[H0STCNT0_INDEX.BSOP_DATE] = input.date ?? '20261116';
  row[H0STCNT0_INDEX.TRHT_YN] = input.stopped ?? 'N';
  return row;
}

/** 미시구조 보조 필드가 미채움(빈 문자열) 상태인 H0STCNT0 테스트 픽스처를 명시적으로 생성한다(`m1`). */
function buildUnpopulatedMicrostructureH0stcnt0Row(input: {
  code?: string;
  hour: string;
  price: number;
  acmlVol: number;
  date?: string;
}): string[] {
  return buildH0stcnt0Row({
    code: input.code,
    hour: input.hour,
    price: input.price,
    acmlVol: input.acmlVol,
    date: input.date,
  });
}

function buildH0stcnt0Frame(rows: readonly (readonly string[])[]): string {
  const count = String(rows.length).padStart(3, '0');
  const flat = rows.flatMap((r) => [...r]);
  return `0|H0STCNT0|${count}|${flat.join('^')}`;
}

test('PR-0B1 [1]: FHKST01010100 현재가 응답 신규 11개 고가치 필드 정식 파싱 및 결측 Fail-Safe 하위 호환', async () => {
  let mode: 'full' | 'loss_negative' | 'missing_and_garbage' = 'full';
  const client = new KisClient(
    CREDENTIALS,
    async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-quote', expires_in: 86400 });
      }
      assert.equal(path, '/uapi/domestic-stock/v1/quotations/inquire-price');
      if (mode === 'full') {
        return Response.json({
          rt_cd: '0',
          output: {
            stck_shrn_iscd: '005930',
            stck_prpr: '71500',
            prdy_ctrt: '1.42',
            stck_mxpr: '92900',
            stck_llam: '50100',
            aspr_unit: '100',
            temp_stop_yn: 'N',
            acml_vol: '12543210',
            bstp_kor_isnm: '전기전자',
            sltr_yn: 'N',
            hts_avls: '4268400',
            per: '14.52',
            pbr: '1.38',
            eps: '4924',
            bps: '51812',
            hts_frgn_ehrt: '56.14',
            frgn_ntby_qty: '-185400',
            pgtr_ntby_qty: '42310',
            w52_hgpr: '88800',
            w52_lwpr: '53000',
            vol_tnrt: '0.21',
          },
        });
      }
      if (mode === 'loss_negative') {
        return Response.json({
          rt_cd: '0',
          output: {
            stck_prpr: '15200',
            prdy_ctrt: '-2.50',
            stck_mxpr: '19750',
            stck_llam: '10650',
            aspr_unit: '10',
            temp_stop_yn: 'N',
            hts_avls: ' 8500 ',
            per: '-8.40',
            pbr: '0.75',
            eps: '-1809.5',
            bps: '20266',
            hts_frgn_ehrt: '0.00',
            frgn_ntby_qty: '0',
            pgtr_ntby_qty: '-9100',
            w52_hgpr: '24000',
            w52_lwpr: '12100',
            vol_tnrt: '1.85',
          },
        });
      }
      // 빈 문자열·누락·비수치·0 가격 섞임 -> 기존 조회 실패 없이 전부 null 정규화
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: '35000',
          prdy_ctrt: '0.00',
          stck_mxpr: '45500',
          stck_llam: '24500',
          aspr_unit: '50',
          temp_stop_yn: 'Y',
          hts_avls: '',
          per: 'N/A',
          pbr: '   ',
          eps: '-',
          // bps 누락
          hts_frgn_ehrt: '-1.5',
          frgn_ntby_qty: '12.34',
          pgtr_ntby_qty: 'NaN',
          w52_hgpr: '0',
          w52_lwpr: '',
        },
      });
    },
    0,
    undefined,
    undefined,
    { ipc: false, onOrderbookSnapshot: null },
  );

  const full = await client.quote('005930', 'identified');
  assert.equal(full.code, '005930');
  assert.equal(full.price, 71500);
  assert.equal(full.change, 1.42);
  assert.equal(full.upper, 92900);
  assert.equal(full.lower, 50100);
  assert.equal(full.tickSize, 100);
  assert.equal(full.stopped, false);
  assert.equal(full.volume, 12543210);
  assert.equal(full.sector, '전기전자');
  assert.equal(full.liquidation, false);
  assert.equal(full.marketCapEok, 4268400);
  assert.equal(full.per, 14.52);
  assert.equal(full.pbr, 1.38);
  assert.equal(full.eps, 4924);
  assert.equal(full.bps, 51812);
  assert.equal(full.foreignExhaustionPct, 56.14);
  assert.equal(full.foreignNetBuyQty, -185400);
  assert.equal(full.programNetBuyQty, 42310);
  assert.equal(full.w52High, 88800);
  assert.equal(full.w52Low, 53000);
  assert.equal(full.volumeTurnoverPct, 0.21);

  mode = 'loss_negative';
  const neg = await client.quote('035720', true);
  assert.equal(neg.marketCapEok, 8500);
  assert.equal(neg.per, -8.4);
  assert.equal(neg.eps, -1809.5);
  assert.equal(neg.foreignExhaustionPct, 0);
  assert.equal(neg.foreignNetBuyQty, 0);
  assert.equal(neg.programNetBuyQty, -9100);

  mode = 'missing_and_garbage';
  const safe = await client.quote('069500', true);
  assert.equal(safe.price, 35000);
  assert.equal(safe.stopped, true);
  assert.equal(safe.marketCapEok, null);
  assert.equal(safe.per, null);
  assert.equal(safe.pbr, null);
  assert.equal(safe.eps, null);
  assert.equal(safe.bps, null);
  assert.equal(safe.foreignExhaustionPct, null);
  assert.equal(safe.foreignNetBuyQty, null);
  assert.equal(safe.programNetBuyQty, null);
  assert.equal(safe.w52High, null);
  assert.equal(safe.w52Low, null);
  assert.equal(safe.volumeTurnoverPct, null);
});

test('PR-0B1 [2-A]: FHKST01010900 투자자별 일별 매매동향 정상 파싱·오름차순 정렬·P3 레인 격리 검증', async () => {
  let observedTrId: string | null = null;
  let observedIscd: string | null = null;
  let releaseFlow!: () => void;
  const flowGate = new Promise<void>((resolve) => {
    releaseFlow = resolve;
  });

  const client = new KisClient(
    CREDENTIALS,
    async (url, init) => {
      const parsedUrl = new URL(String(url));
      assert.equal(parsedUrl.origin, PAPER_KIS_REST_ORIGIN);
      if (parsedUrl.pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-flow', expires_in: 86400 });
      }
      if (parsedUrl.pathname === INVESTOR_DAILY_FLOW_ENDPOINT) {
        observedTrId = new Headers(init?.headers).get('tr_id');
        observedIscd = parsedUrl.searchParams.get('FID_INPUT_ISCD');
        await flowGate;
        return Response.json({
          rt_cd: '0',
          msg_cd: 'MCA00000',
          output: [
            // 빈 패딩 행 무시 검증
            { stck_bsop_date: '', frgn_ntby_qty: '', orgn_ntby_qty: '', prsn_ntby_qty: '' },
            {
              stck_bsop_date: '20261217',
              stck_clpr: '71500',
              frgn_ntby_qty: '125000',
              orgn_ntby_qty: '-45000',
              prsn_ntby_qty: '-80000',
              frgn_ntby_tr_pbmn: '8937',
              orgn_ntby_tr_pbmn: '-3217',
              prsn_ntby_tr_pbmn: '-5720',
              pgtr_ntby_qty: '31200',
              pgtr_ntby_tr_pbmn: '2230',
              pnsn_ntby_qty: '12000',
              pnsn_ntby_tr_pbmn: '858',
            },
            {
              stck_bsop_date: '20261216',
              stck_clpr: '70500',
              frgn_ntby_qty: '-30000',
              orgn_ntby_qty: '10000',
              prsn_ntby_qty: '20000',
              frgn_ntby_tr_pbmn: '-2115',
              orgn_ntby_tr_pbmn: '705',
              prsn_ntby_tr_pbmn: '1410',
            },
            // 중복 일자 방어
            {
              stck_bsop_date: '20261217',
              stck_clpr: '99999',
              frgn_ntby_qty: '999999',
            },
          ],
        });
      }
      if (parsedUrl.pathname.endsWith('/inquire-price')) {
        return Response.json({
          rt_cd: '0',
          output: {
            stck_prpr: '70000',
            prdy_ctrt: '0',
            stck_mxpr: '91000',
            stck_llam: '49000',
            aspr_unit: '100',
            temp_stop_yn: 'N',
          },
        });
      }
      throw new Error(`unexpected path: ${parsedUrl.pathname}`);
    },
    0,
    undefined,
    undefined,
    { ipc: false, laneCapacities: { P2: 2, P3: 1 }, onOrderbookSnapshot: null },
  );

  // P3 슬롯 상한(1)을 점유한 상태에서 두 번째 P3 수급 요청은 대기열 거절(fallbackRecommended)되고 P2 시세는 정상 통과해야 한다.
  const firstFlowPromise = client.getInvestorDailyFlows('00088K');
  await new Promise((r) => setImmediate(r));

  const saturatedP3 = await fetchInvestorDailyFlows(client, '005930');
  assert.equal(saturatedP3.ok, false);
  if (!saturatedP3.ok) {
    assert.equal(saturatedP3.fallbackRecommended, true);
  }

  const p2QuotePromise = client.quote('005930', true);

  releaseFlow();
  const [result, p2Quote] = await Promise.all([firstFlowPromise, p2QuotePromise]);
  assert.equal(p2Quote.price, 70000);
  assert.equal(observedTrId, INVESTOR_DAILY_FLOW_TR_ID);
  assert.equal(observedIscd, '00088K');
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, 'kis');
    assert.equal(result.rows.length, 2);
    assert.deepEqual(
      result.rows.map((r) => r.date),
      ['2026-12-16', '2026-12-17'],
    );
    const [day1, day2] = result.rows;
    assert.equal(day1?.code, '00088K');
    assert.equal(day1?.bsopDate, '20261216');
    assert.equal(day1?.close, 70500);
    assert.equal(day1?.foreignNetBuyQty, -30000);
    assert.equal(day1?.instNetBuyQty, 10000);
    assert.equal(day1?.retailNetBuyQty, 20000);
    assert.equal(day1?.programNetBuyQty, null);
    assert.equal(day1?.pensionNetBuyQty, null);

    assert.equal(day2?.date, '2026-12-17');
    assert.equal(day2?.close, 71500);
    assert.equal(day2?.foreignNetBuyQty, 125000);
    assert.equal(day2?.instNetBuyQty, -45000);
    assert.equal(day2?.retailNetBuyQty, -80000);
    assert.equal(day2?.foreignNetBuyAmount, 8937);
    assert.equal(day2?.instNetBuyAmount, -3217);
    assert.equal(day2?.retailNetBuyAmount, -5720);
    assert.equal(day2?.programNetBuyQty, 31200);
    assert.equal(day2?.programNetBuyAmount, 2230);
    assert.equal(day2?.pensionNetBuyQty, 12000);
    assert.equal(day2?.pensionNetBuyAmount, 858);
  }
});

test('PR-0B1 [2-B]: FHKST01010900 VTS 미지원·오류·빈 스텁 시 fallbackRecommended=true 반환 및 TTTC* 차단 불변식 회귀', async () => {
  // 1) 실거래 영구 잠금 불변식 회귀 검증
  assert.equal(PAPER_KIS_REST_ORIGIN, 'https://openapivts.koreainvestment.com:29443');
  assert.throws(
    () => assertPaperKisRestEndpoint('https://openapi.koreainvestment.com:9443'),
    /실전 KIS REST 도메인/,
  );
  for (const liveTr of ['TTTC0802U', 'TTTC0801U', 'tttc0081r', 'TTTC8434R']) {
    assert.throws(() => assertPaperKisTrId(liveTr), /실전 KIS 거래 TR/);
  }
  assert.throws(() => assertPaperKisTrId('FHKUP03500100'), /허용되지 않은 KIS TR ID/);
  assert.equal(assertPaperKisTrId('FHKST01010900'), 'FHKST01010900');
  assert.equal(assertPaperKisTrId('VTTC0802U'), 'VTTC0802U');

  // 2) VTS rt_cd=1 비즈니스 거부 (시크릿 마스킹 포함)
  const rejectedClient = new KisClient(
    CREDENTIALS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-vts', expires_in: 86400 });
      }
      return Response.json({
        rt_cd: '1',
        msg_cd: 'OPSQ0002',
        msg1: `모의투자 미지원 TR (${CREDENTIALS.secret})`,
      });
    },
    0,
    undefined,
    undefined,
    { ipc: false, onOrderbookSnapshot: null },
  );
  const rejected = await rejectedClient.getInvestorDailyFlows('005930');
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.fallbackRecommended, true);
    assert.equal(rejected.msgCd, 'OPSQ0002');
    assert.equal(rejected.reason.includes(CREDENTIALS.secret), false);
  }

  // 3) VTS HTTP 404/500 반복 시 fallbackRecommended=true 반환 및 브로커 서킷브레이커 비오염 확인
  let http500Calls = 0;
  const upstreamFailClient = new KisClient(
    CREDENTIALS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-vts-500', expires_in: 86400 });
      }
      http500Calls += 1;
      return Response.json(
        { rt_cd: '1', msg_cd: 'EGW00206', msg1: 'unsupported in vts' },
        { status: 500 },
      );
    },
    0,
    undefined,
    undefined,
    { ipc: false, circuitBreakerThreshold: 3, onOrderbookSnapshot: null },
  );
  for (let i = 0; i < 5; i += 1) {
    const res = await upstreamFailClient.getInvestorDailyFlows('005930');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.fallbackRecommended, true);
      assert.equal(res.msgCd, 'EGW00206');
    }
  }
  assert.equal(http500Calls, 5);
  assert.equal(
    upstreamFailClient.isCircuitBreakerActive(),
    false,
    'VTS 미지원 수급 탐색 실패가 브로커 서킷브레이커를 오픈시키면 안 된다',
  );

  // 4) VTS 빈 스텁(output: []) 응답 시에도 KRX 폴백 유도
  const emptyStubClient = new KisClient(
    CREDENTIALS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-empty', expires_in: 86400 });
      }
      return Response.json({ rt_cd: '0', msg_cd: 'MCA00000', output: [] });
    },
    0,
    undefined,
    undefined,
    { ipc: false, onOrderbookSnapshot: null },
  );
  const emptyRes = await emptyStubClient.getInvestorDailyFlows('005930');
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) {
    assert.equal(emptyRes.fallbackRecommended, true);
  }

  // 5) 잘못된 종목코드 및 호출자 명시적 AbortSignal 취소는 폴백으로 삼키지 않고 즉시 예외 전파
  await assert.rejects(emptyStubClient.getInvestorDailyFlows('BAD!'), /Invalid|regex/i);
  const ac = new AbortController();
  ac.abort(new Error('caller_cancelled'));
  await assert.rejects(
    emptyStubClient.getInvestorDailyFlows('005930', { signal: ac.signal }),
    /caller_cancelled/,
  );
});

test('PR-0B1 [3-A]: H0STCNT0 47필드 파싱·10호가 OBI(0분모 포함)·장후 요약 지표·유한 상태 롤오버 검증', async () => {
  resetDailySummaries();

  // 1) H0STCNT0 47필드 정밀 파싱 검증
  const buyRow = buildH0stcnt0Row({
    code: '005930',
    hour: '090010',
    price: 70000,
    acmlVol: 1000,
    cntgVol: 400,
    cttr: '120.00',
    ccldDvsn: '1',
    vwap: 70000,
    openPrice: 70000,
    date: '20261116',
  });
  const parsedBuy = parseH0stcnt0MicrostructureTick(buyRow);
  assert.ok(parsedBuy);
  assert.equal(parsedBuy.code, '005930');
  assert.equal(parsedBuy.date, '2026-11-16');
  assert.equal(parsedBuy.bsopDate, '20261116');
  assert.equal(parsedBuy.cntgHour, '090010');
  assert.equal(parsedBuy.price, 70000);
  assert.equal(parsedBuy.acmlVol, 1000);
  assert.equal(parsedBuy.cntgVol, 400);
  assert.equal(parsedBuy.cttr, 120);
  assert.equal(parsedBuy.side, 'buy');
  assert.equal(parsedBuy.isBuyDriven, true);
  assert.equal(parsedBuy.isSellDriven, false);
  assert.equal(parsedBuy.halted, false);

  // 비정상 길이 및 비정상 필드 Fail-Safe null 반환
  assert.equal(parseH0stcnt0MicrostructureTick(buyRow.slice(0, 46)), null);
  assert.equal(parseH0stcnt0MicrostructureTick([...buyRow, 'extra']), null);

  // m1: 미채움 명시 테스트 헬퍼는 cttr=null로, 실제 '0' 체결강도는 프로덕션 분기 왜곡 없이 0으로 정직 파싱
  const unpopulatedRow = buildUnpopulatedMicrostructureH0stcnt0Row({
    code: '005930',
    hour: '100000',
    price: 70000,
    acmlVol: 10,
  });
  assert.equal(parseH0stcnt0MicrostructureTick(unpopulatedRow)?.cttr, null);
  const explicitZeroCttrRow = buildH0stcnt0Row({
    code: '005930',
    hour: '100005',
    price: 70000,
    acmlVol: 10,
    cttr: '0',
  });
  assert.equal(parseH0stcnt0MicrostructureTick(explicitZeroCttrRow)?.cttr, 0);

  // 2) 10호가 OBI 계산 및 0분모 안전 처리 검증
  assert.equal(computeOrderbookImbalance(6000, 4000), 0.2);
  assert.equal(computeOrderbookImbalance(1000, 3000), -0.5);
  assert.equal(computeOrderbookImbalance(5000, 5000), 0);
  assert.equal(computeOrderbookImbalance(0, 0), null);
  assert.equal(computeOrderbookImbalance(-10, 100), null);
  assert.equal(computeOrderbookImbalance(Number.NaN, 100), null);

  // 3) MicrostructureAggregator 지표 수식 정밀 검증
  const agg = new MicrostructureAggregator({ maxSymbolsPerDay: 2, maxRetainedDays: 2 });

  // 틱 1: 09:00:10 매수주도 400주 @ 10,000원, cttr=120
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '005930',
      date: '20261116',
      hour: '090010',
      price: 10000,
      cntgVol: 400,
      acmlVol: 400,
      cttr: '120.00',
      ccldDvsn: '1',
      openPrice: 10000,
    }),
  );
  // 틱 2: 09:29:50 매도주도 600주 @ 10,300원, cttr=90 (09:00~09:30 마지막 틱 -> open30Ret = (10300-10000)/10000 = +0.03)
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '005930',
      date: '20261116',
      hour: '092950',
      price: 10300,
      cntgVol: 600,
      acmlVol: 1000,
      cttr: '90.00',
      ccldDvsn: '5',
      openPrice: 10000,
    }),
  );
  // 틱 3: 14:10:00 매수주도 1000주 @ 10,500원, cttr=150
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '005930',
      date: '20261116',
      hour: '141000',
      price: 10500,
      cntgVol: 1000,
      acmlVol: 2000,
      cttr: '150.00',
      ccldDvsn: '1',
      openPrice: 10000,
    }),
  );
  // 거래정지 상태 프레임(TRHT_YN='Y')은 체결 통계에서 제외되어야 함
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '005930',
      date: '20261116',
      hour: '145000',
      price: 99999,
      cntgVol: 5000,
      acmlVol: 7000,
      cttr: '999.00',
      ccldDvsn: '1',
      stopped: 'Y',
    }),
  );

  // 장마감 부근 유효 10호가 (15:25 KST, bid=7000, ask=3000 -> obi=+0.4),
  // 장중 빈 호가(15:26 KST, 0/0 -> obi=null, 직전 +0.4 보존),
  // 정규장 종료 이후(15:31 KST·18:10 KST) 비영(non-zero) 잔류 호가는 Fail-Closed 세션 가드로 덮어쓰기 차단(m2)
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 7000,
    totalAskQty: 3000,
    observedAt: '2026-11-16T06:25:00.000Z', // 15:25 KST
  });
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 0,
    totalAskQty: 0,
    observedAt: '2026-11-16T06:26:00.000Z', // 15:26 KST (장중 VI/빈 호가창)
  });
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 1000,
    totalAskQty: 9000,
    observedAt: '2026-11-16T06:31:00.000Z', // 15:31 KST (정규장 종료 직후 잔류 호가 -> 차단)
  });
  agg.recordOrderbook({
    code: '005930',
    totalBidQty: 1000,
    totalAskQty: 9000,
    observedAt: '2026-11-16T09:10:00.000Z', // 18:10 KST (시간외 종료 후 -> 차단)
  });

  // 두 번째 종목: 10:15 이후에만 체결 수신 -> open30Ret === null
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '000660',
      date: '20261116',
      hour: '101500',
      price: 180000,
      cntgVol: 100,
      acmlVol: 100,
      cttr: '100.00',
      ccldDvsn: '3', // 단일가 -> buy/sell 미분류 -> buyVolumeRatio === null
    }),
  );
  // maxSymbolsPerDay=2 초과 3번째 종목은 무시(O(1) 메모리 보호)
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '035420',
      date: '20261116',
      hour: '102000',
      price: 200000,
      cntgVol: 50,
      acmlVol: 50,
      cttr: '110.00',
      ccldDvsn: '1',
    }),
  );

  const daySummaries = agg.getDailySummaries('2026-11-16');
  assert.equal(daySummaries.length, 2);
  const hynix = daySummaries.find((s) => s.code === '000660')!;
  const samsung = daySummaries.find((s) => s.code === '005930')!;

  assert.equal(hynix.open30Ret, null);
  assert.equal(hynix.buyVolumeRatio, null);
  assert.equal(hynix.obiClose, null);
  assert.equal(hynix.tickCount, 1);

  // VWAP = (10000*400 + 10300*600 + 10500*1000) / 2000 = (4,000,000 + 6,180,000 + 10,500,000) / 2000 = 10,340
  // vwapDev = (10500 - 10340) / 10340
  const expectedVwap = 10340;
  const expectedVwapDev = (10500 - expectedVwap) / expectedVwap;
  assert.ok(samsung.open30Ret !== null && Math.abs(samsung.open30Ret - 0.03) < 1e-12);
  assert.ok(samsung.vwapDev !== null && Math.abs(samsung.vwapDev - expectedVwapDev) < 1e-12);
  assert.ok(samsung.cttrMean !== null && Math.abs(samsung.cttrMean - 120) < 1e-12); // (120 + 90 + 150) / 3 = 120
  assert.ok(samsung.buyVolumeRatio !== null && Math.abs(samsung.buyVolumeRatio - 0.7) < 1e-12); // (400 + 1000) / 2000 = 0.7
  assert.ok(samsung.obiClose !== null && Math.abs(samsung.obiClose - 0.4) < 1e-12);
  assert.equal(samsung.tickCount, 3);
  assert.equal(samsung.orderbookSampleCount, 2);

  // 4) 일자 롤오버(maxRetainedDays=2) 및 drainDailySummaries 초기화 검증
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({ code: '005930', date: '20261117', hour: '090500', price: 10600, cntgVol: 10, acmlVol: 10, cttr: '100', ccldDvsn: '1' }),
  );
  agg.recordRawH0stcnt0Row(
    buildH0stcnt0Row({ code: '005930', date: '20261118', hour: '090500', price: 10700, cntgVol: 10, acmlVol: 10, cttr: '105', ccldDvsn: '1' }),
  );
  assert.deepEqual(agg.getTrackedDates(), ['2026-11-17', '2026-11-18']);
  assert.equal(agg.getDailySummaries('2026-11-16').length, 0);

  const drained17 = agg.drainDailySummaries('20261117');
  assert.equal(drained17.length, 1);
  assert.equal(drained17[0]?.date, '2026-11-17');
  assert.deepEqual(agg.getTrackedDates(), ['2026-11-18']);

  // 5) KisClient.orderbook(FHKST01010200) 기본 공유 집계기 연동 및 훅 예외 격리 검증
  let shouldThrowInHook = false;
  const obClient = new KisClient(
    CREDENTIALS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-ob', expires_in: 86400 });
      }
      return Response.json({
        rt_cd: '0',
        output1: {
          askp1: '70100',
          bidp1: '70000',
          askp_rsqn1: '2000',
          bidp_rsqn1: '6000',
          total_askp_rsqn: '2000',
          total_bidp_rsqn: '6000',
          aspr_acpt_hour: '152000',
        },
        output2: { antc_cnpr: '70000' },
      });
    },
    0,
    undefined,
    () => Date.parse('2026-11-16T06:20:00.000Z'),
    { ipc: false },
  );

  const ob1 = await obClient.orderbook('005930', true);
  assert.equal(computeKisOrderbookImbalance(ob1), 0.5);
  // m2: 체결 틱이 0건인 상태에서는 기본 조회/수거 결과에서 필터링되며(tickCount > 0), includeZeroTick=true에서만 관측됨
  assert.equal(getDailySummaries('2026-11-16').length, 0);
  const zeroTickRows = getDailySummaries('2026-11-16', { includeZeroTick: true });
  assert.equal(zeroTickRows.length, 1);
  assert.equal(zeroTickRows[0]?.obiClose, 0.5);
  assert.equal(zeroTickRows[0]?.tickCount, 0);

  // 체결 틱 1건 적재 후에는 기본 getDailySummaries / drainDailySummaries(tickCount > 0)에서 정상 수거됨
  sharedMicrostructureAggregator.recordRawH0stcnt0Row(
    buildH0stcnt0Row({
      code: '005930',
      date: '20261116',
      hour: '151955',
      price: 70000,
      cntgVol: 100,
      acmlVol: 100,
      cttr: '110.00',
      ccldDvsn: '1',
    }),
  );
  const sharedRows = getDailySummaries('2026-11-16');
  assert.equal(sharedRows.length, 1);
  assert.equal(sharedRows[0]?.obiClose, 0.5);
  assert.equal(sharedRows[0]?.tickCount, 1);
  assert.equal(drainDailySummaries('2026-11-16').length, 1);
  assert.equal(getDailySummaries('2026-11-16', { includeZeroTick: true }).length, 0);

  // 고의 예외 주입 시에도 orderbook() 호출은 절대 실패하지 않아야 한다.
  obClient.setOrderbookObserver(() => {
    shouldThrowInHook = true;
    throw new Error('deliberate_orderbook_hook_exception');
  });
  const ob2 = await obClient.orderbook('005930', true);
  assert.equal(shouldThrowInHook, true);
  assert.equal(ob2.totalBidQty, 6000);
});

test('PR-0B1 [3-B]: Realtime WS H0STCNT0 장중 누적 연동 및 고의 예외 주입 시 WS 콜백 완전 격리 검증', async () => {
  const store = new Store(':memory:');
  const sockets: FakeWsSocket[] = [];
  let nowMs = Date.parse('2026-11-16T09:00:05+09:00');

  const kis = new KisClient(
    CREDENTIALS,
    async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/tokenP')) return Response.json({ access_token: 'tok-rt', expires_in: 86400 });
      if (path.endsWith('/inquire-balance')) {
        return Response.json({
          rt_cd: '0',
          output1: [],
          output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
        });
      }
      if (path.endsWith('/inquire-daily-ccld')) {
        return Response.json({ rt_cd: '0', output1: [] });
      }
      throw new Error(`unexpected path: ${path}`);
    },
    0,
    undefined,
    () => nowMs,
    { ipc: false, onOrderbookSnapshot: null },
  );

  const paper = new PaperBroker(store, kis);
  const realtime = new Realtime(
    store,
    paper,
    {
      approvalKey: 'fixture-approval-key',
      htsId: 'fixture-hts',
      session: { date: '2026-11-16', open: '09:00', close: '15:30', verified: true },
    },
    ((_url: string) => {
      const sock = new FakeWsSocket();
      sockets.push(sock);
      return sock;
    }) as unknown as SocketFactory,
    () => nowMs,
  );

  try {
    const isolatedAgg = new MicrostructureAggregator();
    realtime.setMicrostructureAggregator(isolatedAgg);

    const receivedTicks: AutopilotRealtimeTick[] = [];
    realtime.setAutopilotHooks({
      isArmed: () => true,
      onTick: (tick) => {
        receivedTicks.push(tick);
      },
    });
    realtime.startAutopilot(['005930']);
    const ws = sockets.at(-1)!;
    ws.emit('open');
    ws.acknowledge(['005930']);
    await realtime.reconcile();
    assert.equal(realtime.status().phase, 'ready');

    // 1) 정상 H0STCNT0 틱 2건 + 10호가 기록 -> 요약 스냅샷 검증
    nowMs = Date.parse('2026-11-16T09:00:05+09:00');
    ws.frame(
      buildH0stcnt0Frame([
        buildH0stcnt0Row({
          code: '005930',
          date: '20261116',
          hour: '090005',
          price: 70000,
          cntgVol: 300,
          acmlVol: 300,
          cttr: '110.00',
          ccldDvsn: '1',
          openPrice: 70000,
        }),
      ]),
    );

    nowMs = Date.parse('2026-11-16T09:25:00+09:00');
    ws.frame(
      buildH0stcnt0Frame([
        buildH0stcnt0Row({
          code: '005930',
          date: '20261116',
          hour: '092500',
          price: 70700,
          cntgVol: 700,
          acmlVol: 1000,
          cttr: '130.00',
          ccldDvsn: '5',
          openPrice: 70000,
        }),
      ]),
    );

    realtime.recordOrderbookMicrostructure(
      {
        code: '005930',
        totalBidQty: 9000,
        totalAskQty: 3000,
        observedAt: '2026-11-16T00:25:00.000Z',
      },
      '2026-11-16',
    );

    assert.equal(receivedTicks.length, 2);
    const summaries = realtime.getDailyMicrostructureSummaries('2026-11-16');
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0]!.open30Ret !== null && Math.abs(summaries[0]!.open30Ret - 0.01) < 1e-12);
    assert.equal(summaries[0]!.cttrMean, 120);
    assert.equal(summaries[0]!.buyVolumeRatio, 0.3);
    assert.equal(summaries[0]!.obiClose, 0.5);
    assert.equal(summaries[0]!.tickCount, 2);
    assert.equal(summaries[0]!.orderbookSampleCount, 1);

    // 2) 고의 예외 주입: 집계기와 관측 콜백 모두 예외를 던져도 WS 콜백(onTick) 및 연결 상태는 100% 정상 지속되어야 한다.
    let sabotagedCalls = 0;
    const sabotagedAgg = {
      recordTick: () => {
        sabotagedCalls += 1;
        throw new Error('injected_aggregator_crash');
      },
      recordOrderbook: () => {
        throw new Error('injected_orderbook_crash');
      },
      getDailySummaries: () => {
        throw new Error('injected_read_crash');
      },
      drainDailySummaries: () => {
        throw new Error('injected_drain_crash');
      },
    } as unknown as MicrostructureAggregator;

    realtime.setMicrostructureAggregator(sabotagedAgg);
    realtime.setMicrostructureTickObserver(() => {
      throw new Error('injected_observer_crash');
    });

    nowMs = Date.parse('2026-11-16T10:05:00+09:00');
    ws.frame(
      buildH0stcnt0Frame([
        buildH0stcnt0Row({
          code: '005930',
          date: '20261116',
          hour: '100500',
          price: 71000,
          cntgVol: 500,
          acmlVol: 1500,
          cttr: '140.00',
          ccldDvsn: '1',
        }),
      ]),
    );

    assert.equal(sabotagedCalls, 1);
    assert.equal(receivedTicks.length, 3, '집계기 예외 발생 시에도 autopilot onTick 콜백이 누락 없이 실행되어야 한다');
    assert.equal(receivedTicks.at(-1)?.price, 71000);
    assert.equal(realtime.status().phase, 'ready');
    assert.equal(ws.closed, false);

    // 예외 주입 상태에서 호가 기록·요약 조회 호출도 외부로 예외를 전파하지 않아야 한다.
    assert.doesNotThrow(() =>
      realtime.recordOrderbookMicrostructure({
        code: '005930',
        totalBidQty: 100,
        totalAskQty: 100,
        observedAt: '2026-11-16T01:05:00.000Z',
      }),
    );
    assert.deepEqual(realtime.getDailyMicrostructureSummaries('2026-11-16'), []);
    assert.deepEqual(realtime.drainDailyMicrostructureSummaries('2026-11-16'), []);
  } finally {
    realtime.stopAutopilot();
    store.close();
  }
});
