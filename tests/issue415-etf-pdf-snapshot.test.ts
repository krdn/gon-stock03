import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  ALLOWED_EXACT_KRW_CASH_NAMES,
  ETF_PDF_HOST_PACING_JITTER_MS,
  ETF_PDF_HOST_PACING_MS,
  KRX_NON_EQUITY_BAND_CODE_REGEX,
  classifyEtfPdfRow,
  evaluateEtfSnapshotFreshness,
  validateAndNormalizeEtfPdfRows,
  verifyEtfBasketInvariants,
  type RawEtfPdfRow,
} from '../shared/etf-pdf.ts';
import { isKrxTradingDay, isoDay } from '../shared/krx-calendar.ts';
import { addDays, masterUrl, type MasterInstrument, type StoredBar } from '../shared/market-data.ts';
import type { ConnectionState } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSignalBookSchema,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import {
  allocateSignalBookBudgets,
  buildAutopilotSignalBook,
  hasTrustedEtfBasket,
  reclampSignalBook,
} from '../server/autopilot/signal-book.ts';
import {
  CONTENT_REJECTION_REASONS,
  EtfPdfSyncService,
  decodeBasicHtmlEntities,
  isAllowedEtfPdfUpstreamUrl,
  isContentEtfRejectReason,
  isExcludedFromTier3AutoSync,
  isTransientTransportEtfRejectReason,
  resolveEtfBasketThreeTier,
  resolveFreshVerifiedEtfBasketSync,
  validateResolvedConstituentCode,
} from '../server/etf-pdf-sync.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { applyExposure } from '../server/morning-exposure.ts';
import { buildMorning } from '../server/morning.ts';
import { previousKrxTradingDay, Store } from '../server/store.ts';
import {
  SYNC_ETF_PDF_HTTP_TIMEOUT_MS,
  assertSafeEtfPdfDbPath,
  parseSyncEtfPdfArgs,
  runSyncEtfPdfCli,
} from '../scripts/sync-etf-pdf.ts';

function withTempStore(
  fn: (store: Store, dir: string, t: TestContext) => Promise<void> | void,
) {
  return async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'issue415-etf-pdf-'));
    const store = new Store(join(dir, 'workspace.sqlite'));
    try {
      await fn(store, dir, t);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeKrxTradingBars(
  code: string,
  endDateCompact: string,
  count = 60,
  basePrice = 60_000,
): StoredBar[] {
  const dates: string[] = [];
  let cursor = endDateCompact;
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    if (isKrxTradingDay(isoDay(cursor))) {
      dates.push(cursor);
    }
    cursor = addDays(cursor, -1);
  }
  dates.reverse();

  return dates.map((date, idx) => {
    const isLast = idx === dates.length - 1;
    const raw = basePrice + idx * 120 + (isLast ? 2_000 : 0);
    const close = Math.max(100, Math.round(raw / 100) * 100);
    const open = Math.max(100, close - 200);
    const high = isLast ? close + 100 : close + 200;
    const low = Math.max(50, open - 200);
    const volume = isLast ? 2_800_000 : 800_000 + (idx % 5) * 20_000;
    return {
      code,
      date,
      open,
      high,
      low,
      close,
      volume,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-08T10:00:00.000Z',
    };
  });
}

function seedMasters(
  store: Store,
  rows: Array<{
    code: string;
    name: string;
    isin?: string;
    kind?: 'stock' | 'etf';
    sector?: string;
  }>,
): void {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: masterUrl('KOSPI'),
      sha256: 'c'.repeat(64),
      collectedAt: '2026-12-08T08:00:00.000Z',
      rows: rows.map((r, idx): MasterInstrument => ({
        code: r.code,
        isin: r.isin ?? `KR7${r.code}${String(idx % 1000).padStart(3, '0')}`.slice(0, 12),
        name: r.name,
        exchange: 'KOSPI',
        kind: r.kind ?? 'stock',
        group: r.kind === 'etf' ? 'EF' : 'ST',
        ...(r.sector ? { sector: r.sector } : {}),
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);
}

function makeConfirmedConnection(options?: {
  cash?: number;
  totalEquity?: number;
  positions?: NonNullable<ConnectionState['balance']>['positions'];
}): ConnectionState {
  const cash = options?.cash ?? 30_000_000;
  const totalEquity = options?.totalEquity ?? 30_000_000;
  return {
    configured: true,
    mode: 'paper',
    connected: true,
    message: 'ok',
    checkStartedAt: null,
    injection: { phase: 'present', missing: [] },
    authentication: {
      phase: 'ready',
      lastSuccessAt: '2026-12-09T00:00:00.000Z',
      validUntil: '2026-12-10T00:00:00.000Z',
      retryAt: null,
      failure: null,
    },
    failure: null,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: '2026-12-09T00:00:00.000Z',
      complete: true,
      staleAfterMs: 300_000,
      lastSuccessAt: '2026-12-09T00:00:00.000Z',
      error: null,
      pages: 1,
    },
    balance: {
      cash,
      totalEquity,
      positions: options?.positions ?? [],
    },
  };
}

function buildTigerHtmlRows(
  rows: ReadonlyArray<{
    code: string;
    name: string;
    shares: string;
    evalA: string;
    ratio: string;
  }>,
  totCnt = rows.length,
): string {
  return rows
    .map(
      (r) =>
        `<tr data-tot-cnt="${totCnt}"><td>${r.code}</td><td>${r.name}</td><td>${r.shares}</td><td>${r.evalA}</td><td>${r.ratio}</td><td>0.00</td></tr>`,
    )
    .join('\n');
}

/**
 * 실제 로컬 `http.createServer`로 바운딩되는 `transport` 프록시를 생성한다.
 * - 프로덕션 `EtfPdfSyncService`는 `https://www.samsungfund.com` · `https://investments.miraeasset.com` (443)만 허용하고,
 *   프록시가 실제 Node `globalThis.fetch`로 로컬 모의 HTTP 서버(`http://127.0.0.1:<port>`)에 연결해
 *   `redirect: 'error'`, 스트리밍 gzip 압축 해제, 소켓 타임아웃, 페이싱 도착 시각을 100% 실제 TCP 위에서 검증한다.
 */
function createLoopbackMockTransport(
  localBaseUrl: string,
  overrideResponseUrl?: (reqUrl: string) => string,
): typeof fetch {
  return async (input, init) => {
    const reqUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(reqUrl);
    const targetLocal = `${localBaseUrl}${parsed.pathname}${parsed.search}`;
    const rawRes = await fetch(targetLocal, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        'x-mock-upstream-host': parsed.hostname,
      },
    });
    const finalUrl = overrideResponseUrl ? overrideResponseUrl(reqUrl) : reqUrl;
    const wrapped = new Response(rawRes.body, {
      status: rawRes.status,
      statusText: rawRes.statusText,
      headers: rawRes.headers,
    });
    Object.defineProperty(wrapped, 'url', { value: finalUrl });
    Object.defineProperty(wrapped, 'redirected', { value: rawRes.redirected });
    return wrapped;
  };
}

async function listenEphemeral(server: Server): Promise<string> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

test('415-1. [조건 1] 단일 공유 불변식 검증기(verifyEtfBasketInvariants + hasTrustedEtfBasket) 경계 및 non_equity 보수 노출 차감 검증', () => {
  // 단독 예금 미포함(STEP 0 #4 최소 허용 원칙) 확인
  assert.equal(ALLOWED_EXACT_KRW_CASH_NAMES.has('예금'), false);
  assert.equal(ALLOWED_EXACT_KRW_CASH_NAMES.has('원화예금'), true);

  // 정상: equity 0.80 + cash 0.20 = 1.00
  const ok20Cash = verifyEtfBasketInvariants({
    constituents: { '005930': 0.5, '000660': 0.3 },
    equityWeight: 0.8,
    cashWeight: 0.2,
    nonEquityWeight: 0,
  });
  assert.equal(ok20Cash.ok, true);
  assert.equal(
    hasTrustedEtfBasket(
      { '069500': { '005930': 0.5, '000660': 0.3 } },
      '069500',
      { '069500': 0.2 },
    ),
    true,
  );

  // cash > 0.20 거부
  assert.equal(
    verifyEtfBasketInvariants({
      constituents: { '005930': 0.79 },
      equityWeight: 0.79,
      cashWeight: 0.21,
      nonEquityWeight: 0,
    }).ok,
    false,
  );
  assert.equal(
    hasTrustedEtfBasket(
      { '069500': { '005930': 0.79 } },
      '069500',
      { '069500': 0.21 },
    ),
    false,
  );

  // non_equity <= 0.005 이지만 equity + cash = 0.993 < 0.995 이면 동시 불변식 위반으로 거부!
  const splitSumFail = verifyEtfBasketInvariants({
    constituents: { '005930': 0.993 },
    equityWeight: 0.993,
    cashWeight: 0,
    nonEquityWeight: 0.004,
  });
  assert.equal(splitSumFail.ok, false);
  if (!splitSumFail.ok) {
    assert.equal(splitSumFail.reasonCode, 'EQUITY_PLUS_CASH_OUT_OF_RANGE');
  }

  // non_equity = 0.0051 > 0.005 거부
  const nonEqFail = verifyEtfBasketInvariants({
    constituents: { '005930': 0.995 },
    equityWeight: 0.995,
    cashWeight: 0,
    nonEquityWeight: 0.0051,
  });
  assert.equal(nonEqFail.ok, false);

  // abs(sum(constituents) - equityWeight) > 1e-6 거부
  const mismatchEq = verifyEtfBasketInvariants({
    constituents: { '005930': 0.5, '000660': 0.5 },
    equityWeight: 0.999,
    cashWeight: 0,
    nonEquityWeight: 0,
  });
  assert.equal(mismatchEq.ok, false);

  // non_equity(0.004)가 존재할 때 절대 노출 0으로 숨기지 않고 보유분 최악 중첩으로 보수 차감되며 reclamp 후에도 보존됨을 검증
  const bookWithNonEquity: PaperAutopilotSignalBook = {
    day: '2026-12-09',
    inputsHash: 'a'.repeat(64),
    generatedAt: '2026-12-09T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['035420'],
    candidates: [
      {
        code: '035420',
        name: 'NAVER',
        kind: 'stock',
        sector: 'IT 서비스',
        heldQty: 0,
        asOfDate: '20261208',
        lastClose: 180_000,
        entryTriggerPrice: 177_300,
        breakoutOnly: false,
        stopPrice: 173_700,
        takeProfitPrice: 194_400,
        chandelierStop: null,
        atrValue: 3_000,
        relativeVolume: 1.5,
        votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
        studioEvidence: null,
        vetoed: false,
        vetoReasons: [],
        allocatedBudget: 1_000_000,
        originalAllocatedBudget: 1_000_000,
        exposureRoom: 1_000_000,
        subscribed: true,
        sources: ['watchlist'],
        reasons: ['test'],
      },
    ],
    warnings: [],
    etfBaskets: { '069500': { '005930': 0.995 } },
    etfCashWeights: { '069500': 0.001 },
    etfNonEquityWeights: { '069500': 0.004 },
    unvaluedHeldEtf: false,
    constituentSectors: { '005930': '전기·전자', '035420': 'IT 서비스' },
  };
  assert.equal(paperAutopilotSignalBookSchema.safeParse(bookWithNonEquity).success, true);
  // 보유 ETF 069500 = 1,000,000원 (005930 전기·전자만 보유, IT 서비스 노출 0원).
  // 그러나 non_equity 0.004 (= 4,000원)는 은닉되지 않고 최악 상한으로 차감되므로
  // maxPosition=1,000,000원에서 무관 섹터인 035420의 exposureRoom은 1,000,000원이 아니라 996,000원이어야 한다!
  const reclamped = reclampSignalBook(bookWithNonEquity, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 1_000_000, maxOrderAmount: 1_000_000 },
    risk: { maxPosition: 1_000_000, maxOrder: 1_000_000 },
    holdings: [{ code: '069500', value: 1_000_000, kind: 'etf' }],
    totalEquity: 20_000_000,
    availableCash: 15_000_000,
    balanceConfirmed: true,
  });
  assert.equal(reclamped.candidates[0].exposureRoom, 996_000);
  assert.equal(reclamped.candidates[0].allocatedBudget, 996_000);
});

test('415-2. [조건 2] 파생·레버리지·인버스·선물·재간접 ETF 자기정규화 착시 원천 차단 및 알파뉴머릭·선도전기 정상 통과', () => {
  const knownEtfCodes = new Set(['069500', '123310', '148020']);

  // 1) 레버리지 픽스처: KR4 선물 행이 초소형(evalA=100, 0.0001%)이고 reportedRatio가 없어
  //    단순 evalA 합산 시 100%로 자기정규화될 수 있는 악성 케이스도 비중 무관 즉시 rejected!
  const leverageRes = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    knownEtfCodes,
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 1000, evalAmount: 99_999_900, reportedRatio: null },
      { rawCode: 'KR4A016C0004', name: '코스피200지수', shares: 1, evalAmount: 100, reportedRatio: null },
    ],
  });
  assert.equal(leverageRes.status, 'rejected');
  if (leverageRes.status === 'rejected') {
    assert.equal(leverageRes.rejectReasonCode, 'DERIVATIVE_ROW_DETECTED');
  }

  // 2) 인버스 2X 실측형 픽스처(타 ETF 편입 + 음수 선물 evalA/shares) → 즉시 rejected
  const inverseRes = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    knownEtfCodes,
    rows: [
      { rawCode: '123310', name: 'TIGER 인버스', shares: 1827.31, evalAmount: 2_518_032, reportedRatio: 22.27 },
      { rawCode: 'KR4A016C0004', name: '선물2026년12월물', shares: -0.05, evalAmount: -9_992_631, reportedRatio: -88.38 },
      { rawCode: 'KRD010010001', name: '원화예금', shares: 8_787_809, evalAmount: 8_787_809, reportedRatio: 77.73 },
    ],
  });
  assert.equal(inverseRes.status, 'rejected');

  // 3) evalA 없는 shares > 0 선물/미평가 행 → 즉시 rejected
  const unvaluedFuturesRes = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 10_000_000, reportedRatio: null },
      { rawCode: '000660', name: 'SK하이닉스', shares: 5, evalAmount: null, reportedRatio: null },
    ],
  });
  assert.equal(unvaluedFuturesRes.status, 'rejected');
  if (unvaluedFuturesRes.status === 'rejected') {
    assert.equal(unvaluedFuturesRes.rejectReasonCode, 'UNVALUED_SHARES_ROW');
  }

  // 4) 재간접 ETF(파생 키워드 없는 일반 지수 ETF '148020' RISE 200을 편입) → 주식으로 오분류하지 않고 즉시 rejected!
  const fofRes = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    knownEtfCodes,
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 500, evalAmount: 80_000_000, reportedRatio: 80 },
      { rawCode: '148020', name: 'RISE 200', shares: 500, evalAmount: 20_000_000, reportedRatio: 20 },
    ],
  });
  assert.equal(fofRes.status, 'rejected');
  if (fofRes.status === 'rejected') {
    assert.equal(fofRes.rejectReasonCode, 'FUND_OF_FUNDS_CONSTITUENT');
  }

  // 5) reported_ratio 합계 [99.5, 100.5] 이탈 및 evalA 대비 괴리 > 0.01 거부
  const ratioSumFail = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 100_000_000, reportedRatio: 200.0 },
    ],
  });
  assert.equal(ratioSumFail.status, 'rejected');
  if (ratioSumFail.status === 'rejected') {
    assert.equal(ratioSumFail.rejectReasonCode, 'REPORTED_RATIO_SUM_OUT_OF_RANGE');
  }

  const ratioDivergenceFail = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 60_000_000, reportedRatio: 58.0 },
      { rawCode: '000660', name: 'SK하이닉스', shares: 100, evalAmount: 40_000_000, reportedRatio: 42.0 },
    ],
  });
  assert.equal(ratioDivergenceFail.status, 'rejected');
  if (ratioDivergenceFail.status === 'rejected') {
    assert.equal(ratioDivergenceFail.rejectReasonCode, 'RATIO_EVAL_DIVERGENCE');
  }

  // 6) 실제 KRX 상장주 '007610'(선도전기) 및 영숫자 신규 상장주 '0126Z0'(삼성에피스홀딩스) 오탐 0건 확인
  const validEdgeStocks = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261209',
    refDay: '20261209',
    rows: [
      { rawCode: '007610', name: '선도전기', shares: 100, evalAmount: 50_000_000, reportedRatio: 50.0 },
      { rawCode: '0126Z0', name: '삼성에피스홀딩스', shares: 100, evalAmount: 49_500_000, reportedRatio: 49.5 },
      { rawCode: 'KRD010010001', name: '원화예금', shares: 500_000, evalAmount: 500_000, reportedRatio: 0.5 },
    ],
  });
  assert.equal(validEdgeStocks.status, 'verified');
});

test('415-3. [조건 3] 현금 NFKC·trim 완전 일치 허용 및 외화예금·선물증거금·REPO·MMF·미수금·미지급금·단독 예금 개별 차단 증명', () => {
  // NFKC 전각/공백 정규화 후 완전 일치 현금 허용
  for (const allowedCash of [
    { rawCode: 'KRD010010001', name: '설정현금' },
    { rawCode: '', name: '  원화예금  ' },
    { rawCode: '', name: '원화현금' },
    { rawCode: '', name: '현금' },
    { rawCode: '', name: '　ＫＲＷ　' }, // 전각 공백 + 전각 KRW -> NFKC+trim -> 'KRW'
  ]) {
    const c = classifyEtfPdfRow(allowedCash);
    assert.equal(c.kind, 'cash', `expected cash for ${JSON.stringify(allowedCash)}`);
  }

  // 필수 차단 6종 + 단독 '예금' 각각 개별 단위 테스트 증명
  const disallowedCases: Array<{
    label: string;
    rawCode: string;
    name: string;
    expectedClass: 'non_equity' | 'derivative';
  }> = [
    { label: '외화예금', rawCode: '', name: '외화예금', expectedClass: 'non_equity' },
    { label: '선물증거금', rawCode: '', name: '선물증거금', expectedClass: 'derivative' },
    { label: 'REPO', rawCode: '', name: 'REPO', expectedClass: 'non_equity' },
    { label: 'MMF', rawCode: '', name: 'MMF', expectedClass: 'non_equity' },
    { label: '미수금', rawCode: '', name: '미수금', expectedClass: 'non_equity' },
    { label: '미지급금', rawCode: '', name: '미지급금', expectedClass: 'non_equity' },
    { label: '단독 예금', rawCode: '', name: '예금', expectedClass: 'non_equity' },
  ];

  for (const item of disallowedCases) {
    const classified = classifyEtfPdfRow({ rawCode: item.rawCode, name: item.name });
    assert.equal(classified.kind, item.expectedClass, `${item.label}: classifyEtfPdfRow`);
    assert.notEqual(classified.kind, 'cash', `${item.label}: must NEVER be cash`);

    // 2% 비중으로 포함될 때(또는 선물증거금은 0.01%여도) 절대 cash_weight로 흡수되지 않고 rejected 처리됨을 증명
    const snap = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 1000, evalAmount: 98_000_000, reportedRatio: 98.0 },
        { rawCode: item.rawCode, name: item.name, shares: 0, evalAmount: 2_000_000, reportedRatio: 2.0 },
      ],
    });
    assert.equal(snap.status, 'rejected', `${item.label}: snapshot must be rejected`);
    assert.equal(snap.cashWeight, 0, `${item.label}: cashWeight must remain 0`);
  }
});

test(
  '415-4. [조건 4] evalA/reported_ratio 0행·음수·혼용·중복 방어, SQLite CHECK(weight > 0) 무결성, 노출 원값 유지 및 etfCashWeights 하위호환 회귀',
  withTempStore((store) => {
    // 1) 일부 행만 evalA 존재(혼용) → rejected
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 10, evalAmount: 50_000_000, reportedRatio: 50 },
          { rawCode: '000660', name: 'SK하이닉스', shares: 0, evalAmount: null, reportedRatio: 50 },
        ],
      }).status,
      'rejected',
    );

    // 2) 음수 evalA / NaN / Infinity / sum(evalA)=0 / 중복 6자리 코드 → 즉시 rejected
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 10, evalAmount: 101_000_000, reportedRatio: null },
          { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: -1_000_000, reportedRatio: null },
        ],
      }).status,
      'rejected',
    );
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 10, evalAmount: Number.NaN, reportedRatio: null },
        ],
      }).status,
      'rejected',
    );
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 0, evalAmount: 0, reportedRatio: null },
        ],
      }).status,
      'rejected',
    );
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 10, evalAmount: 50_000_000, reportedRatio: 50 },
          { rawCode: '005930', name: '삼성전자', shares: 10, evalAmount: 50_000_000, reportedRatio: 50 },
        ],
      }).status,
      'rejected',
    );

    // 3) evalA === 0 & shares > 0 주식 행 → rejected; evalA === 0 & shares === 0 행 → 제외 후 기록
    const zeroEvalWithShares = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 100_000_000, reportedRatio: 100 },
        { rawCode: '000660', name: 'SK하이닉스', shares: 1, evalAmount: 0, reportedRatio: 0 },
      ],
    });
    assert.equal(zeroEvalWithShares.status, 'rejected');
    if (zeroEvalWithShares.status === 'rejected') {
      assert.equal(zeroEvalWithShares.rejectReasonCode, 'ZERO_WEIGHT_POSITIVE_SHARES');
    }

    const zeroEvalZeroShares = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 90_000_000, reportedRatio: 90 },
        { rawCode: '000660', name: 'SK하이닉스', shares: 0, evalAmount: 0, reportedRatio: 0 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: 10_000_000, reportedRatio: 10 },
      ],
    });
    assert.equal(zeroEvalZeroShares.status, 'verified');
    if (zeroEvalZeroShares.status === 'verified') {
      assert.equal(zeroEvalZeroShares.excludedZeroRowCount, 1);
      assert.equal(zeroEvalZeroShares.constituents.length, 1);
      assert.equal(zeroEvalZeroShares.equityWeight, 0.9);
      assert.equal(zeroEvalZeroShares.cashWeight, 0.1);
      // 합계 1로 재정규화하지 않고 원값 0.9 그대로 유지 확인!
      assert.equal(zeroEvalZeroShares.constituents[0].weight, 0.9);
    }

    // 4) reported_ratio 전용 모드에서도 ratio === 0 & shares > 0 거부, ratio === 0 & shares === 0 제외 후 SQLite CHECK 위반 없이 INSERT 성공 증명
    assert.equal(
      validateAndNormalizeEtfPdfRows({
        asOfDate: '20261209',
        rows: [
          { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: null, reportedRatio: 100 },
          { rawCode: '000660', name: 'SK하이닉스', shares: 2, evalAmount: null, reportedRatio: 0 },
        ],
      }).status,
      'rejected',
    );

    const ratioOnlyValid = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: null, reportedRatio: 85 },
        { rawCode: '035420', name: 'NAVER', shares: 0, evalAmount: null, reportedRatio: 0 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: null, reportedRatio: 15 },
      ],
    });
    assert.equal(ratioOnlyValid.status, 'verified');
    if (ratioOnlyValid.status === 'verified') {
      assert.equal(ratioOnlyValid.excludedZeroRowCount, 1);
      const saved = store.saveEtfConstituentSnapshot({
        status: 'verified',
        etfCode: '069500',
        asOfDate: ratioOnlyValid.asOfDate,
        sourceKind: 'kodex_api',
        constituents: ratioOnlyValid.constituents,
        excludedZeroRowCount: ratioOnlyValid.excludedZeroRowCount,
        equityWeight: ratioOnlyValid.equityWeight,
        cashWeight: ratioOnlyValid.cashWeight,
        nonEquityWeight: ratioOnlyValid.nonEquityWeight,
        payloadSha256: 'b'.repeat(64),
        fetchedAt: '2026-12-09T08:00:00.000Z',
      });
      assert.equal(saved.snapshot.constituentCount, 1);
      assert.equal(store.getEtfConstituents(saved.snapshot.id)[0].weight, 0.85);
    }

    // 5) etfCashWeights 미존재 기존 PaperAutopilotSignalBook 입력의 100% 동일 동작 회귀 증명
    const legacyCandidate = {
      code: '005930',
      name: '삼성전자',
      kind: 'stock' as const,
      sector: '전기·전자',
      heldQty: 0,
      asOfDate: '20261208',
      lastClose: 70_000,
      entryTriggerPrice: 68_950,
      breakoutOnly: false,
      stopPrice: 67_550,
      takeProfitPrice: 75_600,
      chandelierStop: null,
      atrValue: 1_200,
      relativeVolume: 1.4,
      votes: { trend: 1 as const, squeeze: 1 as const, meanReversion: 0 as const, breakout: 1 as const, studio: 0 as const, totalScore: 3 },
      studioEvidence: null,
      vetoed: false,
      vetoReasons: [],
      allocatedBudget: 1_000_000,
      originalAllocatedBudget: 1_000_000,
      exposureRoom: 1_500_000,
      subscribed: true,
      sources: ['watchlist' as const],
      reasons: ['legacy'],
    };
    const allocWithoutField = allocateSignalBookBudgets({
      candidates: [legacyCandidate],
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 2_000_000, maxOrderAmount: 1_000_000 },
      risk: { maxPosition: 2_000_000, maxOrder: 1_000_000 },
      cautiousMacro: false,
      holdings: [{ code: '069500', value: 1_000_000, kind: 'etf' }],
      etfBaskets: { '069500': { '005930': 0.5, '000660': 0.5 } },
      unvaluedHeldEtf: false,
      resolveSector: () => '전기·전자',
      totalEquity: 20_000_000,
      availableCash: 15_000_000,
      balanceConfirmed: true,
    });
    assert.deepEqual(allocWithoutField, [{ exposureRoom: 1_000_000, allocatedBudget: 1_000_000 }]);

    // 반면 equity 0.85 + cash 0.15 ETF 보유(1,000,000원) 시 005930 노출은 850,000원(원값 그대로, 현금 150,000원 노출=0)이므로
    // maxPosition=2,000,000원에서 005930의 잔여 한도는 2,000,000 - 850,000 = 1,150,000원!
    const allocWithCashField = allocateSignalBookBudgets({
      candidates: [legacyCandidate],
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 2_000_000, maxOrderAmount: 1_500_000 },
      risk: { maxPosition: 2_000_000, maxOrder: 1_500_000 },
      cautiousMacro: false,
      holdings: [{ code: '069500', value: 1_000_000, kind: 'etf' }],
      etfBaskets: { '069500': { '005930': 0.85 } },
      etfCashWeights: { '069500': 0.15 },
      unvaluedHeldEtf: false,
      resolveSector: () => '전기·전자',
      totalEquity: 20_000_000,
      availableCash: 15_000_000,
      balanceConfirmed: true,
    });
    assert.deepEqual(allocWithCashField, [{ exposureRoom: 1_150_000, allocatedBudget: 1_150_000 }]);
  }),
);

test(
  '415-5. [조건 5] SQLite 3-테이블(schema_version=1), payload_sha256 멱등 갱신, rejected 시 직전 verified 보존, 결정론적 최신 선택, prune 후 고아 행 0건',
  withTempStore((store, dir) => {
    const rawDb = new DatabaseSync(join(dir, 'workspace.sqlite'));
    try {
      const ver = rawDb.prepare('SELECT schema_version FROM workspace WHERE id = 1').get() as {
        schema_version: number;
      };
      assert.equal(ver.schema_version, 1);

      const tables = new Set(
        (
          rawDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      assert.equal(tables.has('etf_constituent_snapshots'), true);
      assert.equal(tables.has('etf_constituents'), true);
      assert.equal(tables.has('etf_source_mappings'), true);
    } finally {
      rawDb.close();
    }

    // 1) 최초 verified 적재 + 동일 payload_sha256 재적재 시 snapshot_id 보존 및 fetched_at만 원자 갱신
    const shaA = '1'.repeat(64);
    const first = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261208',
      sourceKind: 'kodex_api',
      constituents: [
        { code: '005930', name: '삼성전자', weight: 0.6, shares: 100, evalAmount: 600, reportedRatio: 60 },
        { code: '000660', name: 'SK하이닉스', weight: 0.39, shares: 50, evalAmount: 390, reportedRatio: 39 },
      ],
      equityWeight: 0.99,
      cashWeight: 0.01,
      nonEquityWeight: 0,
      payloadSha256: shaA,
      syncRunId: 'run-1',
      fetchedAt: '2026-12-08T08:00:00.000Z',
    });
    assert.equal(first.action, 'inserted');

    const refreshed = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261208',
      sourceKind: 'kodex_api',
      constituents: [
        { code: '005930', name: '삼성전자', weight: 0.6, shares: 100, evalAmount: 600, reportedRatio: 60 },
        { code: '000660', name: 'SK하이닉스', weight: 0.39, shares: 50, evalAmount: 390, reportedRatio: 39 },
      ],
      equityWeight: 0.99,
      cashWeight: 0.01,
      nonEquityWeight: 0,
      payloadSha256: shaA,
      syncRunId: 'run-2',
      fetchedAt: '2026-12-09T08:00:00.000Z',
    });
    assert.equal(refreshed.action, 'refreshed_unchanged');
    assert.equal(refreshed.snapshot.id, first.snapshot.id);
    assert.equal(refreshed.snapshot.fetchedAt, '2026-12-09T08:00:00.000Z');
    assert.equal(refreshed.snapshot.syncRunId, 'run-2');

    // 2) 후속 rejected 저장 시 직전 verified 절대 미삭제
    const rej = store.saveEtfConstituentSnapshot({
      status: 'rejected',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      payloadSha256: '2'.repeat(64),
      rejectReason: 'UPSTREAM_HTTP_ERROR',
      fetchedAt: '2026-12-09T09:00:00.000Z',
    });
    assert.equal(rej.action, 'recorded_rejected');
    const latestAfterReject = store.getLatestVerifiedEtfSnapshot('069500');
    assert.ok(latestAfterReject);
    assert.equal(latestAfterReject.id, first.snapshot.id);
    assert.equal(latestAfterReject.constituents.length, 2);

    // 3) 결정론적 최신 선택: 동일 as_of_date에서 공식 원천(kodex_api/tiger_ajax)이 더 늦게 수집된 kis_api보다 우선!
    store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261208',
      sourceKind: 'kis_api',
      constituents: [
        { code: '005930', name: '삼성전자', weight: 1.0, shares: null, evalAmount: null, reportedRatio: 100 },
      ],
      equityWeight: 1.0,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: '3'.repeat(64),
      fetchedAt: '2026-12-09T23:59:00.000Z', // kodex_api보다 더 최신 fetched_at
    });
    const chosen = store.getLatestVerifiedEtfSnapshot('069500');
    assert.ok(chosen);
    assert.equal(chosen.sourceKind, 'kodex_api');

    // 4) PRAGMA foreign_keys = OFF 상태에서도 prune(verified 10, rejected 5)이 명시적 자식→부모 삭제로 고아 행 0건을 보장함을 증명
    const internalDb = (store as unknown as { db: DatabaseSync }).db;
    internalDb.exec('PRAGMA foreign_keys = OFF');
    try {
      for (let dayNum = 1; dayNum <= 14; dayNum++) {
        const ymd = `202611${String(dayNum).padStart(2, '0')}`;
        store.saveEtfConstituentSnapshot({
          status: 'verified',
          etfCode: '102110',
          asOfDate: ymd,
          sourceKind: 'tiger_ajax',
          constituents: [
            { code: '005930', name: '삼성전자', weight: 0.55, shares: 10, evalAmount: 550, reportedRatio: 55 },
            { code: '000660', name: 'SK하이닉스', weight: 0.45, shares: 10, evalAmount: 450, reportedRatio: 45 },
          ],
          equityWeight: 1.0,
          cashWeight: 0,
          nonEquityWeight: 0,
          payloadSha256: String(dayNum).padStart(64, 'a'),
          fetchedAt: `2026-11-${String(dayNum).padStart(2, '0')}T08:00:00.000Z`,
        });
      }
      for (let i = 1; i <= 8; i++) {
        store.saveEtfConstituentSnapshot({
          status: 'rejected',
          etfCode: '102110',
          asOfDate: '20261115',
          sourceKind: 'tiger_ajax',
          payloadSha256: String(i).padStart(64, 'e'),
          rejectReason: `FAIL_${i}`,
          fetchedAt: `2026-11-15T0${i}:00:00.000Z`,
        });
      }

      const vCnt = (
        internalDb
          .prepare(
            "SELECT COUNT(*) AS cnt FROM etf_constituent_snapshots WHERE etf_code = '102110' AND source_kind = 'tiger_ajax' AND status = 'verified'",
          )
          .get() as { cnt: number }
      ).cnt;
      const rCnt = (
        internalDb
          .prepare(
            "SELECT COUNT(*) AS cnt FROM etf_constituent_snapshots WHERE etf_code = '102110' AND source_kind = 'tiger_ajax' AND status = 'rejected'",
          )
          .get() as { cnt: number }
      ).cnt;
      assert.equal(vCnt, 10);
      assert.equal(rCnt, 5);
      assert.equal(store.getLatestVerifiedEtfSnapshot('102110')?.asOfDate, '20261114');
      assert.equal(store.countOrphanEtfConstituents(), 0);
    } finally {
      internalDb.exec('PRAGMA foreign_keys = ON');
    }
  }),
);

test(
  '415-6. [조건 6] 신선도 TTL(checkCalendarFreshness·미래일·2거래일·7일 벽시계) 및 장기 연휴(8~10일) 직후 첫 장전 prevTradingDay 1회 폴백 복구 증명',
  withTempStore(async (store) => {
    // 1) 미검증 달력 연도(2028) 즉시 만료(Fail-Closed)
    const staleCal = evaluateEtfSnapshotFreshness(
      { asOfDate: '20271230', fetchedAt: '2027-12-30T08:00:00.000Z' },
      { refDay: '20280103', nowMs: Date.parse('2028-01-03T08:00:00+09:00') },
    );
    assert.equal(staleCal.fresh, false);
    assert.equal(staleCal.reason, 'calendar_stale');

    // 2) 미래 기준일(as_of_date > refDay) 즉시 거부(STEP 0 #3 결과 고정)
    const futureAsOf = evaluateEtfSnapshotFreshness(
      { asOfDate: '20261210', fetchedAt: '2026-12-09T16:00:00+09:00' },
      { refDay: '20261209', nowMs: Date.parse('2026-12-09T18:00:00+09:00') },
    );
    assert.equal(futureAsOf.fresh, false);
    assert.equal(futureAsOf.reason, 'future_as_of_date');

    // 3) 경과 거래일 2일 이하 신선, 3거래일 만료
    assert.equal(
      evaluateEtfSnapshotFreshness(
        { asOfDate: '20261207', fetchedAt: '2026-12-07T16:00:00+09:00' },
        { refDay: '20261209', nowMs: Date.parse('2026-12-09T08:30:00+09:00') },
      ).fresh,
      true,
    );
    const threeTradingDays = evaluateEtfSnapshotFreshness(
      { asOfDate: '20261207', fetchedAt: '2026-12-07T16:00:00+09:00' },
      { refDay: '20261210', nowMs: Date.parse('2026-12-10T08:30:00+09:00') },
    );
    assert.equal(threeTradingDays.fresh, false);
    assert.equal(threeTradingDays.reason, 'trading_days_exceeded');

    // 4) 장기 연휴(8~10일 벽시계 경과) 복원력 증명:
    //    2026 설 연휴(02-14 토 ~ 02-18 수 휴장) 직후 첫 개장일(2026-02-19 목, 직전 거래일 2026-02-13 금):
    //    벽시계가 9일(> 7d) 경과해 만료(wall_clock_expired)된 스냅샷이 첫 장전 수집 시
    //    당일 PDF 빈 응답 → prevTradingDay(20260213) 1회 폴백 조회 → 동일 payload_sha256의 fetched_at 갱신으로 즉시 복구됨을 증명!
    const targetOpenDay = '20260219';
    const prevOpenIso = previousKrxTradingDay(targetOpenDay)!;
    const prevOpenCompact = prevOpenIso.replaceAll('-', '');
    assert.equal(prevOpenCompact, '20260213');

    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
      { code: '005930', name: '삼성전자', sector: '전기·전자' },
    ]);

    const preOpenNowMs = Date.parse('2026-02-19T08:15:00+09:00');
    const nineDaysAgoIso = new Date(preOpenNowMs - 9 * 86_400_000).toISOString();

    const mockServer = createServer((req, res) => {
      const u = new URL(req.url!, 'http://127.0.0.1');
      if (u.pathname === '/api/v1/kodex/product.do') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([{ fId: '2ETF01', stkTicker: '069500', fNm: 'KODEX 200', gijunYMD: prevOpenCompact }]),
        );
        return;
      }
      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF01.do') {
        const gijun = u.searchParams.get('gijunYMD');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (gijun === targetOpenDay) {
          // 장전 당일 PDF 아직 미공시(빈 배열)
          res.end(JSON.stringify({ pdf: { list: [] } }));
          return;
        }
        if (gijun === prevOpenCompact) {
          res.end(
            JSON.stringify({
              gijunYMD: prevOpenCompact,
              stkTicker: '069500',
              fId: '2ETF01',
              pdf: {
                gijunYMD: prevOpenCompact,
                list: [
                  { itmNo: '005930', secNm: '삼성전자', applyQ: 1000, evalA: 99_000_000, ratio: 99.0 },
                  { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 1_000_000, ratio: 1.0 },
                ],
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    const mockBase = await listenEphemeral(mockServer);
    try {
      // 먼저 직전 거래일(2026-02-13) 시점에 스냅샷을 수집한 뒤, 9일 벽시계 경과 상태를 재현하기 위해 fetchedAt을 9일 전으로 고정
      let currentClockMs = Date.parse('2026-02-13T16:30:00+09:00');
      const svc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(mockBase),
        now: () => currentClockMs,
        hostPacingMs: 0,
      });

      const preHolidaySync = await svc.sync({
        codes: ['069500'],
        targetDate: prevOpenCompact,
        trigger: 'post_close',
      });
      assert.equal(preHolidaySync.verifiedCount, 1);
      const initialSnap = store.getLatestVerifiedEtfSnapshot('069500')!;
      const initialSnapId = initialSnap.id;

      // 8~10일 장기 연휴(9일 경과 > 7d 벽시계 TTL) 상황을 동일 payload_sha256의 fetched_at=9일 전으로 설정해 재현
      store.saveEtfConstituentSnapshot({
        status: 'verified',
        etfCode: '069500',
        asOfDate: initialSnap.asOfDate,
        sourceKind: 'kodex_api',
        constituents: initialSnap.constituents,
        equityWeight: initialSnap.equityWeight,
        cashWeight: initialSnap.cashWeight,
        nonEquityWeight: initialSnap.nonEquityWeight,
        payloadSha256: initialSnap.payloadSha256,
        fetchedAt: nineDaysAgoIso,
      });

      // 연휴 직후 첫 장전(2026-02-19 08:15 KST): 벽시계 9일 경과로 만료 상태 확인!
      currentClockMs = preOpenNowMs;
      const beforeRecovery = resolveFreshVerifiedEtfBasketSync({
        store,
        etfCode: '069500',
        refDay: targetOpenDay,
        nowMs: currentClockMs,
      });
      assert.equal(beforeRecovery.ok, false);
      if (!beforeRecovery.ok) {
        assert.equal(beforeRecovery.reason, 'wall_clock_expired');
      }

      // 장전 수집 실행 → 당일 빈 응답 → prevTradingDay 1회 폴백 → 동일 payload_sha256의 fetched_at 갱신으로 즉시 신선 복구!
      const recoverySync = await svc.sync({
        codes: ['069500'],
        targetDate: targetOpenDay,
        trigger: 'pre_open',
      });
      assert.equal(recoverySync.verifiedCount, 1);
      assert.equal(recoverySync.results[0].usedPrevTradingDayFallback, true);
      assert.equal(recoverySync.results[0].action, 'refreshed_unchanged');
      assert.equal(recoverySync.results[0].snapshotId, initialSnapId);

      const afterRecovery = resolveFreshVerifiedEtfBasketSync({
        store,
        etfCode: '069500',
        refDay: targetOpenDay,
        nowMs: currentClockMs,
      });
      assert.equal(afterRecovery.ok, true);
      if (afterRecovery.ok) {
        assert.equal(afterRecovery.asOfDate, prevOpenCompact);
        assert.equal(afterRecovery.weights.get('005930'), 0.99);
        assert.equal(afterRecovery.cashWeight, 0.01);
      }
    } finally {
      mockServer.close();
    }
  }),
);

test(
  '415-7. [조건 7] 4대 대표 픽스처(069500·229200·091160·102110), fId 정규식 방어, 응답 결속·캐시 무효화 재조회, TIGER 절삭(listCnt=500·totCnt) 및 KR7 ISIN 부재 미지원',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
      { code: '229200', name: 'KODEX 코스닥150', isin: 'KR7229200001', kind: 'etf' },
      { code: '091160', name: 'KODEX 반도체', isin: 'KR7091160002', kind: 'etf' },
      { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
      { code: '232080', name: 'TIGER 코스닥150', isin: 'KR6232080002', kind: 'etf' }, // KR7 위반!
      { code: '148020', name: 'RISE 200', isin: 'KR7148020001', kind: 'etf' }, // 미지원 운용사
      { code: '005930', name: '삼성전자', sector: '전기·전자' },
      { code: '000660', name: 'SK하이닉스', sector: '전기·전자' },
      { code: '0126Z0', name: '삼성에피스홀딩스', sector: '제약' },
      { code: '247540', name: '에코프로비엠', sector: '전기·전자' },
    ]);

    let tigerMode: 'normal' | 'truncated_500' | 'totcnt_mismatch' | 'wrong_isin' | 'malformed_html' = 'normal';
    let kodex091160Mode: 'bad_fid_injection' | 'wrong_body_ticker' | 'normal' = 'normal';

    // 069500에 만료된 구 캐시 fId('2ETF99' -> 404 반환)를 미리 심어 캐시 무효화 및 product.do 재조회 복구를 동시 검증!
    store.saveEtfSourceMapping({
      etfCode: '069500',
      sourceKind: 'kodex_api',
      externalId: '2ETF99',
      isin: 'KR7069500007',
      etfName: 'KODEX 200',
      nowIso: '2026-12-01T00:00:00.000Z',
    });

    const mockServer = createServer(async (req, res) => {
      const u = new URL(req.url!, 'http://127.0.0.1');
      if (u.pathname === '/api/v1/kodex/product.do') {
        const srch = u.searchParams.get('srchVal');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (srch === '069500') {
          res.end(JSON.stringify([{ fId: '2ETF01', stkTicker: '069500', fNm: 'KODEX 200' }]));
          return;
        }
        if (srch === '229200') {
          res.end(JSON.stringify([{ fId: '2ETF54', stkTicker: '229200', fNm: 'KODEX 코스닥150' }]));
          return;
        }
        if (srch === '091160') {
          const fId = kodex091160Mode === 'bad_fid_injection' ? '../evil' : '2ETF07';
          res.end(JSON.stringify([{ fId, stkTicker: '091160', fNm: 'KODEX 반도체' }]));
          return;
        }
        res.end(JSON.stringify([]));
        return;
      }

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF99.do') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF01.do') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            gijunYMD: '20261209',
            stkTicker: '069500',
            fId: '2ETF01',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 6993, evalA: 550_000_000, ratio: 55.0 },
                { itmNo: '000660', secNm: 'SK하이닉스', applyQ: 824, evalA: 440_000_000, ratio: 44.0 },
                { itmNo: '0126Z0', secNm: '삼성에피스홀딩스', applyQ: 8, evalA: 5_000_000, ratio: 0.5 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 5_000_000, ratio: 0.5 },
              ],
            },
          }),
        );
        return;
      }

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF54.do') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            gijunYMD: '20261209',
            stkTicker: '229200',
            fId: '2ETF54',
            pdf: {
              list: [
                { itmNo: '247540', secNm: '에코프로비엠', applyQ: 500, evalA: 98_000_000, ratio: 98.0 },
                { itmNo: 'KRD010010001', secNm: '설정현금', applyQ: 0, evalA: 2_000_000, ratio: 2.0 },
              ],
            },
          }),
        );
        return;
      }

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF07.do') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            gijunYMD: '20261209',
            stkTicker: kodex091160Mode === 'wrong_body_ticker' ? '999999' : '091160',
            fId: '2ETF07',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 1000, evalA: 50_000_000, ratio: 50.0 },
                { itmNo: '000660', secNm: 'SK하이닉스', applyQ: 500, evalA: 49_500_000, ratio: 49.5 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 },
              ],
            },
          }),
        );
        return;
      }

      if (u.pathname === '/tigeretf/ko/product/search/detail/pdfListAjax.ajax') {
        const accept = req.headers.accept ?? '';
        if (accept.includes('application/json')) {
          res.writeHead(200, { 'Content-Type': 'application/json;charset=UTF-8' });
          if (tigerMode === 'wrong_isin') {
            res.end(
              JSON.stringify({
                rtnData: {
                  ksdFund: 'KR7999999999',
                  fixDate: '20261208',
                  totCnt: 2,
                  paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
                },
              }),
            );
            return;
          }
          if (tigerMode === 'truncated_500') {
            res.end(
              JSON.stringify({
                rtnData: {
                  ksdFund: 'KR7102110004',
                  fixDate: '20261208',
                  totCnt: 500,
                  paginationInfo: { totalRecordCount: 500, totalPageCount: 2 },
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                fixDate: '20261208',
                totCnt: tigerMode === 'totcnt_mismatch' ? 5 : 3,
                paginationInfo: {
                  totalRecordCount: tigerMode === 'totcnt_mismatch' ? 5 : 3,
                  totalPageCount: 1,
                },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html;charset=UTF-8' });
        if (tigerMode === 'malformed_html') {
          res.end('<tr data-tot-cnt="3"><td>005930</td><td>컬럼부족</td></tr>');
          return;
        }
        res.end(
          buildTigerHtmlRows(
            [
              { code: '005930', name: '삼성전자', shares: '6,993', evalA: '600,000,000', ratio: '60.00' },
              { code: '000660', name: 'SK하이닉스', shares: '824', evalA: '394,600,000', ratio: '39.46' },
              { code: 'KRD010010001', name: '원화예금', shares: '5,400,000', evalA: '5,400,000', ratio: '0.54' },
            ],
            tigerMode === 'totcnt_mismatch' ? 5 : 3,
          ),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const mockBase = await listenEphemeral(mockServer);
    try {
      const svc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(mockBase),
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 0,
      });

      // 1) 4대 대표 ETF + KR7 위반 TIGER(232080) + 미지원 RISE(148020) 일괄 수집
      const summary = await svc.sync({
        codes: ['069500', '229200', '091160', '102110', '232080', '148020'],
        targetDate: '20261209',
      });
      assert.equal(summary.verifiedCount, 4);
      assert.equal(summary.unsupportedCount, 2);
      assert.equal(summary.rejectedCount, 0);

      // 069500 캐시 fId('2ETF99' 404) 무효화 후 '2ETF01'로 갱신되었는지 검증
      assert.equal(store.getEtfSourceMapping('069500', 'kodex_api')?.externalId, '2ETF01');
      assert.equal(
        summary.results.find((r) => r.code === '232080')?.reasonCode,
        'MISSING_OR_INVALID_KR7_ISIN',
      );
      assert.equal(
        summary.results.find((r) => r.code === '148020')?.reasonCode,
        'UNSUPPORTED_ISSUER',
      );

      // 2) 비신뢰 fId('../evil') 주입 시 URL 조립 전 즉시 rejected 차단
      store.deleteEtfSourceMapping('091160', 'kodex_api');
      kodex091160Mode = 'bad_fid_injection';
      const badFidRes = await svc.sync({ codes: ['091160'], targetDate: '20261209' });
      assert.equal(badFidRes.results[0].outcome, 'rejected');
      assert.equal(badFidRes.results[0].reasonCode, 'INVALID_KODEX_FID');
      // 직전 verified 스냅샷은 그대로 보존되어야 함!
      assert.equal(store.getLatestVerifiedEtfSnapshot('091160')?.constituentCount, 2);

      // 2-b) KODEX 캐시 fId 상태에서 응답 본문 티커 불일치 시 rejected 및 캐시 영구 무효화 검증
      store.saveEtfSourceMapping({
        etfCode: '091160',
        sourceKind: 'kodex_api',
        externalId: '2ETF07',
        isin: 'KR7091160002',
        etfName: 'KODEX 반도체',
        nowIso: '2026-12-09T00:00:00.000Z',
      });
      kodex091160Mode = 'wrong_body_ticker';
      const wrongTickerRes = await svc.sync({ codes: ['091160'], targetDate: '20261209' });
      assert.equal(wrongTickerRes.results[0].outcome, 'rejected');
      assert.equal(wrongTickerRes.results[0].reasonCode, 'SOURCE_BINDING_MISMATCH');
      assert.equal(store.getEtfSourceMapping('091160', 'kodex_api'), null);

      // 3) TIGER 절삭(listCnt=500 도달), 총건수 불일치, 비정상 HTML 테이블, 응답 ISIN 불일치 각각 rejected 및 매핑 무효화 검증
      for (const [mode, expectedCode] of [
        ['truncated_500', 'TRUNCATED_RESPONSE'],
        ['totcnt_mismatch', 'TRUNCATED_RESPONSE'],
        ['malformed_html', 'MALFORMED_HTML_TABLE'],
        ['wrong_isin', 'SOURCE_BINDING_MISMATCH'],
      ] as const) {
        tigerMode = mode;
        const r = await svc.sync({ codes: ['102110'], targetDate: '20261209' });
        assert.equal(r.results[0].outcome, 'rejected', mode);
        assert.equal(r.results[0].reasonCode, expectedCode, mode);
      }
      assert.equal(store.getEtfSourceMapping('102110', 'tiger_ajax'), null);
    } finally {
      mockServer.close();
    }
  }),
);

test(
  '415-8. [조건 8] 실제 모의 HTTP 서버 보안 가드(allowlist·302 차단·1MiB gzip 폭탄·타임아웃·Content-Type·300ms 페이싱) 및 HTTP 라우트(403/400/409/마스킹)·MarketDataSync 비치명 연계·CLI 검증',
  withTempStore(async (store, dir) => {
    // 1) 고정 HTTPS + 443 allowlist 단위 검증
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://www.samsungfund.com/api/v1/kodex/product.do'), true);
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://investments.miraeasset.com:443/tigeretf/x'), true);
    assert.equal(isAllowedEtfPdfUpstreamUrl('http://www.samsungfund.com/api/v1/kodex/product.do'), false);
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://www.samsungfund.com:8443/api/v1/kodex/product.do'), false);
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://user:pass@www.samsungfund.com/api'), false);
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://evil.samsungfund.com/api'), false);
    assert.equal(isAllowedEtfPdfUpstreamUrl('https://127.0.0.1/api'), false);

    // 60개 ETF 마스터 시딩(우선순위 배정 50개 상한 검증용)
    const manyEtfRows: Array<{ code: string; name: string; isin: string; kind: 'etf' | 'stock'; sector?: string }> = [
      { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
      { code: '229200', name: 'KODEX 코스닥150', isin: 'KR7229200001', kind: 'etf' },
      { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
    ];
    for (let i = 1; i <= 58; i++) {
      const code = `30${String(i).padStart(4, '0')}`;
      manyEtfRows.push({
        code,
        name: `KODEX 테스트ETF${i}`,
        isin: `KR7${code}001`,
        kind: 'etf',
      });
    }
    seedMasters(store, manyEtfRows);

    // 2) 실제 모의 HTTP 서버 보안 가드(302 redirect, gzip 1MiB 초과 폭탄, 타임아웃, Content-Type 불일치, 호스트당 페이싱)
    let serverScenario:
      | 'redirect_302'
      | 'gzip_bomb_product'
      | 'broken_json'
      | 'hang_timeout'
      | 'html_429_ct'
      | 'pacing_ok' = 'redirect_302';
    const samsungArrivalTimes: number[] = [];
    // 압축 시 ~6 KiB이나 압축 해제 시 1.5 MiB(> 1 MiB)로 팽창하는 실제 gzip 페이로드
    const oversizedJson = JSON.stringify({
      padding: 'A'.repeat(1_550_000),
      list: [],
    });
    const gzippedBomb = gzipSync(Buffer.from(oversizedJson, 'utf8'));
    assert.ok(gzippedBomb.byteLength < 30_000);

    const secServer = createServer((req, res) => {
      if (req.headers['x-mock-upstream-host'] === 'www.samsungfund.com') {
        samsungArrivalTimes.push(Date.now());
      }
      if (serverScenario === 'redirect_302') {
        res.writeHead(302, { Location: 'https://evil.example/leak' });
        res.end();
        return;
      }
      if (serverScenario === 'gzip_bomb_product') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        });
        res.end(gzippedBomb);
        return;
      }
      if (serverScenario === 'broken_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"broken_json": [1, 2, ');
        return;
      }
      if (serverScenario === 'hang_timeout') {
        // 응답을 끝내지 않고 소켓 대기 → 타임아웃 유도
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return;
      }
      if (serverScenario === 'html_429_ct') {
        // HTTP 200이어도 Content-Type이 text/html이면 JSON 파싱 전 즉시 차단
        res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' });
        res.end('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>');
        return;
      }
      // pacing_ok
      const u = new URL(req.url!, 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname === '/api/v1/kodex/product.do') {
        const srch = u.searchParams.get('srchVal') ?? '069500';
        res.end(JSON.stringify([{ fId: `2E${srch.slice(-4)}`, stkTicker: srch, fNm: `KODEX ${srch}` }]));
      } else {
        res.end(
          JSON.stringify({
            gijunYMD: '20261209',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 99_500_000, ratio: 99.5 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 },
              ],
            },
          }),
        );
      }
    });

    const secBase = await listenEphemeral(secServer);
    try {
      const fastTimeoutSvc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(secBase),
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 0,
        requestTimeoutMs: 120,
      });

      // (a) 302 리다이렉트 차단 (throw 없이 rejected 기록)
      serverScenario = 'redirect_302';
      const r302 = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(r302.results[0].outcome, 'rejected');
      assert.ok(
        r302.results[0].reasonCode === 'UPSTREAM_NETWORK_ERROR' ||
          r302.results[0].reasonCode === 'UPSTREAM_REDIRECT_BLOCKED',
      );

      // (b) product.do 및 product-pdf 양쪽 모두 압축 해제 후 1 MiB 초과 gzip 폭탄 차단 + 손상된 JSON 파싱 예외 격리
      serverScenario = 'gzip_bomb_product';
      const rBomb = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rBomb.results[0].outcome, 'rejected');
      assert.equal(rBomb.results[0].reasonCode, 'UPSTREAM_PAYLOAD_TOO_LARGE');

      store.saveEtfSourceMapping({
        etfCode: '069500',
        sourceKind: 'kodex_api',
        externalId: '2ETF01',
        isin: 'KR7069500007',
        etfName: 'KODEX 200',
        nowIso: '2026-12-09T00:00:00.000Z',
      });
      const rBombPdf = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rBombPdf.results[0].outcome, 'rejected');
      assert.equal(rBombPdf.results[0].reasonCode, 'UPSTREAM_PAYLOAD_TOO_LARGE');
      store.deleteEtfSourceMapping('069500', 'kodex_api');

      serverScenario = 'broken_json';
      const rBrokenJson = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rBrokenJson.results[0].outcome, 'rejected');
      assert.equal(rBrokenJson.results[0].reasonCode, 'INVALID_JSON_PAYLOAD');

      // (c) 타임아웃 차단
      serverScenario = 'hang_timeout';
      const rTimeout = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rTimeout.results[0].outcome, 'rejected');
      assert.equal(rTimeout.results[0].reasonCode, 'UPSTREAM_TIMEOUT');

      // (d) Content-Type 불일치(HTML 응답) 차단
      serverScenario = 'html_429_ct';
      const rCt = await fastTimeoutSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rCt.results[0].outcome, 'rejected');
      assert.equal(rCt.results[0].reasonCode, 'CONTENT_TYPE_MISMATCH');

      // (e) response.url 교차 출처 변조 차단
      serverScenario = 'pacing_ok';
      const tamperedUrlSvc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(secBase, () => 'https://evil.example/spoofed'),
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 0,
      });
      const rUrlTamper = await tamperedUrlSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rUrlTamper.results[0].outcome, 'rejected');
      assert.equal(rUrlTamper.results[0].reasonCode, 'UPSTREAM_RESPONSE_URL_MISMATCH');

      // (f) 호스트당 300ms 페이싱 실측 증명 (product.do 1회 + product-pdf 1회 = 동일 호스트 2회 요청 간격 >= 285ms)
      samsungArrivalTimes.length = 0;
      const pacedSvc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(secBase),
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 300,
        getHeldCodes: () => ['300055'], // 보유 ETF 최우선 순위 확인용
      });
      const rPaced = await pacedSvc.sync({ codes: ['069500'], targetDate: '20261209' });
      assert.equal(rPaced.verifiedCount, 1);
      assert.equal(samsungArrivalTimes.length, 2);
      assert.ok(
        samsungArrivalTimes[1] - samsungArrivalTimes[0] >= 280,
        `expected >= 300ms pacing (observed ${samsungArrivalTimes[1] - samsungArrivalTimes[0]}ms)`,
      );

      // (g) 자동 수집 50개 상한 우선순위(보유 300055 → 감시·후보 069500,229200 → 기타) 증명
      const autoCodes = pacedSvc.selectAutoSyncEtfCodes('20261209');
      assert.equal(autoCodes.length, 50);
      assert.equal(autoCodes[0], '300055');
      assert.equal(autoCodes.includes('069500'), true);
      assert.equal(autoCodes.includes('229200'), true);

      // 3) HTTP 엔드포인트(/api/data/etf-pdf, /api/data/etf-pdf/sync) 보안 · 50개 초과 400 · 동시 409 · 마스킹 검증
      let unblockSlowSync: (() => void) | undefined;
      const slowGate = new Promise<void>((r) => {
        unblockSlowSync = r;
      });
      let holdNextFetch = false;

      const appEtfSvc = new EtfPdfSyncService({
        store,
        transport: async (input, init) => {
          if (holdNextFetch) {
            await slowGate;
          }
          return createLoopbackMockTransport(secBase)(input, init);
        },
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 0,
      });

      const kis = new KisClient({
        key: 'SUPER_SECRET_APPKEY_VALUE_999',
        secret: 'SUPER_SECRET_APPSECRET_VALUE_999',
        account: '50123456',
        product: '01',
      });
      // 고정 임시 소켓 대신 포트 선확인 패턴으로 origins 일치 서버 기동
      const probeSrv = createServer();
      const reservedBase = await listenEphemeral(probeSrv);
      const reservedPort = Number(new URL(reservedBase).port);
      await new Promise<void>((r) => probeSrv.close(() => r()));

      const srv = makeServer(
        store,
        kis,
        [reservedPort],
        undefined,
        { now: () => Date.parse('2026-12-09T18:00:00+09:00') },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        appEtfSvc,
      );
      await new Promise<void>((r) => srv.listen(reservedPort, '127.0.0.1', () => r()));
      try {
        // (3-a) x-workbench 헤더 누락 및 교차 Origin → 403 차단
        const noHeaderRes = await fetch(`${reservedBase}/api/data/etf-pdf/sync`, {
          method: 'POST',
          headers: { Origin: reservedBase, 'Content-Type': 'application/json' },
          body: JSON.stringify({ codes: ['069500'] }),
        });
        assert.equal(noHeaderRes.status, 403);

        const badOriginRes = await fetch(`${reservedBase}/api/data/etf-pdf`, {
          method: 'GET',
          headers: { Origin: 'http://evil.example' },
        });
        assert.equal(badOriginRes.status, 403);

        // (3-b) 명시 요청 51개 코드 → 무음 절삭 없이 HTTP 400 거부!
        const codes51 = Array.from({ length: 51 }, (_, i) => `40${String(i).padStart(4, '0')}`);
        const res51 = await fetch(`${reservedBase}/api/data/etf-pdf/sync`, {
          method: 'POST',
          headers: {
            Origin: reservedBase,
            'Content-Type': 'application/json',
            'x-workbench': 'local',
          },
          body: JSON.stringify({ codes: codes51 }),
        });
        assert.equal(res51.status, 400);

        const get51 = await fetch(
          `${reservedBase}/api/data/etf-pdf?codes=${codes51.join(',')}`,
          { headers: { Origin: reservedBase } },
        );
        assert.equal(get51.status, 400);

        // (3-c) 중복 코드 정규화 + 동시 POST 409 검증
        holdNextFetch = true;
        const inflightPost = fetch(`${reservedBase}/api/data/etf-pdf/sync`, {
          method: 'POST',
          headers: {
            Origin: reservedBase,
            'Content-Type': 'application/json',
            'x-workbench': 'local',
          },
          body: JSON.stringify({ codes: ['229200', '229200'], targetDate: '20261209' }),
        });

        // 첫 POST가 진행 중일 때 두 번째 동시 POST → 409 반환
        await new Promise((r) => setTimeout(r, 40));
        const concurrentPost = await fetch(`${reservedBase}/api/data/etf-pdf/sync`, {
          method: 'POST',
          headers: {
            Origin: reservedBase,
            'Content-Type': 'application/json',
            'x-workbench': 'local',
          },
          body: JSON.stringify({ codes: ['069500'], targetDate: '20261209' }),
        });
        assert.equal(concurrentPost.status, 409);

        holdNextFetch = false;
        unblockSlowSync?.();
        const firstPostDone = await inflightPost;
        assert.equal(firstPostDone.status, 200);
        const syncJson = (await firstPostDone.json()) as { totalRequested: number; verifiedCount: number };
        assert.equal(syncJson.totalRequested, 1);
        assert.equal(syncJson.verifiedCount, 1);

        // (3-d) GET /api/data/etf-pdf 조회 및 민감정보 마스킹 검증
        store.saveEtfConstituentSnapshot({
          status: 'rejected',
          etfCode: '102110',
          asOfDate: '20261209',
          sourceKind: 'tiger_ajax',
          payloadSha256: 'f'.repeat(64),
          rejectReason: 'ERR SUPER_SECRET_APPKEY_VALUE_999 leaked',
          fetchedAt: '2026-12-09T09:00:00.000Z',
        });
        const getSnapRes = await fetch(
          `${reservedBase}/api/data/etf-pdf?codes=229200,102110&includeConstituents=1`,
          { headers: { Origin: reservedBase } },
        );
        assert.equal(getSnapRes.status, 200);
        const getBodyText = await getSnapRes.text();
        assert.equal(getBodyText.includes('SUPER_SECRET_APPKEY_VALUE_999'), false);
        const getBody = JSON.parse(getBodyText) as {
          ok: boolean;
          snapshots: Array<{ etfCode: string; constituents?: unknown[] }>;
        };
        assert.equal(getBody.ok, true);
        assert.equal(getBody.snapshots[0].constituents?.length, 1);

        // (3-e) CLI scripts/sync-etf-pdf.ts: 보호 운영 DB 경로 차단 + --dry-run + --base-url 실행 검증
        assert.throws(
          () => assertSafeEtfPdfDbPath('/home/gon/srv/gon-stock03/data/workspace.sqlite', false),
          /운영 서버 보호 데이터 경로/,
        );
        const dryOpts = parseSyncEtfPdfArgs([
          '--db',
          join(dir, 'workspace.sqlite'),
          '--date',
          '20261209',
          '--dry-run',
        ]);
        const dryRes = await runSyncEtfPdfCli(dryOpts, {
          now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        });
        assert.equal(dryRes.dryRun, true);
        assert.equal(dryRes.plannedCodes?.length, 50);

        const httpCliOpts = parseSyncEtfPdfArgs([
          '--base-url',
          reservedBase,
          '--codes',
          '069500,069500',
          '--date',
          '20261209',
        ]);
        const httpCliRes = await runSyncEtfPdfCli(httpCliOpts, {
          now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        });
        assert.equal(httpCliRes.ok, true);
        assert.equal(httpCliRes.summary?.verifiedCount, 1);
      } finally {
        await srv.closeHttpListener(1_000);
        await srv.shutdownGracefully(1_000);
      }

      // 4) MarketDataSync 완료 후 ETF PDF 후속 훅이 예외를 던져도 일봉 동기화(SyncRun)는 succeeded로 정상 완료됨을 검증
      const bars069500 = makeKrxTradingBars('069500', '20261208', 120);
      const fakeKisForSync = new KisClient(
        { key: 'PS_KEY', secret: 'PS_SEC', account: '50123456', product: '01' },
        async (input) => {
          const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          if (u.pathname.endsWith('/oauth2/tokenP')) {
            return Response.json({
              access_token: 'tok-sync',
              expires_in: 86_400,
              access_token_token_expired: '2026-12-11 00:00:00',
            });
          }
          if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
            const fromParam = u.searchParams.get('FID_INPUT_DATE_1') ?? '00000000';
            const toParam = u.searchParams.get('FID_INPUT_DATE_2') ?? '99999999';
            return Response.json({
              rt_cd: '0',
              output2: bars069500
                .filter((b) => b.date >= fromParam && b.date <= toParam)
                .map((b) => ({
                  stck_bsop_date: b.date,
                  stck_oprc: String(b.open),
                  stck_hgpr: String(b.high),
                  stck_lwpr: String(b.low),
                  stck_clpr: String(b.close),
                  acml_vol: String(b.volume),
                })),
            });
          }
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
        },
        0,
      );
      const mkt = new MarketData(store, fakeKisForSync);
      let postSyncHookCalled = false;
      const mktSync = new MarketDataSync(
        store,
        fakeKisForSync,
        mkt,
        () => false,
        async () => {
          postSyncHookCalled = true;
          throw new Error('simulated non-fatal ETF PDF failure');
        },
      );
      const started = mktSync.start({
        trigger: 'manual',
        targetDate: '20261208',
        limit: 1,
        includeMaster: false,
      });
      assert.equal(started.code, 202);
      await mktSync.waitForIdle();
      const latestRun = mktSync.inventory(1).latest;
      assert.equal(postSyncHookCalled, true);
      assert.equal(latestRun?.status, 'succeeded');
    } finally {
      secServer.close();
    }
  }),
);

test(
  '415-9. [조건 9] SignalBook 및 morning-exposure 실행 중 외부 HTTP·KIS 호출 0회 증명 & 미지원 운용사 ETF PR #414 / morning-exposure Fail-Closed 회귀',
  withTempStore(async (store) => {
    const day = '2026-12-09';
    const prevCompact = '20261208';
    const nowMs = Date.parse('2026-12-09T08:30:00+09:00');

    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
      { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
      { code: '148020', name: 'RISE 200', isin: 'KR7148020001', kind: 'etf' }, // 미지원 운용사
      { code: '005930', name: '삼성전자', sector: '전기·전자' },
      { code: '000660', name: 'SK하이닉스', sector: '전기·전자' },
      { code: '035420', name: 'NAVER', sector: 'IT 서비스' },
    ]);

    for (const code of ['069500', '102110', '005930', '000660', '035420']) {
      store.saveMorningScanSymbol(
        code,
        prevCompact,
        'cal-v1',
        'passed',
        makeKrxTradingBars(code, prevCompact, 60),
      );
    }

    // SQLite에 069500(주식 0.90 + 현금 0.10)과 102110(주식 0.95 + 현금 0.05) 신선 verified 스냅샷 적재
    store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: prevCompact,
      sourceKind: 'kodex_api',
      constituents: [
        { code: '005930', name: '삼성전자', weight: 0.5, shares: 100, evalAmount: 500, reportedRatio: 50 },
        { code: '000660', name: 'SK하이닉스', weight: 0.4, shares: 100, evalAmount: 400, reportedRatio: 40 },
      ],
      equityWeight: 0.9,
      cashWeight: 0.1,
      nonEquityWeight: 0,
      payloadSha256: '7'.repeat(64),
      fetchedAt: '2026-12-08T08:00:00.000Z',
    });
    store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '102110',
      asOfDate: prevCompact,
      sourceKind: 'tiger_ajax',
      constituents: [
        { code: '035420', name: 'NAVER', weight: 0.95, shares: 100, evalAmount: 950, reportedRatio: 95 },
      ],
      equityWeight: 0.95,
      cashWeight: 0.05,
      nonEquityWeight: 0,
      payloadSha256: '8'.repeat(64),
      fetchedAt: '2026-12-08T08:00:00.000Z',
    });

    store.update((s) => {
      s.watchlist = ['069500', '102110', '005930', '035420'];
      s.risk.maxPosition = 2_500_000;
      s.risk.maxOrder = 1_000_000;
    });

    // 1) globalThis.fetch 가로채기 + kis.etfWeights 호출 카운터 = 0회 강제!
    let externalFetchCalls = 0;
    let kisEtfWeightsCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      externalFetchCalls += 1;
      return origFetch(...args);
    }) as typeof fetch;

    const zeroHttpKis = {
      etfWeights: async (code: string) => {
        kisEtfWeightsCalls += 1;
        throw new Error(`unexpected kis.etfWeights call for ${code}`);
      },
    } as unknown as KisClient;

    try {
      // (1-a) buildAutopilotSignalBook 실행: 외부 HTTP 0회 · KIS etfWeights 0회!
      const book = await buildAutopilotSignalBook({
        store,
        kis: zeroHttpKis,
        account: 'acc-415',
        day,
        nowMs,
        openTime: '09:00',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 2_500_000, maxOrderAmount: 1_000_000 },
        connection: makeConfirmedConnection({
          positions: [{ code: '069500', name: 'KODEX 200', qty: 10, average: 100_000, price: 100_000 }], // 1,000,000원 보유
        }),
      });
      assert.equal(externalFetchCalls, 0);
      assert.equal(kisEtfWeightsCalls, 0);
      assert.equal(paperAutopilotSignalBookSchema.safeParse(book).success, true);
      assert.deepEqual(book.etfCashWeights, { '069500': 0.1, '102110': 0.05 });

      const cand069500 = book.candidates.find((c) => c.code === '069500')!;
      const cand102110 = book.candidates.find((c) => c.code === '102110')!;
      const cand005930 = book.candidates.find((c) => c.code === '005930')!;
      assert.equal(cand069500.vetoed, false);
      assert.equal(cand102110.vetoed, false);
      // 보유 069500(1,000,000원): 전기·전자 섹터 원값 노출 = 1,000,000 * 0.90 = 900,000원(현금 10% = 0원 노출!)
      // 따라서 069500 자체의 추가 매수 exposureRoom = floor((2,500,000 - 900,000) / 0.90) = 1,777,777원
      assert.equal(cand069500.exposureRoom, 1_777_777);
      assert.ok(cand005930.allocatedBudget > 0);

      // (1-b) applyExposure(morning-exposure.ts) 실행: 외부 HTTP 0회 · KIS etfWeights 0회!
      const report = buildMorning(store, makeConfirmedConnection(), nowMs, [], []);
      report.holdings = [{ code: '069500', name: 'KODEX 200', qty: 10, value: 1_000_000 }];
      report.candidates = [
        {
          code: '005930',
          name: '삼성전자',
          held: 0,
          closes: [],
          asOf: prevCompact,
          reference: 60_000,
          exit: 57_000,
          limit: 2_500_000,
          relativeVolume: 2,
        },
        {
          code: '102110',
          name: 'TIGER 200',
          held: 0,
          closes: [],
          asOf: prevCompact,
          reference: 35_000,
          exit: 33_000,
          limit: 2_500_000,
          relativeVolume: 2,
        },
      ];
      await applyExposure(report, store, zeroHttpKis, nowMs);
      assert.equal(externalFetchCalls, 0);
      assert.equal(kisEtfWeightsCalls, 0);
      assert.equal(report.exposureComplete, true);
      // 보유 069500(1,000,000원) → 전기·전자 900,000원(재정규화 없음, 현금 노출 0) → 005930 한도 = 2,500,000 - 900,000 = 1,600,000원
      assert.equal(report.candidates[0].limit, 1_600_000);
      assert.equal(report.candidates[1].limit, 2_500_000);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2) 미지원 운용사 ETF(148020 RISE 200): SQLite 미존재 → kis.etfWeights 폴백 실패 →
    //    PR #414 veto + 보유분 최악 상한 차감 및 morning-exposure complete=false 100% 보존 증명!
    store.saveMorningScanSymbol(
      '148020',
      prevCompact,
      'cal-v1',
      'passed',
      makeKrxTradingBars('148020', prevCompact, 60),
    );
    const vtsFailKis = {
      etfWeights: async () => {
        throw new Error('ETF 구성비 미확인');
      },
    } as unknown as KisClient;

    store.update((s) => {
      s.watchlist = ['148020', '035420'];
    });

    const fallbackBook = await buildAutopilotSignalBook({
      store,
      kis: vtsFailKis,
      account: 'acc-415-unsupported',
      day,
      nowMs,
      openTime: '09:00',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 2_500_000, maxOrderAmount: 2_500_000 },
      connection: makeConfirmedConnection({
        // 소액 보유 미지원 ETF 148020: 200,000원
        positions: [{ code: '148020', name: 'RISE 200', qty: 5, average: 40_000, price: 40_000 }],
      }),
    });
    const riseCand = fallbackBook.candidates.find((c) => c.code === '148020')!;
    const naverCand = fallbackBook.candidates.find((c) => c.code === '035420')!;
    assert.equal(riseCand.vetoed, true);
    assert.equal(riseCand.vetoReasons.includes('ETF 구성비 미확인'), true);
    assert.equal(riseCand.allocatedBudget, 0);
    // PR #414: 소액 보유 미확인 ETF(200,000원) 최악 상한 차감 → NAVER 잔여 노출 한도 = 2,500,000 - 200,000 = 2,300,000원!
    assert.equal(naverCand.vetoed, false);
    assert.equal(naverCand.exposureRoom, 2_300_000);

    const unsupportedMorning = buildMorning(store, makeConfirmedConnection(), nowMs, [], []);
    unsupportedMorning.holdings = [{ code: '148020', name: 'RISE 200', qty: 5, value: 200_000 }];
    unsupportedMorning.candidates = [
      {
        code: '035420',
        name: 'NAVER',
        held: 0,
        closes: [],
        asOf: prevCompact,
        reference: 180_000,
        exit: 170_000,
        limit: 1_000_000,
        relativeVolume: 2,
      },
    ];
    await applyExposure(unsupportedMorning, store, vtsFailKis, nowMs);
    assert.equal(unsupportedMorning.exposureComplete, false);
    assert.equal(unsupportedMorning.candidates[0].limit, 0);
  }),
);

test(
  '415-R1-M1. [선제 감사 M1] 비주식 6자리(000000·KRX ELW/ETN·중국 A주·마스터 미등록) equity 오분류 우회 원천 차단 & 빈 마스터 DB Fail-Closed',
  withTempStore(async (store) => {
    const knownStockCodes = new Set(['005930', '007610', '0126Z0']);
    const knownEtfCodes = new Set(['069500', '102110']);

    // 1) 정상 국내 상장주(005930 삼성전자 · 007610 선도전기 · 0126Z0 삼성에피스홀딩스)는 100% 통과 유지
    const validDomesticRes = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 600_000, reportedRatio: 60 },
        { rawCode: '007610', name: '선도전기', shares: 100, evalAmount: 200_000, reportedRatio: 20 },
        { rawCode: '0126Z0', name: '삼성에피스홀딩스', shares: 50, evalAmount: 150_000, reportedRatio: 15 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: 50_000, reportedRatio: 5 },
      ],
    });
    assert.equal(validDomesticRes.status, 'verified');
    if (validDomesticRes.status === 'verified') {
      assert.equal(validDomesticRes.constituents.length, 3);
    }

    // 2) 더미 000000(미수수익·임시항목), KRX ELW(58J345), KRX ETN(500027), 중국 A주(600519), 마스터 미등록 6자리(000001) 모두 차단
    assert.equal(KRX_NON_EQUITY_BAND_CODE_REGEX.test('58J345'), true);
    assert.equal(KRX_NON_EQUITY_BAND_CODE_REGEX.test('500027'), true);
    assert.equal(KRX_NON_EQUITY_BAND_CODE_REGEX.test('600519'), true);
    assert.equal(KRX_NON_EQUITY_BAND_CODE_REGEX.test('0126Z0'), false);

    // (2-a) 더미 코드 000000 (미수수익 및 일반 명칭 모두 equity 배제)
    const dummyAccrued = classifyEtfPdfRow(
      { rawCode: '000000', name: '미수수익' },
      { knownStockCodes, knownEtfCodes },
    );
    assert.notEqual(dummyAccrued.kind, 'equity');
    const dummyGeneric = classifyEtfPdfRow(
      { rawCode: '000000', name: '기타정산항목' },
      { knownStockCodes, knownEtfCodes },
    );
    assert.equal(dummyGeneric.kind, 'non_equity');

    const dummySnap = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 990_000, reportedRatio: 99 },
        { rawCode: '000000', name: '미수수익', shares: 1, evalAmount: 10_000, reportedRatio: 1 },
      ],
    });
    assert.equal(dummySnap.status, 'rejected');

    // (2-b) KRX ELW (58J345) — 명칭에 ELW가 없더라도 5번 대역 및 미등록 가드로 차단
    const elwByName = classifyEtfPdfRow(
      { rawCode: '58J345', name: '한국J345삼성전자콜ELW' },
      { knownStockCodes, knownEtfCodes },
    );
    assert.equal(elwByName.kind, 'derivative');
    const elwBandOnly = classifyEtfPdfRow({ rawCode: '58J345', name: '한국J345콜' });
    assert.equal(elwBandOnly.kind, 'non_equity');
    const elwSnap = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 950_000, reportedRatio: 95 },
        { rawCode: '58J345', name: '한국J345콜', shares: 100, evalAmount: 50_000, reportedRatio: 5 },
      ],
    });
    assert.equal(elwSnap.status, 'rejected');

    // (2-c) KRX ETN (500027) — ETN/상장지수채권 키워드 derivative 감지 + 키워드 생략 시에도 5번 대역 non_equity 차단 + '현금' 위장 차단
    const etnByKeyword = classifyEtfPdfRow({
      rawCode: '500027',
      name: '신한 코스피 콘도르 4/10% ETN',
    });
    assert.equal(etnByKeyword.kind, 'derivative');
    const etnByKorKeyword = classifyEtfPdfRow({
      rawCode: '500027',
      name: '신한 상장지수채권 27호',
    });
    assert.equal(etnByKorKeyword.kind, 'derivative');
    const etnDisguisedAsCash = classifyEtfPdfRow({
      rawCode: '500027',
      name: '현금',
    });
    assert.equal(etnDisguisedAsCash.kind, 'non_equity');
    const etnSnap = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 950_000, reportedRatio: 95 },
        { rawCode: '500027', name: '신한 코스피 ETN', shares: 10, evalAmount: 50_000, reportedRatio: 5 },
      ],
    });
    assert.equal(etnSnap.status, 'rejected');
    if (etnSnap.status === 'rejected') {
      assert.equal(etnSnap.rejectReasonCode, 'DERIVATIVE_ROW_DETECTED');
    }

    // (2-d) 중국 A주(600519 귀주모태주 · 000001 심천평안은행): 6번 대역 및 knownStockCodes 미등록 가드로 차단
    const china600519 = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 900_000, reportedRatio: 90 },
        { rawCode: '600519', name: '귀주모태주', shares: 10, evalAmount: 100_000, reportedRatio: 10 },
      ],
    });
    assert.equal(china600519.status, 'rejected');
    const china000001 = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 900_000, reportedRatio: 90 },
        { rawCode: '000001', name: '심천평안은행', shares: 10, evalAmount: 100_000, reportedRatio: 10 },
      ],
    });
    assert.equal(china000001.status, 'rejected');

    // 3) 빈 마스터 DB(market_instruments 0건)에서 EtfPdfSyncService.sync는 외부 HTTP 0회 · MASTER_INSTRUMENTS_UNAVAILABLE로 즉시 거부
    assert.equal(store.masterData().instruments.length, 0);
    let upstreamCallsOnEmptyMaster = 0;
    const emptyMasterSvc = new EtfPdfSyncService({
      store,
      transport: async () => {
        upstreamCallsOnEmptyMaster += 1;
        throw new Error('빈 마스터 DB에서 외부 HTTP가 호출되면 안 됩니다.');
      },
      now: () => Date.parse('2026-12-09T18:00:00+09:00'),
    });
    const emptySyncRes = await emptyMasterSvc.sync({
      codes: ['069500', '102110', '148020'],
      targetDate: '20261209',
    });
    assert.equal(upstreamCallsOnEmptyMaster, 0);
    assert.equal(emptySyncRes.verifiedCount, 0);
    assert.equal(emptySyncRes.rejectedCount, 3);
    for (const item of emptySyncRes.results) {
      assert.equal(item.outcome, 'rejected');
      assert.equal(item.reasonCode, 'MASTER_INSTRUMENTS_UNAVAILABLE');
    }

    // 4) 읽기 측 resolveFreshVerifiedEtfBasketSync / resolveEtfBasketThreeTier 이중 방어
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', isin: 'KR7069500007' },
      { code: '102110', name: 'TIGER 200', kind: 'etf', isin: 'KR7102110004' },
      { code: '005930', name: '삼성전자', kind: 'stock', sector: '전기·전자' },
    ]);
    const masterLookup = new Map(
      store.masterData().instruments.map((i) => [i.code, { kind: i.kind, group: i.group }]),
    );
    const refNowMs = Date.parse('2026-12-09T18:00:00+09:00');

    // SQLite에 비정상 미등록 6자리 코드(600519)가 직접 적재된 스냅샷을 읽을 때 masterInstruments 대조로 invalid 거부
    store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: 'a'.repeat(64),
      fetchedAt: '2026-12-09T09:00:00.000Z',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 0.9,
          shares: 90,
          evalAmount: 900_000,
          reportedRatio: 90,
        },
        {
          code: '600519',
          name: '귀주모태주',
          weight: 0.1,
          shares: 10,
          evalAmount: 100_000,
          reportedRatio: 10,
        },
      ],
    });
    const readWithMaster = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '069500',
      refDay: '20261209',
      nowMs: refNowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(readWithMaster.ok, false);
    if (!readWithMaster.ok) {
      assert.equal(readWithMaster.status, 'invalid');
      assert.equal(readWithMaster.reason, 'unregistered_constituent_code');
    }

    // masterInstruments가 생략된 호출에서도 5~8번 비주식 대역(600519)은 non_equity_band_code로 즉시 invalid 거부
    const readWithoutMaster = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '069500',
      refDay: '20261209',
      nowMs: refNowMs,
    });
    assert.equal(readWithoutMaster.ok, false);
    if (!readWithoutMaster.ok) {
      assert.equal(readWithoutMaster.status, 'invalid');
      assert.equal(readWithoutMaster.reason, 'non_equity_band_code');
    }

    // 3단계 리졸버의 KIS 폴백에서도 5~8번 비주식 대역(500027 ETN) 또는 000000 반환 시 kis_untrusted로 거부
    const threeTierEtn = await resolveEtfBasketThreeTier({
      store,
      kis: {
        etfWeights: async () =>
          new Map([
            ['005930', 0.95],
            ['500027', 0.05],
          ]),
      },
      etfCode: '069500',
      refDay: '20261209',
      nowMs: refNowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(threeTierEtn.ok, false);
    if (!threeTierEtn.ok) {
      assert.equal(threeTierEtn.origin, 'kis_untrusted');
    }
  }),
);

test(
  '415-R1-Minors-Nits. [선제 감사 m1~m3 · n1~n3] 조회 상한·SyncRun 선저장 및 벽시계 상한·fetched_at UTC 정규화·HTML 엔티티·빈 배열·다단계 심볼릭 링크 차단',
  withTempStore(async (store, dir) => {
    // [n1] decodeBasicHtmlEntities 단일 패스 치환: &amp;quot; 이중 디코딩 방지 + 10진/16진 엔티티 처리
    assert.equal(
      decodeBasicHtmlEntities('&amp;quot;A&nbsp;&amp;&lt;B&gt;&#39;&apos;&#65;&#x42;'),
      '&quot;A &<B>\'\'AB',
    );

    // [m3] saveEtfConstituentSnapshot fetched_at UTC ISO-8601 정규화 (+09:00 vs Z 사전순 역전 원천 차단)
    const snapKst18 = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: '1'.repeat(64),
      // 2026-12-09 18:00 KST === 09:00:00.000Z
      fetchedAt: '2026-12-09T18:00:00+09:00',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 1,
          shares: 100,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });
    assert.equal(snapKst18.snapshot.fetchedAt, '2026-12-09T09:00:00.000Z');

    // 같은 asOfDate, 동순위 공식 원천(tiger_ajax)에서 1시간 뒤인 10:00:00.000Z(19:00 KST) 저장 시 정확히 최신으로 선택됨
    const snapUtc10 = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'tiger_ajax',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: '2'.repeat(64),
      fetchedAt: '2026-12-09T10:00:00.000Z',
      constituents: [
        {
          code: '000660',
          name: 'SK하이닉스',
          weight: 1,
          shares: 50,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });
    assert.equal(snapUtc10.snapshot.fetchedAt, '2026-12-09T10:00:00.000Z');
    const latestWinner = store.getLatestVerifiedEtfSnapshot('069500');
    assert.equal(latestWinner?.id, snapUtc10.snapshot.id);
    assert.equal(latestWinner?.sourceKind, 'tiger_ajax');

    // [n2] listEtfSnapshotSummaries([])에 빈 배열 전달 시 전체 스캔 폴백 없이 즉시 [] 반환
    assert.deepEqual(store.listEtfSnapshotSummaries([]), []);

    // [m1] 60개 ETF 스냅샷 적재 시 기본 요약 조회는 50개로 상한되며, codes 미지정 includeConstituents=1 요청은 HTTP 400 거부
    for (let i = 0; i < 60; i += 1) {
      const etfCode = `41${String(i).padStart(4, '0')}`;
      store.saveEtfConstituentSnapshot({
        status: 'rejected',
        etfCode,
        asOfDate: '20261209',
        sourceKind: 'kodex_api',
        payloadSha256: 'e'.repeat(64),
        rejectReason: 'TEST_REJECTED',
        fetchedAt: '2026-12-09T11:00:00+09:00',
      });
    }
    assert.equal(store.listEtfSnapshotSummaries().length, 50);

    const kis = new KisClient({
      key: 'R1_KEY',
      secret: 'R1_SECRET',
      account: '50123456',
      product: '01',
    });
    const probe = createServer();
    const baseUrl = await new Promise<string>((resolveBase) => {
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address() as AddressInfo;
        resolveBase(`http://127.0.0.1:${addr.port}`);
      });
    });
    const port = Number(new URL(baseUrl).port);
    await new Promise<void>((r) => probe.close(() => r()));

    const srv = makeServer(
      store,
      kis,
      [port],
      undefined,
      { now: () => Date.parse('2026-12-09T18:00:00+09:00') },
    );
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
    try {
      const unboundedConstituentsRes = await fetch(
        `${baseUrl}/api/data/etf-pdf?includeConstituents=1`,
        { headers: { Origin: baseUrl } },
      );
      assert.equal(unboundedConstituentsRes.status, 400);
      const unboundedErr = (await unboundedConstituentsRes.json()) as { reasonCode: string };
      assert.equal(unboundedErr.reasonCode, 'CODES_REQUIRED_FOR_CONSTITUENTS');

      const defaultSummaryRes = await fetch(`${baseUrl}/api/data/etf-pdf`, {
        headers: { Origin: baseUrl },
      });
      assert.equal(defaultSummaryRes.status, 200);
      const defaultSummaryJson = (await defaultSummaryRes.json()) as { snapshots: unknown[] };
      assert.equal(defaultSummaryJson.snapshots.length, 50);
    } finally {
      await srv.closeHttpListener(1_000);
      await srv.shutdownGracefully(1_000);
    }

    // [m2] MarketDataSync.collect: onPostSync 실행 전 SyncRun finishedAt 선저장 및 onPostSync 벽시계 타임아웃 상한 검증
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', isin: 'KR7069500007' },
    ]);
    const bars069500 = makeKrxTradingBars('069500', '20261208', 120);
    const syncKis = new KisClient(
      { key: 'M2_KEY', secret: 'M2_SEC', account: '50123456', product: '01' },
      async (input) => {
        const u = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (u.pathname.endsWith('/oauth2/tokenP')) {
          return Response.json({
            access_token: 'tok-m2',
            expires_in: 86_400,
            access_token_token_expired: '2026-12-11 00:00:00',
          });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const fromParam = u.searchParams.get('FID_INPUT_DATE_1') ?? '00000000';
          const toParam = u.searchParams.get('FID_INPUT_DATE_2') ?? '99999999';
          return Response.json({
            rt_cd: '0',
            output2: bars069500
              .filter((b) => b.date >= fromParam && b.date <= toParam)
              .map((b) => ({
                stck_bsop_date: b.date,
                stck_oprc: String(b.open),
                stck_hgpr: String(b.high),
                stck_lwpr: String(b.low),
                stck_clpr: String(b.close),
                acml_vol: String(b.volume),
              })),
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const mkt = new MarketData(store, syncKis);
    let persistedStatusDuringHook: string | null = null;
    let persistedFinishedAtDuringHook: string | null = null;
    let clearHangingHookTimer: (() => void) | undefined;
    const mktSync = new MarketDataSync(
      store,
      syncKis,
      mkt,
      () => false,
      async (ctx) => {
        const saved = store.syncRuns(5, true).find((r) => r.runId === ctx.runId);
        persistedStatusDuringHook = saved?.status ?? null;
        persistedFinishedAtDuringHook = saved?.finishedAt ?? null;
        await new Promise<void>((resolveHang) => {
          const t = setTimeout(resolveHang, 5_000);
          t.unref?.();
          clearHangingHookTimer = () => {
            clearTimeout(t);
            resolveHang();
          };
        });
      },
      80,
    );
    const wallStartMs = Date.now();
    const started = mktSync.start({
      trigger: 'manual',
      targetDate: '20261208',
      limit: 1,
      includeMaster: false,
    });
    assert.equal(started.code, 202);
    await mktSync.waitForIdle();
    const elapsedWallMs = Date.now() - wallStartMs;
    clearHangingHookTimer?.();

    assert.equal(persistedStatusDuringHook, 'succeeded');
    assert.equal(typeof persistedFinishedAtDuringHook, 'string');
    assert.equal(elapsedWallMs < 2_000, true);
    const finalSavedRun = store.syncRuns(5, true)[0];
    assert.equal(finalSavedRun?.status, 'succeeded');
    assert.equal(finalSavedRun?.finishedAt, persistedFinishedAtDuringHook);

    // [n3] assertSafeEtfPdfDbPath: 다단계 미존재 하위 디렉터리가 낀 심볼릭 링크 보호 경로 우회 차단 (로컬·CI 공통 격리 HOME 검증)
    const fakeHome = join(dir, 'fake-live-home');
    const fakeProtectedLiveData = join(fakeHome, 'srv', 'gon-stock03', 'data');
    mkdirSync(fakeProtectedLiveData, { recursive: true });
    const symlinkDir = join(dir, 'symlink-to-live');
    symlinkSync(fakeProtectedLiveData, symlinkDir);
    assert.throws(
      () =>
        assertSafeEtfPdfDbPath(
          join(symlinkDir, 'nonexistent-level-1', 'nonexistent-level-2', 'workspace.sqlite'),
          false,
          { HOME: fakeHome },
        ),
      /운영 서버 보호 데이터 경로/,
    );
  }),
);

test(
  '415-R2-M1-m1. [Opus 감사 M1·m1] SQLite/KIS 단일 공유 구성종목 검증기(123456 미등록 0~4 대역 차단) 및 최신 내용 검증 rejected에 의한 과거 verified 자동 무효화',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', isin: 'KR7069500007' },
      { code: '005930', name: '삼성전자', kind: 'stock', sector: '전기·전자' },
    ]);
    const masterLookup = new Map(
      store.masterData().instruments.map((i) => [i.code, { kind: i.kind, group: i.group }]),
    );
    const nowMs = Date.parse('2026-12-09T18:00:00+09:00');

    // [M1-1] 단일 공유 구성종목 코드 판정 함수 직접 검증(마스터 존재 vs 빈/미전달 레거시 호환)
    assert.deepEqual(validateResolvedConstituentCode('005930', masterLookup), { ok: true });
    assert.deepEqual(validateResolvedConstituentCode('123456', masterLookup), {
      ok: false,
      reason: 'unregistered_constituent_code',
    });
    assert.deepEqual(validateResolvedConstituentCode('000001', masterLookup), {
      ok: false,
      reason: 'unregistered_constituent_code',
    });
    assert.deepEqual(validateResolvedConstituentCode('069500', masterLookup), {
      ok: false,
      reason: 'fund_of_funds_constituent',
    });
    assert.deepEqual(validateResolvedConstituentCode('000000', masterLookup), {
      ok: false,
      reason: 'invalid_domestic_equity_code',
    });
    // 레거시 빈 맵/미전달 호환: 일반 0~4 대역(005930)은 허용하되 000000 및 5~8 비주식 대역은 거부
    assert.deepEqual(validateResolvedConstituentCode('005930', undefined), { ok: true });
    assert.deepEqual(validateResolvedConstituentCode('005930', new Map()), { ok: true });
    assert.deepEqual(validateResolvedConstituentCode('500027', undefined), {
      ok: false,
      reason: 'non_equity_band_code',
    });

    // [M1-2] Opus 반례 회귀: 마스터 { 005930: stock }, KIS 응답 { 005930: 0.5, 123456: 0.5 } → kis_fallback 통과 불가(kis_untrusted Fail-Closed)!
    const splitBrainCheck = await resolveEtfBasketThreeTier({
      store,
      kis: {
        etfWeights: async () =>
          new Map([
            ['005930', 0.5],
            ['123456', 0.5],
          ]),
      },
      etfCode: '069500',
      refDay: '20261209',
      nowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(splitBrainCheck.ok, false);
    if (!splitBrainCheck.ok) {
      assert.equal(splitBrainCheck.origin, 'kis_untrusted');
    }

    // [m1] 과거 verified(20261208) 적재 후 더 최신(20261209) 전송 오류 vs 내용 검증 오류 대조
    const saved20261208 = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261208',
      sourceKind: 'kodex_api',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: '8'.repeat(64),
      fetchedAt: '2026-12-08T09:00:00.000Z',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 1,
          shares: 100,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });

    // (m1-a) 전송/HTTP/타임아웃 오류 rejected가 더 최신일 때: 기존 verified(20261208, TTL 내)를 계속 신뢰!
    for (const [idx, transportReason] of [
      'UPSTREAM_TIMEOUT: 10초 초과',
      'HTTP_503: upstream unavailable',
      'FETCH_FAILED: socket hang up',
      'NETWORK_ERROR: reset',
    ].entries()) {
      assert.equal(isTransientTransportEtfRejectReason(transportReason), true);
      store.saveEtfConstituentSnapshot({
        status: 'rejected',
        etfCode: '069500',
        asOfDate: '20261209',
        sourceKind: 'kodex_api',
        payloadSha256: String(idx + 1).padStart(64, 'b'),
        rejectReason: transportReason,
        fetchedAt: `2026-12-09T08:0${idx}:00.000Z`,
      });
    }
    const stillTrustedAfterHttpErr = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '069500',
      refDay: '20261209',
      nowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(stillTrustedAfterHttpErr.ok, true);
    if (stillTrustedAfterHttpErr.ok) {
      assert.equal(stillTrustedAfterHttpErr.snapshotId, saved20261208.snapshot.id);
      assert.equal(stillTrustedAfterHttpErr.asOfDate, '20261208');
    }

    // (m1-b) 내용 검증 사유(DERIVATIVE_ROW_DETECTED) rejected가 더 최신일 때:
    //        DB의 기존 verified 행은 보존되지만 리더는 superseded_by_content_rejection으로 Fail-Closed 거부!
    assert.equal(isTransientTransportEtfRejectReason('DERIVATIVE_ROW_DETECTED: 선물 감지'), false);
    assert.equal(isTransientTransportEtfRejectReason('CASH_WEIGHT_OUT_OF_RANGE: 현금 30%'), false);
    store.saveEtfConstituentSnapshot({
      status: 'rejected',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      payloadSha256: 'c'.repeat(64),
      rejectReason: 'DERIVATIVE_ROW_DETECTED: 선물 행 감지',
      fetchedAt: '2026-12-09T08:10:00.000Z',
    });
    // 그 직후 일시적 타임아웃(08:15Z)이 추가로 쌓여도 08:10Z의 미해소 내용 검증 거부가 마스킹되지 않아야 함!
    store.saveEtfConstituentSnapshot({
      status: 'rejected',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      payloadSha256: 'd'.repeat(64),
      rejectReason: 'UPSTREAM_TIMEOUT: 후속 일시 타임아웃',
      fetchedAt: '2026-12-09T08:15:00.000Z',
    });

    // DB 내 과거 verified 행 자체는 삭제되지 않고 그대로 보존됨
    assert.equal(store.getLatestVerifiedEtfSnapshot('069500')?.id, saved20261208.snapshot.id);

    const invalidatedRead = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '069500',
      refDay: '20261209',
      nowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(invalidatedRead.ok, false);
    if (!invalidatedRead.ok) {
      assert.equal(invalidatedRead.status, 'invalid');
      assert.equal(invalidatedRead.reason, 'superseded_by_content_rejection');
    }

    // 3단계 리졸버 또한 공식 PDF 내용 검증 거부가 KIS 주식 전용 응답으로 우회되지 않도록 즉시 Fail-Closed!
    const threeTierAfterContentReject = await resolveEtfBasketThreeTier({
      store,
      kis: {
        etfWeights: async () => new Map([['005930', 1]]),
      },
      etfCode: '069500',
      refDay: '20261209',
      nowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(threeTierAfterContentReject.ok, false);
    if (!threeTierAfterContentReject.ok) {
      assert.equal(threeTierAfterContentReject.origin, 'kis_untrusted');
      assert.equal(threeTierAfterContentReject.snapshotMissReason, 'superseded_by_content_rejection');
    }

    // (m1-c) 이후 동일 기준일(20261209)의 더 최신 시각(08:30Z)에 정상 verified 스냅샷이 수집되면 즉시 정상 복구!
    const recovered20261209 = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261209',
      sourceKind: 'kodex_api',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: '9'.repeat(64),
      fetchedAt: '2026-12-09T08:30:00.000Z',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 1,
          shares: 100,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });
    const afterRecovery = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '069500',
      refDay: '20261209',
      nowMs,
      masterInstruments: masterLookup,
    });
    assert.equal(afterRecovery.ok, true);
    if (afterRecovery.ok) {
      assert.equal(afterRecovery.snapshotId, recovered20261209.snapshot.id);
    }
  }),
);

test(
  '415-R2-m3-m4-n1-n2. [Opus 감사 m3·m4·n1·n2] onConcurrent join 범위 불일치 후속 실행/스킵·TIGER 메타-본문 2요청 결속·현금 코드-명칭 모순 차단',
  withTempStore(async (store) => {
    // [n1 · n2] 현금 코드(KRD010010001)와 비현금 명칭 모순 & 현금 명칭과 상장 주식 코드(005930) 모순 각각 rejected 증명
    const knownStockCodes = new Set(['005930']);
    const knownEtfCodes = new Set(['069500']);

    // n1-a: KRD010010001 + '미국달러' (수량 0, 초소형 비중 0.1%여도 non_equity 은닉 없이 CASH_CODE_NAME_CONFLICT rejected!)
    const n1UsdConflict = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 999_000, reportedRatio: 99.9 },
        { rawCode: 'KRD010010001', name: '미국달러', shares: 0, evalAmount: 1_000, reportedRatio: 0.1 },
      ],
    });
    assert.equal(n1UsdConflict.status, 'rejected');
    if (n1UsdConflict.status === 'rejected') {
      assert.equal(n1UsdConflict.rejectReasonCode, 'CASH_CODE_NAME_CONFLICT');
    }

    // n1-b: KRD010010001 + '선물증거금' → DERIVATIVE_ROW_DETECTED rejected
    const n1MarginConflict = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 990_000, reportedRatio: 99 },
        { rawCode: 'KRD010010001', name: '선물증거금', shares: 0, evalAmount: 10_000, reportedRatio: 1 },
      ],
    });
    assert.equal(n1MarginConflict.status, 'rejected');
    if (n1MarginConflict.status === 'rejected') {
      assert.equal(n1MarginConflict.rejectReasonCode, 'DERIVATIVE_ROW_DETECTED');
    }

    // n1-c: KRD010010001 + 허용 명칭('설정현금', '', '원화예금')은 정상 cash 인정
    assert.equal(classifyEtfPdfRow({ rawCode: 'KRD010010001', name: '설정현금' }).kind, 'cash');
    assert.equal(classifyEtfPdfRow({ rawCode: 'KRD010010001', name: '' }).kind, 'cash');

    // n2: 상장 주식 코드(005930) + 현금 명칭('원화예금') → equity로 오분류하지 않고 CASH_CODE_NAME_CONFLICT rejected!
    const n2RowClass = classifyEtfPdfRow(
      { rawCode: '005930', name: '원화예금' },
      { knownStockCodes, knownEtfCodes },
    );
    assert.notEqual(n2RowClass.kind, 'equity');
    assert.notEqual(n2RowClass.kind, 'cash');
    const n2StockCashNameConflict = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '원화예금', shares: 100, evalAmount: 1_000_000, reportedRatio: 100 },
      ],
    });
    assert.equal(n2StockCashNameConflict.status, 'rejected');
    if (n2StockCashNameConflict.status === 'rejected') {
      assert.equal(n2StockCashNameConflict.rejectReasonCode, 'CASH_CODE_NAME_CONFLICT');
    }

    // [m3 & m4] 모의 업스트림 서버로 onConcurrent: 'join' 범위 불일치 방어 및 TIGER 2요청 결속 검증
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', isin: 'KR7069500007' },
      { code: '229200', name: 'KODEX 코스닥150', kind: 'etf', isin: 'KR7229200001' },
      { code: '102110', name: 'TIGER 200', kind: 'etf', isin: 'KR7102110004' },
      { code: '005930', name: '삼성전자', kind: 'stock', sector: '전기·전자' },
      { code: '247540', name: '에코프로비엠', kind: 'stock', sector: '전기·전자' },
    ]);
    store.saveEtfSourceMapping({
      etfCode: '069500',
      sourceKind: 'kodex_api',
      externalId: '2ETF01',
      isin: 'KR7069500007',
      etfName: 'KODEX 200',
      nowIso: '2026-12-09T00:00:00.000Z',
    });
    store.saveEtfSourceMapping({
      etfCode: '229200',
      sourceKind: 'kodex_api',
      externalId: '2ETF54',
      isin: 'KR7229200001',
      etfName: 'KODEX 코스닥150',
      nowIso: '2026-12-09T00:00:00.000Z',
    });

    let holdKodex069500 = false;
    let releaseKodex069500: (() => void) | undefined;
    let tigerScenario: 'stable' | 'html_date_mismatch' | 'meta_drift_between_calls' = 'stable';
    let tigerJsonCallSeq = 0;
    const observedTigerHtmlFixDates: string[] = [];

    const r2Server: Server = createServer(async (req, res) => {
      const u = new URL(req.url!, 'http://127.0.0.1');
      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(bodyChunks).toString('utf8');

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF01.do') {
        if (holdKodex069500) {
          await new Promise<void>((resolveHold) => {
            releaseKodex069500 = resolveHold;
          });
        }
        const ymd = u.searchParams.get('gijunYMD') ?? '20261209';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            gijunYMD: ymd,
            stkTicker: '069500',
            fId: '2ETF01',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 990_000, ratio: 99 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 10_000, ratio: 1 },
              ],
            },
          }),
        );
        return;
      }

      if (u.pathname === '/api/v1/kodex/product-pdf/2ETF54.do') {
        const ymd = u.searchParams.get('gijunYMD') ?? '20261209';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            gijunYMD: ymd,
            stkTicker: '229200',
            fId: '2ETF54',
            pdf: {
              list: [
                { itmNo: '247540', secNm: '에코프로비엠', applyQ: 50, evalA: 980_000, ratio: 98 },
                { itmNo: 'KRD010010001', secNm: '설정현금', applyQ: 0, evalA: 20_000, ratio: 2 },
              ],
            },
          }),
        );
        return;
      }

      if (u.pathname === '/tigeretf/ko/product/search/detail/pdfListAjax.ajax') {
        const params = new URLSearchParams(rawBody);
        const accept = req.headers.accept ?? '';
        if (accept.includes('application/json')) {
          tigerJsonCallSeq += 1;
          const drifted =
            tigerScenario === 'meta_drift_between_calls' && tigerJsonCallSeq % 2 === 0;
          res.writeHead(200, { 'Content-Type': 'application/json;charset=UTF-8' });
          res.end(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                fixDate: drifted ? '20261209' : '20261208',
                totCnt: drifted ? 3 : 2,
                paginationInfo: {
                  totalRecordCount: drifted ? 3 : 2,
                  totalPageCount: 1,
                },
              },
            }),
          );
          return;
        }

        observedTigerHtmlFixDates.push(params.get('fixDate') ?? '');
        res.writeHead(200, { 'Content-Type': 'text/html;charset=UTF-8' });
        if (tigerScenario === 'html_date_mismatch') {
          res.end(
            [
              '<tr data-tot-cnt="2" data-fix-date="20261209"><td>005930</td><td>삼성전자</td><td>100</td><td>990,000</td><td>99.00</td><td>0.00</td></tr>',
              '<tr data-tot-cnt="2" data-fix-date="20261209"><td>KRD010010001</td><td>원화예금</td><td>10,000</td><td>10,000</td><td>1.00</td><td>0.00</td></tr>',
            ].join('\n'),
          );
          return;
        }
        res.end(
          buildTigerHtmlRows(
            [
              { code: '005930', name: '삼성전자', shares: '100', evalA: '990,000', ratio: '99.00' },
              { code: 'KRD010010001', name: '원화예금', shares: '10,000', evalA: '10,000', ratio: '1.00' },
            ],
            2,
          ),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const r2Base = await new Promise<string>((resolveUrl) => {
      r2Server.listen(0, '127.0.0.1', () => {
        const addr = r2Server.address() as AddressInfo;
        resolveUrl(`http://127.0.0.1:${addr.port}`);
      });
    });

    try {
      const svc = new EtfPdfSyncService({
        store,
        transport: createLoopbackMockTransport(r2Base),
        now: () => Date.parse('2026-12-09T18:00:00+09:00'),
        hostPacingMs: 0,
        sleepFn: async () => {},
      });

      // [m4-1] 안정 상태 TIGER 수집 시 본문(HTML) 요청이 메타 응답의 확정 fixDate(20261208)로 고정 전송됨을 검증
      tigerScenario = 'stable';
      tigerJsonCallSeq = 0;
      observedTigerHtmlFixDates.length = 0;
      const tigerOk = await svc.sync({ codes: ['102110'], targetDate: '20261209' });
      assert.equal(tigerOk.verifiedCount, 1);
      assert.deepEqual(observedTigerHtmlFixDates, ['20261208']);

      // [m4-2] HTML 본문에 명시된 data-fix-date(20261209)가 메타 fixDate(20261208)와 불일치 시 TIGER_SNAPSHOT_DRIFT rejected!
      tigerScenario = 'html_date_mismatch';
      tigerJsonCallSeq = 0;
      const tigerHtmlDrift = await svc.sync({ codes: ['102110'], targetDate: '20261209' });
      assert.equal(tigerHtmlDrift.results[0].outcome, 'rejected');
      assert.equal(tigerHtmlDrift.results[0].reasonCode, 'TIGER_SNAPSHOT_DRIFT');

      // [m4-3] HTML에 기준일 표기가 없는 구조에서 메타~본문 사이 공시 전환(fixDate/totCnt 변동) 발생 시 ABA 재확인으로 TIGER_SNAPSHOT_DRIFT rejected!
      tigerScenario = 'meta_drift_between_calls';
      tigerJsonCallSeq = 0;
      const tigerMetaDrift = await svc.sync({ codes: ['102110'], targetDate: '20261209' });
      assert.equal(tigerMetaDrift.results[0].outcome, 'rejected');
      assert.equal(tigerMetaDrift.results[0].reasonCode, 'TIGER_SNAPSHOT_DRIFT');

      // [m3-1] 수동 부분 코드(069500 단독) 실행 진행 중 장후 전체 자동 훅(onConcurrent: 'join') 진입 시:
      //        선행 완료 대기 후 전체 자동 범위(069500·229200·102110)로 1회 후속 실행되어 229200 누락이 발생하지 않음!
      tigerScenario = 'stable';
      holdKodex069500 = true;
      const partialManualPromise = svc.sync({
        codes: ['069500'],
        targetDate: '20261209',
        trigger: 'manual',
      });
      await new Promise((r) => setTimeout(r, 25));

      const joinedAutoPromise = svc.sync(
        { targetDate: '20261209', trigger: 'post_close' },
        { onConcurrent: 'join', joinWaitTimeoutMs: 2_000 },
      );
      await new Promise((r) => setTimeout(r, 20));
      holdKodex069500 = false;
      releaseKodex069500?.();

      const [manualDone, autoFollowUpDone] = await Promise.all([
        partialManualPromise,
        joinedAutoPromise,
      ]);
      assert.equal(manualDone.totalRequested, 1);
      assert.equal(
        autoFollowUpDone.concurrentJoinDisposition,
        'executed_followup_after_wait',
      );
      assert.equal(autoFollowUpDone.totalRequested, 3);
      assert.equal(autoFollowUpDone.verifiedCount, 3);
      assert.ok(store.getLatestVerifiedEtfSnapshot('229200'));

      // [m3-2] 다른 targetDate(20261208) 실행이 대기 상한(40ms)을 초과해 점유 중일 때는 skipped_concurrent_different_scope로 명확히 기록·반환!
      holdKodex069500 = true;
      const blockingDifferentDatePromise = svc.sync({
        codes: ['069500'],
        targetDate: '20261208',
        trigger: 'manual',
      });
      await new Promise((r) => setTimeout(r, 25));

      const timedOutJoin = await svc.sync(
        { targetDate: '20261209', trigger: 'post_close' },
        { onConcurrent: 'join', joinWaitTimeoutMs: 40 },
      );
      assert.equal(
        timedOutJoin.concurrentJoinDisposition,
        'skipped_concurrent_different_scope',
      );
      assert.equal(timedOutJoin.verifiedCount, 0);
      assert.equal(
        svc.status().lastSkippedConcurrentJoin?.concurrentJoinDisposition,
        'skipped_concurrent_different_scope',
      );

      holdKodex069500 = false;
      releaseKodex069500?.();
      await blockingDifferentDatePromise;
    } finally {
      r2Server.close();
    }
  }),
);

test(
  '415-R3-Final-Polish. [dev-reviewer M1·m1·m3 + Opus R2 Minor] prune 선행 SELECT 무크래시·드리프트/요청 거부 오분류 해소·weight=0 & shares=null 거부·dry-run 비변이',
  withTempStore(async (store, dir) => {
    // 1) [dev-reviewer M1] 최신 verified 10건 및 rejected 5건이 꽉 찬 상태에서 과거 as_of_date 백필 적재 시
    //    방금 넣은 행이 즉시 prune 대상이 되어도 TypeError 크래시 없이 DTO를 반환하고 10건/5건 및 고아 행 0건 유지!
    for (let d = 1; d <= 10; d += 1) {
      const ymd = `202612${String(d).padStart(2, '0')}`;
      store.saveEtfConstituentSnapshot({
        status: 'verified',
        etfCode: '069500',
        asOfDate: ymd,
        sourceKind: 'kodex_api',
        equityWeight: 1,
        cashWeight: 0,
        nonEquityWeight: 0,
        payloadSha256: String(d).padStart(64, '1'),
        fetchedAt: `2026-12-${String(d).padStart(2, '0')}T09:00:00.000Z`,
        constituents: [
          {
            code: '005930',
            name: '삼성전자',
            weight: 1,
            shares: 100,
            evalAmount: 1_000_000,
            reportedRatio: 100,
          },
        ],
      });
    }
    for (let r = 1; r <= 5; r += 1) {
      store.saveEtfConstituentSnapshot({
        status: 'rejected',
        etfCode: '069500',
        asOfDate: '20261210',
        sourceKind: 'kodex_api',
        payloadSha256: String(r).padStart(64, '2'),
        rejectReason: `UPSTREAM_TIMEOUT: attempt ${r}`,
        fetchedAt: `2026-12-10T1${r}:00:00.000Z`,
      });
    }

    // 11번째 과거 verified 백필(20261110) — 즉시 prune 삭제되지만 반환값은 정상 생성되어야 함!
    const backfilledVerified = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '069500',
      asOfDate: '20261110',
      sourceKind: 'kodex_api',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: 'a'.repeat(64),
      fetchedAt: '2026-11-10T09:00:00.000Z',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 1,
          shares: 100,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });
    assert.equal(backfilledVerified.action, 'inserted');
    assert.equal(backfilledVerified.snapshot.asOfDate, '20261110');

    // 6번째 과거 fetched_at rejected 백필(20261110) — 즉시 prune 삭제되지만 크래시 없이 반환되어야 함!
    const backfilledRejected = store.saveEtfConstituentSnapshot({
      status: 'rejected',
      etfCode: '069500',
      asOfDate: '20261110',
      sourceKind: 'kodex_api',
      payloadSha256: 'b'.repeat(64),
      rejectReason: 'UPSTREAM_HTTP_ERROR',
      fetchedAt: '2026-11-10T08:00:00.000Z',
    });
    assert.equal(backfilledRejected.action, 'recorded_rejected');
    assert.equal(backfilledRejected.snapshot.asOfDate, '20261110');

    const internalDb = (store as unknown as { db: DatabaseSync }).db;
    const vCount = (
      internalDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM etf_constituent_snapshots WHERE etf_code = '069500' AND source_kind = 'kodex_api' AND status = 'verified'",
        )
        .get() as { cnt: number }
    ).cnt;
    const rCount = (
      internalDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM etf_constituent_snapshots WHERE etf_code = '069500' AND source_kind = 'kodex_api' AND status = 'rejected'",
        )
        .get() as { cnt: number }
    ).cnt;
    assert.equal(vCount, 10);
    assert.equal(rCount, 5);
    assert.equal(store.countOrphanEtfConstituents(), 0);
    assert.equal(store.getLatestVerifiedEtfSnapshot('069500')?.asOfDate, '20261210');

    // 2) [Opus R2 Minor + Nit] TIGER_SNAPSHOT_DRIFT · KODEX_FID_NOT_FOUND · SCHEMA_MISMATCH · SOURCE_BINDING_MISMATCH는
    //    바스켓 내용 위반이 아니므로 직전 verified(20261208, TTL 내)를 오무효화하지 않아야 함!
    seedMasters(store, [
      { code: '102110', name: 'TIGER 200', kind: 'etf', isin: 'KR7102110004' },
      { code: '005930', name: '삼성전자', kind: 'stock', sector: '전기·전자' },
    ]);
    const masterLookup = new Map(
      store.masterData().instruments.map((i) => [i.code, { kind: i.kind, group: i.group }]),
    );
    const verified102110 = store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode: '102110',
      asOfDate: '20261208',
      sourceKind: 'tiger_ajax',
      equityWeight: 1,
      cashWeight: 0,
      nonEquityWeight: 0,
      payloadSha256: 'c'.repeat(64),
      fetchedAt: '2026-12-08T09:00:00.000Z',
      constituents: [
        {
          code: '005930',
          name: '삼성전자',
          weight: 1,
          shares: 100,
          evalAmount: 1_000_000,
          reportedRatio: 100,
        },
      ],
    });
    for (const [idx, nonContentCode] of [
      'TIGER_SNAPSHOT_DRIFT: fixDate 변동',
      'KODEX_FID_NOT_FOUND: 티커 미발견',
      'SCHEMA_MISMATCH: 메타 구조 불일치',
      'SOURCE_BINDING_MISMATCH: 응답 코드 불일치',
    ].entries()) {
      assert.equal(isContentEtfRejectReason(nonContentCode), false);
      assert.equal(isTransientTransportEtfRejectReason(nonContentCode), true);
      store.saveEtfConstituentSnapshot({
        status: 'rejected',
        etfCode: '102110',
        asOfDate: '20261209',
        sourceKind: 'tiger_ajax',
        payloadSha256: String(idx + 1).padStart(64, 'd'),
        rejectReason: nonContentCode,
        fetchedAt: `2026-12-09T08:0${idx}:00.000Z`,
      });
    }
    assert.equal(CONTENT_REJECTION_REASONS.has('DERIVATIVE_ROW_DETECTED'), true);
    assert.equal(CONTENT_REJECTION_REASONS.has('TIGER_SNAPSHOT_DRIFT'), false);
    assert.equal(CONTENT_REJECTION_REASONS.has('KODEX_FID_NOT_FOUND'), false);

    const preservedAfterDrift = resolveFreshVerifiedEtfBasketSync({
      store,
      etfCode: '102110',
      refDay: '20261209',
      nowMs: Date.parse('2026-12-09T18:00:00+09:00'),
      masterInstruments: masterLookup,
    });
    assert.equal(preservedAfterDrift.ok, true);
    if (preservedAfterDrift.ok) {
      assert.equal(preservedAfterDrift.snapshotId, verified102110.snapshot.id);
      assert.equal(preservedAfterDrift.asOfDate, '20261208');
    }

    // 3) [dev-reviewer m1] weight === 0 이고 shares === null(수량 미제공)인 주식/비주식 행은 무음 제외하지 않고 ZERO_WEIGHT_UNKNOWN_SHARES rejected!
    const zeroEvalNullShares = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 1_000_000, reportedRatio: 100 },
        { rawCode: '000660', name: 'SK하이닉스', shares: null, evalAmount: 0, reportedRatio: 0 },
      ],
    });
    assert.equal(zeroEvalNullShares.status, 'rejected');
    if (zeroEvalNullShares.status === 'rejected') {
      assert.equal(zeroEvalNullShares.rejectReasonCode, 'ZERO_WEIGHT_UNKNOWN_SHARES');
    }

    const zeroRatioNullShares = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261209',
      refDay: '20261209',
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: null, reportedRatio: 100 },
        { rawCode: '000660', name: 'SK하이닉스', shares: null, evalAmount: null, reportedRatio: 0 },
      ],
    });
    assert.equal(zeroRatioNullShares.status, 'rejected');
    if (zeroRatioNullShares.status === 'rejected') {
      assert.equal(zeroRatioNullShares.rejectReasonCode, 'ZERO_WEIGHT_UNKNOWN_SHARES');
    }

    // 4) [dev-reviewer m3] scripts/sync-etf-pdf.ts --dry-run 비변이:
    //    존재하지 않는 DB 경로를 지정해도 빈 SQLite 파일·상위 디렉터리·WAL/SHM을 일절 생성하지 않고 안전하게 드라이런 결과 반환!
    const missingSubdir = join(dir, 'never-created-dry-run-dir');
    const missingDbPath = join(missingSubdir, 'workspace.sqlite');
    assert.equal(existsSync(missingSubdir), false);
    assert.equal(existsSync(missingDbPath), false);

    const dryMissingOpts = parseSyncEtfPdfArgs([
      '--db',
      missingDbPath,
      '--date',
      '20261209',
      '--dry-run',
    ]);
    const dryMissingRes = await runSyncEtfPdfCli(dryMissingOpts, {
      now: () => Date.parse('2026-12-09T18:00:00+09:00'),
    });
    assert.equal(dryMissingRes.ok, true);
    assert.equal(dryMissingRes.dryRun, true);
    assert.deepEqual(dryMissingRes.plannedCodes, ['069500', '229200']);
    assert.equal(existsSync(missingSubdir), false);
    assert.equal(existsSync(missingDbPath), false);
    assert.equal(existsSync(`${missingDbPath}-wal`), false);
    assert.equal(existsSync(`${missingDbPath}-shm`), false);

    // 기존 실존 DB에 대해서도 --dry-run 실행 전후 workspace 상태(예: playing=true)가 변이되지 않음을 증명!
    store.update((s) => {
      s.playing = true;
    });
    const dryExistingOpts = parseSyncEtfPdfArgs([
      '--db',
      join(dir, 'workspace.sqlite'),
      '--date',
      '20261209',
      '--dry-run',
    ]);
    const dryExistingRes = await runSyncEtfPdfCli(dryExistingOpts, {
      now: () => Date.parse('2026-12-09T18:00:00+09:00'),
    });
    assert.equal(dryExistingRes.ok, true);
    assert.equal(store.read().playing, true);
  }),
);

test(
  '457-1. [조건 1] TIGER pdfBaseDate 우선 고정(20261214/fixDate 20261211 회귀), 3차 (pdfBaseDate, fixDate, totCnt) 3중 일치 및 폴백 드리프트 검증',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
      { code: '000660', name: 'SK하이닉스', isin: 'KR7000660001', kind: 'stock', sector: '전기·전자' },
      { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
    ]);

    type Tiger457Scenario =
      | 'real_pdf_base_ahead_of_fix'
      | 'drift_fix_date_on_confirm'
      | 'drift_pdf_base_on_confirm'
      | 'drift_tot_cnt_on_confirm'
      | 'missing_pdf_base_fallback_drift'
      | 'malformed_pdf_base_fallback_ok'
      | 'malformed_pdf_base_fallback_drift';

    let scenario: Tiger457Scenario = 'real_pdf_base_ahead_of_fix';
    let jsonSeq = 0;
    const observedReqFixDates: Array<{ accept: string; fixDate: string }> = [];

    const transport: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const accept = headers.get('accept') ?? '';
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      const reqFixDate = form.get('fixDate') ?? '';
      observedReqFixDates.push({ accept, fixDate: reqFixDate });

      if (accept.includes('application/json')) {
        jsonSeq += 1;
        if (scenario === 'real_pdf_base_ahead_of_fix') {
          // 실제 TIGER 응답 모사: 요청 fixDate=20261214에 대해 pdfBaseDate=20261214, fixDate=20261211 반환.
          // 만약 클라이언트가 fixDate(20261211)를 재전송하면 서버가 1거래일 더 밀어 20261210을 반환하는 드리프트를 재현한다.
          const effectiveFixDate = reqFixDate === '20261214' ? '20261211' : '20261210';
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                pdfBaseDate: reqFixDate === '20261214' ? '20261214' : '20261211',
                fixDate: effectiveFixDate,
                totCnt: 2,
                paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        if (scenario === 'drift_fix_date_on_confirm') {
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                pdfBaseDate: '20261214',
                fixDate: jsonSeq % 2 === 0 ? '20261210' : '20261211',
                totCnt: 2,
                paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        if (scenario === 'drift_pdf_base_on_confirm') {
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                pdfBaseDate: jsonSeq % 2 === 0 ? '20261215' : '20261214',
                fixDate: '20261211',
                totCnt: 2,
                paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        if (scenario === 'drift_tot_cnt_on_confirm') {
          const cnt = jsonSeq % 2 === 0 ? 3 : 2;
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                pdfBaseDate: '20261214',
                fixDate: '20261211',
                totCnt: cnt,
                paginationInfo: { totalRecordCount: cnt, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        if (scenario === 'missing_pdf_base_fallback_drift') {
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                fixDate: jsonSeq % 2 === 0 ? '20261214' : '20261211',
                totCnt: 2,
                paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        if (scenario === 'malformed_pdf_base_fallback_ok') {
          return new Response(
            JSON.stringify({
              rtnData: {
                ksdFund: 'KR7102110004',
                pdfBaseDate: 'INVALID-DATE',
                fixDate: '20261211',
                totCnt: 2,
                paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
          );
        }

        // malformed_pdf_base_fallback_drift
        return new Response(
          JSON.stringify({
            rtnData: {
              ksdFund: 'KR7102110004',
              pdfBaseDate: 'INVALID-DATE',
              fixDate: jsonSeq % 2 === 0 ? '20261214' : '20261211',
              totCnt: 2,
              paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
        );
      }

      return new Response(
        buildTigerHtmlRows(
          [
            { code: '005930', name: '삼성전자', shares: '100', evalA: '990,000', ratio: '99.00' },
            { code: 'KRD010010001', name: '원화예금', shares: '10,000', evalA: '10,000', ratio: '1.00' },
          ],
          2,
        ),
        { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
      );
    };

    const svc = new EtfPdfSyncService({
      store,
      transport,
      now: () => Date.parse('2026-12-14T18:00:00+09:00'),
      hostPacingMs: 0,
      sleepFn: async () => {},
    });

    // 1) 실제 TIGER 응답(pdfBaseDate=20261214, fixDate=20261211): asOfDate=20261214 채택, 2차 HTML 및 3차 확인 모두 20261214 고정 전송 → verified
    scenario = 'real_pdf_base_ahead_of_fix';
    jsonSeq = 0;
    observedReqFixDates.length = 0;
    const okRes = await svc.sync({ codes: ['102110'], targetDate: '20261214' });
    assert.equal(okRes.verifiedCount, 1);
    assert.equal(okRes.results[0].asOfDate, '20261214');
    assert.deepEqual(
      observedReqFixDates.map((r) => r.fixDate),
      ['20261214', '20261214', '20261214'],
    );
    assert.equal(observedReqFixDates[1].accept, 'text/html');
    assert.equal(observedReqFixDates[2].accept, 'application/json');

    // 2) 3차 확인에서 fixDate / pdfBaseDate / totCnt 중 하나라도 변동되면 TIGER_SNAPSHOT_DRIFT 거부
    for (const driftCase of [
      'drift_fix_date_on_confirm',
      'drift_pdf_base_on_confirm',
      'drift_tot_cnt_on_confirm',
    ] as const) {
      scenario = driftCase;
      jsonSeq = 0;
      const driftRes = await svc.sync({ codes: ['102110'], targetDate: '20261214' });
      assert.equal(driftRes.results[0].outcome, 'rejected', driftCase);
      assert.equal(driftRes.results[0].reasonCode, 'TIGER_SNAPSHOT_DRIFT', driftCase);
    }

    // 3) pdfBaseDate 누락·비정상 폴백 시에도 fixDate로 고정 전송하며 드리프트 검증을 생략하지 않음
    scenario = 'malformed_pdf_base_fallback_ok';
    jsonSeq = 0;
    observedReqFixDates.length = 0;
    const fallbackOk = await svc.sync({ codes: ['102110'], targetDate: '20261214' });
    assert.equal(fallbackOk.verifiedCount, 1);
    assert.equal(fallbackOk.results[0].asOfDate, '20261211');
    assert.deepEqual(
      observedReqFixDates.map((r) => r.fixDate),
      ['20261214', '20261211', '20261211'],
    );

    for (const fallbackDriftCase of [
      'missing_pdf_base_fallback_drift',
      'malformed_pdf_base_fallback_drift',
    ] as const) {
      scenario = fallbackDriftCase;
      jsonSeq = 0;
      const res = await svc.sync({ codes: ['102110'], targetDate: '20261214' });
      assert.equal(res.results[0].outcome, 'rejected', fallbackDriftCase);
      assert.equal(res.results[0].reasonCode, 'TIGER_SNAPSHOT_DRIFT', fallbackDriftCase);
    }
  }),
);

test(
  '457-2. [조건 2] scheduleHostSlot 응답 완료 후 최소 1500ms + jitter 페이싱 및 긴 RTT에서도 0ms 연사 차단(가짜 타이머 검증)',
  withTempStore(async (store, _dir, t) => {
    assert.equal(ETF_PDF_HOST_PACING_MS, 1_500);
    assert.ok(ETF_PDF_HOST_PACING_JITTER_MS > 0);

    seedMasters(store, [
      { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
    ]);

    const baseNow = Date.parse('2026-12-14T18:00:00+09:00');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow });

    try {
      const callEvents: Array<{ url: string; startedAt: number; finishedAt: number }> = [];
      const firstRttMs = 4_000; // 1500ms 페이싱보다 훨씬 긴 RTT
      const expectedJitterMs = Math.floor(0.5 * ETF_PDF_HOST_PACING_JITTER_MS); // 250ms
      const expectedMinGapMs = ETF_PDF_HOST_PACING_MS + expectedJitterMs; // 1750ms

      const slowTransport: typeof fetch = async (input) => {
        const url = String(input);
        const startedAt = Date.now();
        const isFirst = callEvents.length === 0;
        const rttMs = isFirst ? firstRttMs : 200;

        await new Promise<void>((resolveDelay) => {
          setTimeout(resolveDelay, rttMs);
        });

        const finishedAt = Date.now();
        callEvents.push({ url, startedAt, finishedAt });

        if (url.includes('/api/v1/kodex/product.do')) {
          return new Response(
            JSON.stringify([{ fId: '2ETF01', stkTicker: '069500', fNm: 'KODEX 200' }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            gijunYMD: '20261214',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 99_500_000, ratio: 99.5 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      // 기본 hostPacingMs(1500ms) + hostPacingJitterMs(500ms) 사용, randomFn=0.5로 결정론적 지터(250ms) 검증
      const svc = new EtfPdfSyncService({
        store,
        transport: slowTransport,
        now: () => baseNow,
        randomFn: () => 0.5,
      });

      const syncPromise = svc.sync({ codes: ['069500'], targetDate: '20261214' });

      // t=0: 1차 요청(product.do) 시작, 아직 완료 전
      await Promise.resolve();
      assert.equal(callEvents.length, 0);

      // t=4000ms: 긴 RTT(4000ms) 후 1차 응답 완료
      t.mock.timers.tick(firstRttMs);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(callEvents.length, 1);
      assert.equal(callEvents[0].startedAt, baseNow);
      assert.equal(callEvents[0].finishedAt, baseNow + firstRttMs);

      // 응답 완료 직후 + (expectedMinGapMs - 1)ms 시점까지 2차 요청(product-pdf)은 아직 시작되지 않아야 함 (0ms 연사 차단!)
      t.mock.timers.tick(expectedMinGapMs - 1);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(callEvents.length, 1);

      // 정확히 1ms 더 경과(응답 완료 후 1750ms) → 2차 요청 시작, 200ms RTT 후 완료
      t.mock.timers.tick(1);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      t.mock.timers.tick(200);
      for (let i = 0; i < 6; i++) await Promise.resolve();

      const summary = await syncPromise;
      assert.equal(summary.verifiedCount, 1);
      assert.equal(callEvents.length, 2);

      const postCompletionGapMs = callEvents[1].startedAt - callEvents[0].finishedAt;
      assert.equal(
        postCompletionGapMs,
        expectedMinGapMs,
        `1차 응답 완료 후 2차 요청 시작 간격이 ${expectedMinGapMs}ms여야 함(실측 ${postCompletionGapMs}ms)`,
      );
      assert.ok(postCompletionGapMs >= 1_500);
    } finally {
      t.mock.timers.reset();
    }
  }),
);

test(
  '457-3. [조건 3] HTTP 429 · cf-mitigated · Cloudflare challenge 본문 감지 시 동일 호스트 즉시 서킷브레이커 중단 및 타 호스트 정상 유지',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
      { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
      { code: '091160', name: 'KODEX 반도체', isin: 'KR7091160002', kind: 'etf' },
      { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
    ]);

    const tigerSuccessResponse = (accept: string): Response => {
      if (accept.includes('application/json')) {
        return new Response(
          JSON.stringify({
            rtnData: {
              ksdFund: 'KR7102110004',
              pdfBaseDate: '20261214',
              fixDate: '20261211',
              totCnt: 2,
              paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } },
        );
      }
      return new Response(
        buildTigerHtmlRows(
          [
            { code: '005930', name: '삼성전자', shares: '100', evalA: '990,000', ratio: '99.00' },
            { code: 'KRD010010001', name: '원화예금', shares: '10,000', evalA: '10,000', ratio: '1.00' },
          ],
          2,
        ),
        { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
      );
    };

    const cases: Array<{
      name: string;
      makeKodexBlockResponse: () => Response;
    }> = [
      {
        name: 'http_429',
        makeKodexBlockResponse: () =>
          new Response('Too Many Requests', { status: 429, headers: { 'Content-Type': 'text/plain' } }),
      },
      {
        name: 'cf_mitigated_header',
        makeKodexBlockResponse: () =>
          new Response('Blocked', {
            status: 403,
            headers: { 'Content-Type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' },
          }),
      },
      {
        name: 'cloudflare_challenge_body_403',
        makeKodexBlockResponse: () =>
          new Response(
            '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>',
            { status: 403, headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
          ),
      },
    ];

    for (const tc of cases) {
      let kodexFetchCalls = 0;
      let tigerFetchCalls = 0;

      const svc = new EtfPdfSyncService({
        store,
        now: () => Date.parse('2026-12-14T18:00:00+09:00'),
        hostPacingMs: 0,
        sleepFn: async () => {},
        transport: async (input, init) => {
          const url = new URL(String(input));
          if (url.hostname === 'www.samsungfund.com') {
            kodexFetchCalls += 1;
            return tc.makeKodexBlockResponse();
          }
          if (url.hostname === 'investments.miraeasset.com') {
            tigerFetchCalls += 1;
            const accept = new Headers(init?.headers).get('accept') ?? '';
            return tigerSuccessResponse(accept);
          }
          throw new Error(`unexpected host: ${url.hostname}`);
        },
      });

      const res = await svc.sync({
        codes: ['069500', '091160', '102110'],
        targetDate: '20261214',
      });

      // Cloudflare 챌린지(cf-mitigated / 본문)는 재시도 없이 1회 즉시 차단, 순수 HTTP 429는 지수 백오프 3회 재시도(총 4회) 후 동일 호스트(091160) 0회 서킷브레이커 중단
      const expectedKodexCalls = tc.name === 'http_429' ? 4 : 1;
      assert.equal(kodexFetchCalls, expectedKodexCalls, `${tc.name}: KODEX transport 호출은 ${expectedKodexCalls}회여야 함`);
      assert.equal(res.results[0].code, '069500');
      assert.equal(res.results[0].outcome, 'rejected');
      assert.equal(res.results[0].reasonCode, 'UPSTREAM_HTTP_ERROR');
      assert.equal(res.results[1].code, '091160');
      assert.equal(res.results[1].outcome, 'rejected');
      assert.equal(res.results[1].reasonCode, 'UPSTREAM_HTTP_ERROR');

      // 타 호스트(TIGER 102110)는 서킷브레이커 영향 없이 정상 수집·검증 완료
      assert.equal(tigerFetchCalls, 3, `${tc.name}: TIGER 3단계 요청 정상 수행`);
      assert.equal(res.results[2].code, '102110');
      assert.equal(res.results[2].outcome, 'verified');
      assert.equal(res.verifiedCount, 1);
      assert.equal(res.rejectedCount, 2);
    }
  }),
);

test(
  '457-4. [조건 4] 3순위 자동수집 풀에서 해외·커버드콜·채권·TDF 제외 및 국내주식 ETF 우선 편입 + 명시적 단건 요청 허용 유지',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
      // 3순위 후보: 코드 오름차순으로 비-국내주식 ETF가 앞번호, 국내주식 ETF가 뒷번호에 위치
      { code: '110001', name: 'TIGER 미국S&P500', isin: 'KR7110001001', kind: 'etf' },
      { code: '110002', name: 'KODEX 차이나항셍테크', isin: 'KR7110002002', kind: 'etf' },
      { code: '110003', name: 'KODEX 200타겟위클리커버드콜', isin: 'KR7110003003', kind: 'etf' },
      { code: '110004', name: 'KODEX 국고채3년', isin: 'KR7110004004', kind: 'etf' },
      { code: '110005', name: 'KODEX CD금리액티브(합성)', isin: 'KR7110005005', kind: 'etf' },
      { code: '110006', name: 'KODEX TDF2050액티브', isin: 'KR7110006006', kind: 'etf' },
      { code: '110007', name: 'TIGER 배당+7%프리미엄다우존스', isin: 'KR7110007007', kind: 'etf' },
      { code: '410001', name: 'KODEX 반도체', isin: 'KR7410001001', kind: 'etf' },
      { code: '410002', name: 'TIGER 200 IT', isin: 'KR7410002002', kind: 'etf' },
      { code: '410003', name: 'KODEX MSCI Korea TR', isin: 'KR7410003003', kind: 'etf' },
      { code: '410004', name: 'KODEX 은행', isin: 'KR7410004004', kind: 'etf' },
    ]);

    assert.equal(isExcludedFromTier3AutoSync('TIGER 미국S&P500'), true);
    assert.equal(isExcludedFromTier3AutoSync('KODEX 200타겟위클리커버드콜'), true);
    assert.equal(isExcludedFromTier3AutoSync('KODEX 국고채3년'), true);
    assert.equal(isExcludedFromTier3AutoSync('KODEX TDF2050액티브'), true);
    assert.equal(isExcludedFromTier3AutoSync('KODEX 반도체'), false);
    assert.equal(isExcludedFromTier3AutoSync('KODEX MSCI Korea TR'), false);
    assert.equal(isExcludedFromTier3AutoSync('KODEX 은행'), false);

    let explicitFetchCalled = false;
    const svc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:00:00+09:00'),
      hostPacingMs: 0,
      transport: async (input) => {
        explicitFetchCalled = true;
        const url = String(input);
        if (url.includes('/api/v1/kodex/product.do')) {
          return new Response(
            JSON.stringify([{ fId: '2ETDF6', stkTicker: '110006', fNm: 'KODEX TDF2050액티브' }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            gijunYMD: '20261214',
            pdf: {
              list: [
                { itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 99_500_000, ratio: 99.5 },
                { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    // 3순위 자동수집 풀에서 해외·커버드콜·채권·TDF 제외, 국내주식 ETF 편입 확인
    const autoCodes = svc.selectAutoSyncEtfCodes('20261214');
    for (const excludedCode of ['110001', '110002', '110003', '110004', '110005', '110006', '110007']) {
      assert.equal(autoCodes.includes(excludedCode), false, `3순위 제외 대상 ${excludedCode}`);
    }
    for (const domesticCode of ['410001', '410002', '410003', '410004']) {
      assert.equal(autoCodes.includes(domesticCode), true, `국내주식 ETF ${domesticCode} 편입`);
    }

    // 명시적 단건 코드 요청은 3순위 필터와 무관하게 기존 허용 동작 그대로 수행
    const explicitRes = await svc.sync({ codes: ['110006'], targetDate: '20261214' });
    assert.equal(explicitFetchCalled, true);
    assert.equal(explicitRes.verifiedCount, 1);
    assert.equal(explicitRes.results[0].code, '110006');
  }),
);

test(
  '457-5. [조건 5·6] eval_amount 전행 evalA 존재 시 부분 reportedRatio 보완, 1%p 괴리·불변식·파생/재간접/해외 차단, reported_ratio PARTIAL_REPORTED_RATIO 및 NEGATIVE_EVAL_AMOUNT Fail-Closed 유지',
  () => {
    const knownStockCodes = new Set(['005930', '000660']);
    const knownEtfCodes = new Set(['069500', '148020']);

    // 1) basis === 'eval_amount' & hasAllEval === true: 현금/일부 행 reportedRatio 누락을 evalA 비중으로 보완해 verified 통과
    const partialEvalOk = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 60_000_000, reportedRatio: 60.0 },
        { rawCode: '000660', name: 'SK하이닉스', shares: 50, evalAmount: 39_000_000, reportedRatio: null },
        { rawCode: 'KRD010010001', name: '설정현금', shares: 0, evalAmount: 1_000_000, reportedRatio: null },
      ],
    });
    assert.equal(partialEvalOk.status, 'verified');
    if (partialEvalOk.status === 'verified') {
      assert.equal(partialEvalOk.basis, 'eval_amount');
      assert.ok(Math.abs(partialEvalOk.equityWeight - 0.99) < 1e-9);
      assert.ok(Math.abs(partialEvalOk.cashWeight - 0.01) < 1e-9);
      assert.equal(partialEvalOk.nonEquityWeight, 0);
      assert.ok(
        partialEvalOk.reportedRatioSum !== null && Math.abs(partialEvalOk.reportedRatioSum - 100) < 1e-9,
      );
    }

    // 2) 부분 reportedRatio 상황에서도 reportedRatio !== null 행의 1%p 괴리 검증은 그대로 유지
    const partialEvalDivergence = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 60_000_000, reportedRatio: 58.0 },
        { rawCode: '000660', name: 'SK하이닉스', shares: 50, evalAmount: 39_000_000, reportedRatio: 41.0 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: 1_000_000, reportedRatio: null },
      ],
    });
    assert.equal(partialEvalDivergence.status, 'rejected');
    if (partialEvalDivergence.status === 'rejected') {
      assert.equal(partialEvalDivergence.rejectReasonCode, 'RATIO_EVAL_DIVERGENCE');
    }

    // 3) 부분 reportedRatio 상황에서도 nonEquity <= 0.005, 파생/재간접/해외주식 즉시 차단 불변식 100% 유지
    const partialWithNonEquityExceeded = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 99_000_000, reportedRatio: 99.0 },
        { rawCode: 'KRD010010002', name: '미수배당금', shares: 0, evalAmount: 1_000_000, reportedRatio: null },
      ],
    });
    assert.equal(partialWithNonEquityExceeded.status, 'rejected');
    if (partialWithNonEquityExceeded.status === 'rejected') {
      assert.equal(partialWithNonEquityExceeded.rejectReasonCode, 'NON_EQUITY_WEIGHT_OUT_OF_RANGE');
    }

    // 보완 합계(reportedRatioSum)가 [99.5, 100.5]를 벗어나면 REPORTED_RATIO_SUM_OUT_OF_RANGE 거부
    const partialRatioSumOutOfRange = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 50_000_000, reportedRatio: 50.8 },
        { rawCode: '000660', name: 'SK하이닉스', shares: 50, evalAmount: 49_000_000, reportedRatio: 49.8 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: 1_000_000, reportedRatio: null },
      ],
    });
    assert.equal(partialRatioSumOutOfRange.status, 'rejected');
    if (partialRatioSumOutOfRange.status === 'rejected') {
      assert.equal(partialRatioSumOutOfRange.rejectReasonCode, 'REPORTED_RATIO_SUM_OUT_OF_RANGE');
    }

    const partialWithDerivative = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 99_900_000, reportedRatio: 99.9 },
        { rawCode: 'KR4A016C0004', name: '코스피200선물', shares: 1, evalAmount: 100_000, reportedRatio: null },
      ],
    });
    assert.equal(partialWithDerivative.status, 'rejected');
    if (partialWithDerivative.status === 'rejected') {
      assert.equal(partialWithDerivative.rejectReasonCode, 'DERIVATIVE_ROW_DETECTED');
    }

    const partialWithFof = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 99_900_000, reportedRatio: 99.9 },
        { rawCode: '148020', name: 'RISE 200', shares: 1, evalAmount: 100_000, reportedRatio: null },
      ],
    });
    assert.equal(partialWithFof.status, 'rejected');
    if (partialWithFof.status === 'rejected') {
      assert.equal(partialWithFof.rejectReasonCode, 'FUND_OF_FUNDS_CONSTITUENT');
    }

    const partialWithOverseas = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 99_900_000, reportedRatio: 99.9 },
        { rawCode: 'US0378331005', name: 'APPLE INC', shares: 1, evalAmount: 100_000, reportedRatio: null },
      ],
    });
    assert.equal(partialWithOverseas.status, 'rejected');
    if (partialWithOverseas.status === 'rejected') {
      assert.equal(partialWithOverseas.rejectReasonCode, 'NON_EQUITY_NONZERO_SHARES');
    }

    // 4) basis === 'reported_ratio'(evalAmount 전행 부재)에서는 PARTIAL_REPORTED_RATIO Fail-Closed 그대로 유지
    const ratioBasisPartial = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: null, reportedRatio: 99.0 },
        { rawCode: 'KRD010010001', name: '원화예금', shares: 0, evalAmount: null, reportedRatio: null },
      ],
    });
    assert.equal(ratioBasisPartial.status, 'rejected');
    if (ratioBasisPartial.status === 'rejected') {
      assert.equal(ratioBasisPartial.rejectReasonCode, 'PARTIAL_REPORTED_RATIO');
    }

    // 5) [조건 6] NEGATIVE_EVAL_AMOUNT(229200 등 4건)는 원시 JSON 실측 전까지 기존 Fail-Closed 유지
    const negativeEvalFailClosed = validateAndNormalizeEtfPdfRows({
      asOfDate: '20261214',
      refDay: '20261214',
      knownStockCodes,
      knownEtfCodes,
      rows: [
        { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: 101_000_000, reportedRatio: 101.0 },
        { rawCode: 'KRD010010001', name: '설정현금', shares: 0, evalAmount: -1_000_000, reportedRatio: null },
      ],
    });
    assert.equal(negativeEvalFailClosed.status, 'rejected');
    if (negativeEvalFailClosed.status === 'rejected') {
      assert.equal(negativeEvalFailClosed.rejectReasonCode, 'NEGATIVE_EVAL_AMOUNT');
    }
  },
);

test('463-424. [#463 M-1~M-4·N-1~N-3 + #424-4] JSD 무오탐·음성 대조·throw 큐해제·run 초기화·Retry-After 쿨다운·레버리지 제외·dry-run WAL 무사이드카', withTempStore(async (store, dir) => {
  assert.equal(SYNC_ETF_PDF_HTTP_TIMEOUT_MS, 300_000);
  assert.equal(isContentEtfRejectReason('PARTIAL_REPORTED_RATIO'), true);
  const partialRows = validateAndNormalizeEtfPdfRows({
    asOfDate: '20261214', refDay: '20261214', knownStockCodes: new Set(['005930', '000660']), knownEtfCodes: new Set(),
    rows: [
      { rawCode: '005930', name: '삼성전자', shares: 100, evalAmount: null, reportedRatio: 60.0 },
      { rawCode: '000660', name: 'SK하이닉스', shares: 50, evalAmount: null, reportedRatio: null },
    ],
  });
  assert.equal(partialRows.status, 'rejected');
  if (partialRows.status === 'rejected') assert.equal(partialRows.rejectReasonCode, 'PARTIAL_REPORTED_RATIO');
  for (const nm of ['KODEX 레버리지', 'KODEX 인버스', 'KODEX 200선물인버스2X']) assert.equal(isExcludedFromTier3AutoSync(nm), true);

  seedMasters(store, [
    { code: '005930', name: '삼성전자', isin: 'KR7005930003', kind: 'stock', sector: '전기·전자' },
    { code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' },
    { code: '091160', name: 'KODEX 반도체', isin: 'KR7091160002', kind: 'etf' },
    { code: '102110', name: 'TIGER 200', isin: 'KR7102110004', kind: 'etf' },
  ]);
  store.saveEtfSourceMapping({ etfCode: '069500', sourceKind: 'kodex_api', externalId: '2E9500', isin: 'KR7069500007', etfName: 'KODEX 200', nowIso: '2026-12-14T00:00:00Z' });
  store.saveEtfSourceMapping({ etfCode: '091160', sourceKind: 'kodex_api', externalId: '2E1160', isin: 'KR7091160002', etfName: 'KODEX 반도체', nowIso: '2026-12-14T00:00:00Z' });

  const warnings: string[] = [];
  const jsdHtml = `${buildTigerHtmlRows([{ code: '005930', name: '삼성전자', shares: '100', evalA: '990,000', ratio: '99.00' }, { code: 'KRD010010001', name: '원화예금', shares: '10,000', evalA: '10,000', ratio: '1.00' }], 2)}<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>`;
  const svcJsd = new EtfPdfSyncService({
    store, now: () => Date.parse('2026-12-14T18:00:00+09:00'), hostPacingMs: 0, onWarn: (w) => warnings.push(w.code),
    transport: async (_in, init) => (new Headers(init?.headers).get('accept') ?? '').includes('application/json')
      ? Response.json({ rtnData: { ksdFund: 'KR7102110004', pdfBaseDate: 'BAD', fixDate: '20261214', totCnt: 2, paginationInfo: { totalRecordCount: 2, totalPageCount: 1 } } })
      : new Response(jsdHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } }),
  });
  assert.equal((await svcJsd.sync({ codes: ['102110'], targetDate: '20261214' })).verifiedCount, 1);
  assert.equal(warnings.includes('TIGER_MALFORMED_PDF_BASE_DATE_FALLBACK'), true);

  let kodexCalls = 0, activeInFlight = 0, maxInFlight = 0, clockMs = Date.parse('2026-12-14T18:00:00+09:00');
  let mode: 'plain500' | 'throw_once' | 'cf200' | 'retry429' | 'ok' = 'plain500';
  const okKodex = () => Response.json({ gijunYMD: '20261214', pdf: { list: [{ itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 99_500_000, ratio: 99.5 }, { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 }] } });
  const svc = new EtfPdfSyncService({
    store, now: () => clockMs, hostPacingMs: 0, sleepFn: async () => {},
    transport: async () => {
      kodexCalls += 1; activeInFlight += 1; maxInFlight = Math.max(maxInFlight, activeInFlight);
      await new Promise((r) => setTimeout(r, 4)); activeInFlight -= 1;
      if (mode === 'plain500') return new Response('Server Error', { status: 500, headers: { 'Content-Type': 'text/plain' } });
      if (mode === 'throw_once' && kodexCalls === 1) throw new Error('socket hang up');
      if (mode === 'cf200') return new Response('<html><body><script>window._cf_chl_opt={};</script></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (mode === 'retry429') return new Response('Rate limit', { status: 429, headers: { 'Retry-After': '60' } });
      return okKodex();
    },
  });
  await svc.sync({ codes: ['069500', '091160'], targetDate: '20261214' });
  assert.ok(kodexCalls >= 2);
  kodexCalls = 0; mode = 'cf200';
  await svc.sync({ codes: ['069500', '091160'], targetDate: '20261214' });
  assert.equal(kodexCalls, 1);
  kodexCalls = 0; mode = 'throw_once';
  const afterThrow = await svc.sync({ codes: ['069500', '091160'], targetDate: '20261214' });
  assert.ok(kodexCalls >= 2 && afterThrow.results[1]?.outcome === 'verified' && maxInFlight === 1);
  kodexCalls = 0; mode = 'retry429';
  await svc.sync({ codes: ['069500'], targetDate: '20261214' });
  kodexCalls = 0; clockMs += 30_000;
  await svc.sync({ codes: ['091160'], targetDate: '20261214' });
  assert.equal(kodexCalls, 0);
  clockMs += 31_000; mode = 'ok';
  assert.equal((await svc.sync({ codes: ['091160'], targetDate: '20261214' })).verifiedCount, 1);

  const walDbPath = join(dir, 'closed-wal.sqlite');
  const tmpStore = new Store(walDbPath);
  seedMasters(tmpStore, [{ code: '069500', name: 'KODEX 200', isin: 'KR7069500007', kind: 'etf' }]);
  tmpStore.close();
  const dryRes = await runSyncEtfPdfCli(parseSyncEtfPdfArgs(['--db', walDbPath, '--dry-run', '--allow-live-db', '--date', '20261214']), { now: () => clockMs });
  assert.ok(dryRes.ok && dryRes.plannedCodes?.includes('069500'));
  assert.equal(existsSync(`${walDbPath}-wal`) || existsSync(`${walDbPath}-shm`), false);

  const corruptDbPath = join(dir, 'corrupt.sqlite');
  writeFileSync(corruptDbPath, 'NOT_A_VALID_SQLITE_FILE_HEADER_BYTES');
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('gon-etf-pdf-dryrun-')));
  await assert.rejects(() => runSyncEtfPdfCli(parseSyncEtfPdfArgs(['--db', corruptDbPath, '--dry-run', '--allow-live-db', '--date', '20261214']), { now: () => clockMs }));
  const leakedTmp = readdirSync(tmpdir()).filter((n) => n.startsWith('gon-etf-pdf-dryrun-') && !beforeTmp.has(n));
  assert.deepEqual(leakedTmp, []);
}));
