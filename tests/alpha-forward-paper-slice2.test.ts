/**
 * Alpha AB v1 사전 등록형 모의 전진 검증 Slice 2 단위·API 테스트 스위트 (`tests/alpha-forward-paper-slice2.test.ts`).
 *
 * 필수 검증 범위:
 * 1. Slice 1 잔여 Minor/Nit 선제 해소 회귀 검증 (`r1·r2·n1·n2`):
 *    - [r1] 실제 기업행위가 없는 시세 오탐 동결 종목에 대해 필수 메타데이터(`reason`, `approvedBy`, `detectedDate`)를 갖춘
 *           `no_corporate_action_verified` / `data_anomaly_cleared` 보조 이벤트로만 감사 봉인과 함께 해제 가능하며,
 *           매수 이전 과거 `exDate` 이벤트 백필(`wasCodeHeldEnteringExDate === false`) 시 영구 `CORP_ACTION_PENDING` 오차단이 0건임을 증명
 *    - [r2] 크래시 고아 레코드 대조 시 키뿐 아니라 정규화 payload 해시 불일치를 `ORPHAN_PAYLOAD_MISMATCH`로 차단하고,
 *           실제 정산에 반영된 `eventId`만 `appliedCorporateActionEventIds`에 기록됨을 증명
 *    - [n1 & n2] `PendingCorporateActionHold` 단일 선언 확인 및 합병 소멸 종목의 당일 봉 결측+존속법인 기준가 누락 시
 *                예외 throw 대신 일관된 `CORP_ACTION_PENDING` 상태 결과 반환 증명
 * 2. 콜드 패스 읽기 전용 조회 API (`GET /api/research/alpha-forward-paper`) 5대 검증:
 *    - ① `ensureService()` 미호출(`hasActiveService() === false`) 및 `research.sqlite` 미생성 증명
 *    - ② 미초기화 폴더에서 디스크 폴더·파일 생성 `0건` 및 HTTP `200` + `initialized: false` + 사전 등록 동결 규칙 반환 증명
 *    - ③ 다일 정산 + `CORP_ACTION_PENDING` 영속 보류 시드 원장에서 `10bp/5bp` 수치·보유 종목·벤치마크·절세액·체인 무결성 일치 증명
 *        (`GON_ALPHA_FORWARD_PAPER_DIR` 환경변수 주입 경로 포함)
 *    - ④ 해시 변조 원장에서 HTTP `200` + `chainValid: false` 경보 반환 증명
 *    - ⑤ `POST` / `PUT` / `PATCH` / `DELETE` 쓰기 요청 `405` 거부 증명
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { createResearchMount } from '../server/research/routes.ts';
import { Store } from '../server/store.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  type CorporateActionEventRecord,
} from '../shared/quant/corporate-actions.ts';
import {
  bootstrapForwardPaperRun,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  appendForwardChainRecord,
  buildSignedChainRecord,
  computePreSettlementOrphanIdentity,
  FORWARD_CHAIN_FILENAME,
  resolveSafeForwardLedgerPaths,
  verifyForwardPaperChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  FORWARD_CHAIN_GENESIS_PREV_SHA256,
  ForwardPaperError,
  freezeAlphaForwardPaperConfig,
  type CorpActionAppliedPayload,
  type ForwardChainRecord,
  type ForwardHoldClearanceAuxEvent,
  type ForwardPaperAuxEvent,
  type ForwardSymbolBarBundle,
  type FrozenAlphaForwardPaperConfig,
} from '../shared/research/alpha-forward-paper-types.ts';
import {
  computeNextRebalanceSchedule,
  formatCorporateActionTypeLabel,
  formatFinalVerdictLabel,
  formatKillSwitchReasonLabel,
  readAlphaForwardPaperDashboardView,
  type AlphaForwardPaperDashboardResponse,
  type AlphaForwardPaperInitializedView,
} from '../shared/research/alpha-forward-paper-view.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';

const SAMPLE_DOC_SHA256 = 'b'.repeat(64);
const SAMPLE_SOURCE_URL = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260601000001';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'gon-stock03-fp-slice2-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gon-stock03-fp-slice2-async-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function listenEphemeralLoopback(server: Server): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | string | null;
      if (!addr || typeof addr === 'string' || addr.port <= 0) {
        rejectPort(new Error('임시 루프백 포트를 바인딩하지 못했습니다.'));
        return;
      }
      resolvePort(addr.port);
    });
  });
}

async function closeHttpServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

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

function makeBullTrendPrice(basePrice: number, idx: number, dailyDrift = 0.0025): number {
  const wave = idx % 2 === 0 ? 1.006 : 0.996;
  const raw = basePrice * Math.pow(1 + dailyDrift, idx) * wave;
  return Math.max(1000, Math.round(raw / 100) * 100);
}

function createFixtureUniverse() {
  const allDatesYmd = krxTradingDates('2026-01-02', '2026-12-09');
  const evalStartIdx = 135;

  const specs: Array<{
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
    { code: '005930', name: '삼성전자', instrumentKind: 'stock', startPrice: 60_000, drift: 0.0032, tvWon: 500_000_000_000 },
    { code: '000660', name: 'SK하이닉스', instrumentKind: 'stock', startPrice: 140_000, drift: 0.0029, tvWon: 350_000_000_000 },
    { code: '035420', name: 'NAVER', instrumentKind: 'stock', startPrice: 180_000, drift: 0.0025, tvWon: 150_000_000_000 },
    { code: '005380', name: '현대차', instrumentKind: 'stock', startPrice: 210_000, drift: 0.0021, tvWon: 160_000_000_000 },
    { code: '105560', name: 'KB금융', instrumentKind: 'stock', startPrice: 70_000, drift: 0.0011, tvWon: 90_000_000_000 },
  ];

  const symbols = new Map<string, ForwardSymbolBarBundle>();
  for (const sp of specs) {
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
// 1. Slice 1 잔여 Minor/Nit (r1 · r2 · n1 · n2) 회귀 검증
// ============================================================================

test('[r1 회귀 1/2] 실제 기업행위가 없는 원시 시세 오탐 동결 종목은 필수 감사 필드(detectedDate·reason·approvedBy)가 완비된 verified 보조 이벤트로만 해제되고 체인에 봉인된다', () => {
  withTempDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    // d2 하루만 005930 원시 시세에 단일 피드 오탐(비정상 50% 급락, 실제 기업행위 없음)을 주입하고 d3에는 정상 원시 시세 복원
    const sam = symbols.get('005930')!;
    const anomalyRawBars = sam.rawBars.map((b) =>
      b.date === d2 ? { ...b, open: Math.round(b.open * 0.5), low: Math.round(b.low * 0.5), close: Math.round(b.close * 0.5) } : b,
    );
    symbols.set('005930', { ...sam, rawBars: anomalyRawBars });

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-r1-hold-clearance',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');
    const heldQtyD1 =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']?.qty ?? 0;
    assert.ok(heldQtyD1 > 0, 'd1 시가 체결 후 005930을 실제로 보유하고 있어야 합니다.');

    // d2: 단일 피드 이상치로 C1 보류 발생 -> 마감 초과 강제 동결(pendingCorporateActionHolds) 전환
    const r2Pending = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
    });
    assert.equal(r2Pending.status, 'CORP_ACTION_PENDING');

    const r2Frozen = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T21:00:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      forceMissedSealHoldOnPendingDeadlineExceeded: true,
    });
    assert.equal(r2Frozen.status, 'SETTLED_AND_SEALED');
    assert.equal(r2Frozen.pendingCorporateActionHolds?.length, 1);
    assert.equal(r2Frozen.pendingCorporateActionHolds?.[0]?.code, '005930');
    assert.equal(r2Frozen.pendingCorporateActionHolds?.[0]?.detectedDate, toIsoCalendarDate(d2));

    // d3: (a) 승인자(approvedBy) 누락 또는 detectedDate 불일치 보조 이벤트는 Fail-Closed 거부되어야 함
    const invalidClearanceMissingApprover: ForwardHoldClearanceAuxEvent = {
      eventId: 'aux-r1-invalid-no-approver',
      code: '005930',
      eventType: 'no_corporate_action_verified',
      announceDate: toIsoCalendarDate(d3),
      exDate: toIsoCalendarDate(d3),
      detectedDate: toIsoCalendarDate(d2),
      reason: 'DART·KIND 전수 조회 결과 기업행위 공시 0건 및 KIS 일시 원시 시세 오류 확인',
      approvedBy: '   ',
      verified: true,
      sourceKind: 'manual',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r3Rejected = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [invalidClearanceMissingApprover] },
    });
    assert.equal(
      r3Rejected.status,
      'CORP_ACTION_PENDING',
      'approvedBy가 비어 있는 오탐 해제 이벤트는 반드시 Fail-Closed 거부되어야 합니다.',
    );

    const wrongDateClearance: ForwardPaperAuxEvent = {
      ...invalidClearanceMissingApprover,
      eventId: 'aux-r1-wrong-detected-date',
      approvedBy: 'owner-gon',
      detectedDate: toIsoCalendarDate(d1), // 실제 감지일(d2)과 불일치
    };
    const r3WrongDate = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:20:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [wrongDateClearance] },
    });
    assert.equal(
      r3WrongDate.status,
      'CORP_ACTION_PENDING',
      '대상 detectedDate가 불일치하는 오탐 해제 이벤트는 거부되어야 합니다.',
    );

    // d3: (b) 사유·승인자·대상 detectedDate가 모두 일치하는 verified data_anomaly_cleared 이벤트로 동결 정상 해제 및 감사 기록 봉인
    const validClearance: ForwardPaperAuxEvent = {
      ...invalidClearanceMissingApprover,
      eventId: 'aux-r1-valid-data-anomaly-cleared',
      eventType: 'data_anomaly_cleared',
      approvedBy: 'owner-gon',
      detectedDate: toIsoCalendarDate(d2),
    };
    const r3Cleared = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T19:30:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [validClearance] },
    });
    assert.equal(r3Cleared.status, 'SETTLED_AND_SEALED');
    assert.deepEqual(
      r3Cleared.pendingCorporateActionHolds,
      [],
      '유효한 오탐 해제 보조 이벤트 적용 후 영속 보류 목록이 비워져야 합니다.',
    );

    const verifiedChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedChain.valid, true);
    const clearanceChainRec = verifiedChain.records.find(
      (r): r is ForwardChainRecord<'CORP_ACTION_APPLIED'> =>
        r.recordType === 'CORP_ACTION_APPLIED' &&
        (r.payload as CorpActionAppliedPayload).eventId === 'aux-r1-valid-data-anomaly-cleared',
    );
    assert.ok(clearanceChainRec, '체인에 오탐 보류 해제 감사 레코드가 영속 봉인되어야 합니다.');
    assert.deepEqual(clearanceChainRec!.payload.clearanceAudit, {
      detectedDate: toIsoCalendarDate(d2),
      approvedBy: 'owner-gon',
      reason: 'DART·KIND 전수 조회 결과 기업행위 공시 0건 및 KIS 일시 원시 시세 오류 확인',
    });
  });
});

test('[r1 회귀 2/2] lateUnappliedSuspects는 매수 이전 exDate의 과거 이벤트 백필을 오차단하지 않고, 실제 exDate 보유 중 누락된 과거 이벤트만 정확히 차단한다', () => {
  withTempDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;
    const d4 = allDatesYmd[evalStartIdx + 4]!;
    const d5 = allDatesYmd[evalStartIdx + 5]!;
    const d6 = allDatesYmd[evalStartIdx + 6]!;
    const d7 = allDatesYmd[evalStartIdx + 7]!;

    // 105560(KB금융)은 T_0에서는 5위(0.0019 < 005380 0.0021)라 미보유였다가,
    // d1~d5 동안 005380이 완만히 하락(-2%/일)하고 105560이 완만히 상승(+2%/일, 가격제한폭 이내)해 d5 신호 -> d6 시가에 신규 매수되게 구성
    const kbBars = buildSyntheticBars(allDatesYmd, (idx, ymd) => {
      const base = makeBullTrendPrice(70_000, idx, 0.0019);
      const boost = ymd >= d1 && ymd <= d6 ? 1.08 : ymd > d6 ? 1.09 : 1.0;
      const p = Math.round((base * boost) / 100) * 100;
      return { open: p, close: p, tradingValue: 250_000_000_000 };
    });
    symbols.set('105560', {
      code: '105560',
      name: 'KB금융',
      instrumentKind: 'stock',
      rawBars: kbBars,
      adjustedBars: kbBars,
    });
    const hyundai = symbols.get('005380')!;
    const hyundaiWeakerAfterD0 = hyundai.rawBars.map((b) =>
      b.date >= d1
        ? {
            ...b,
            open: Math.round((b.open * 0.82) / 100) * 100,
            high: Math.round((b.high * 0.82) / 100) * 100,
            low: Math.round((b.low * 0.82) / 100) * 100,
            close: Math.round((b.close * 0.82) / 100) * 100,
          }
        : b,
    );
    symbols.set('005380', {
      ...hyundai,
      rawBars: hyundaiWeakerAfterD0,
      adjustedBars: hyundaiWeakerAfterD0,
    });

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-r1-prebuy-backfill',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    for (const ymd of [d1, d2, d3, d4, d5, d6]) {
      const res = stepForwardPaperDay({
        ledgerDir,
        evalDate: toIsoCalendarDate(ymd),
        recordedAtIso: `${toIsoCalendarDate(ymd)}T18:15:00+09:00`,
        symbolsByCode: sliceBundlesAtYmd(symbols, ymd),
      });
      assert.equal(res.status, 'SETTLED_AND_SEALED');
    }

    const afterD6 = verifyForwardPaperChain(ledgerDir);
    const kbHeldOnD6 =
      afterD6.state!.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['105560']?.qty ?? 0;
    assert.ok(kbHeldOnD6 > 0, 'd6 정기 리밸런싱 체결 후 105560을 신규 보유해야 합니다.');

    // d7: 105560을 매수하기 전인 d2(exDate=d2, 당시 105560 보유 수량 0주)의 과거 배당 이벤트가 뒤늦게 백필됨 -> 오차단 없이 정상 통과!
    const backfilledPreBuyDiv: CorporateActionEventRecord = {
      eventId: 'ca-r1-prebuy-kb-div-d2',
      code: '105560',
      eventType: 'cash_dividend',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 1,
      cashAmount: 800,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r7Ok = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d7),
      recordedAtIso: `${toIsoCalendarDate(d7)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d7),
      corporateActions: { verifiedEvents: [backfilledPreBuyDiv] },
    });
    assert.equal(
      r7Ok.status,
      'SETTLED_AND_SEALED',
      'exDate(d2) 시점에 보유하지 않았던 종목(105560)의 과거 이벤트 백필은 오차단되면 안 됩니다.',
    );

    // 대조 검증: d2 당시 실제로 보유 중이었던 005930의 미적용 과거 이벤트(exDate=d3)가 d8에 뒤늦게 유입되면 정확히 CORP_ACTION_PENDING으로 차단!
    const d8 = allDatesYmd[evalStartIdx + 8]!;
    const missedHeldEvent: CorporateActionEventRecord = {
      eventId: 'ca-r1-missed-held-samsung-d3',
      code: '005930',
      eventType: 'cash_dividend',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d3),
      ratioNum: 1,
      ratioDen: 1,
      cashAmount: 361,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r8Blocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d8),
      recordedAtIso: `${toIsoCalendarDate(d8)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d8),
      corporateActions: { verifiedEvents: [backfilledPreBuyDiv, missedHeldEvent] },
    });
    assert.equal(
      r8Blocked.status,
      'CORP_ACTION_PENDING',
      'exDate(d3) 당시 실제 보유 중이었던 종목(005930)의 미적용 과거 이벤트는 반드시 차단해야 합니다.',
    );
  });
});

test('[r2 · n1 · n2 회귀] 비보유 종목 eventId 오염 방지, 크래시 고아 payload 해시 불일치 차단, 단일 타입 선언(n1) 및 소멸 종목 봉 결측 합병 기준가 누락 CORP_ACTION_PENDING 반환(n2)을 검증한다', () => {
  // n1: PendingCorporateActionHold 단일 선언 검증
  const typesSource = readFileSync(
    resolve(import.meta.dirname, '..', 'shared', 'research', 'alpha-forward-paper-types.ts'),
    'utf8',
  );
  const declMatches = typesSource.match(/export interface PendingCorporateActionHold\b/g) ?? [];
  assert.equal(declMatches.length, 1, 'PendingCorporateActionHold 선언은 정확히 1개여야 합니다.');

  withTempDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    // 105560은 약세로 미보유 상태 유지
    const weakBars = buildSyntheticBars(allDatesYmd, () => ({
      open: 50_000,
      close: 50_000,
      tradingValue: 80_000_000_000,
    }));
    symbols.set('105560', {
      code: '105560',
      name: 'KB금융',
      instrumentKind: 'stock',
      rawBars: weakBars,
      adjustedBars: weakBars,
    });

    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-r2-n2-test',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    // r2-(a): d1에 미보유 종목(105560)의 현금배당이 존재할 때 appliedCorporateActionEventIds에 오염되지 않음을 검증
    const unheldDivD1: CorporateActionEventRecord = {
      eventId: 'ca-r2-unheld-105560-div',
      code: '105560',
      eventType: 'cash_dividend',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d1),
      ratioNum: 1,
      ratioDen: 1,
      cashAmount: 500,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
      corporateActions: { verifiedEvents: [unheldDivD1] },
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');
    assert.equal(
      r1.settlementRecord!.payload.appliedCorporateActionEventIds.includes('ca-r2-unheld-105560-div'),
      false,
      '미보유 종목의 미적용 배당 eventId가 appliedCorporateActionEventIds에 들어가면 안 됩니다.',
    );

    // n2: d2에 보유 종목(000660)이 흡수합병으로 소멸하여 d2 당일 원시 봉이 아예 없고(결측) 존속법인(999999) 기준가도 누락된 경우
    //     throw 대신 status: 'CORP_ACTION_PENDING' (EX_DATE_BASE_PRICE_UNRESOLVED)을 일관되게 반환해야 함!
    const d2BundlesWithoutExtinguishedBar = sliceBundlesAtYmd(symbols, d2);
    const skBundle = d2BundlesWithoutExtinguishedBar.get('000660')!;
    d2BundlesWithoutExtinguishedBar.set('000660', {
      ...skBundle,
      rawBars: skBundle.rawBars.filter((b) => b.date < d2),
      adjustedBars: skBundle.adjustedBars.filter((b) => b.date < d2),
    });

    const missingSurvivorBaseMerger: ForwardPaperAuxEvent = {
      eventId: 'aux-n2-extinguished-no-bar-merger',
      code: '000660',
      eventType: 'merger_terms',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d2),
      survivingCode: '999999',
      survivingSharesPerOldNum: 1,
      survivingSharesPerOldDen: 2,
      verified: true,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    const chainBytesBeforeN2 = readFileSync(boot.paths.chainPath).byteLength;
    const snapshotBytesBeforeN2 = readFileSync(boot.paths.barSnapshotsPath).byteLength;

    const r2N2Result = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: d2BundlesWithoutExtinguishedBar,
      corporateActions: { auxEvents: [missingSurvivorBaseMerger] },
    });
    assert.equal(
      r2N2Result.status,
      'CORP_ACTION_PENDING',
      '합병 소멸 종목 당일 봉이 없더라도 throw 대신 CORP_ACTION_PENDING 상태를 반환해야 합니다.',
    );
    assert.ok(
      r2N2Result.pendingCorporateActions.some(
        (s) => s.code === '000660' && s.trigger === 'EX_DATE_BASE_PRICE_UNRESOLVED',
      ),
    );
    assert.equal(readFileSync(boot.paths.chainPath).byteLength, chainBytesBeforeN2);
    assert.equal(readFileSync(boot.paths.barSnapshotsPath).byteLength, snapshotBytesBeforeN2);

    // d2 정상 정산 진행
    const r2Normal = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:30:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
    });
    assert.equal(r2Normal.status, 'SETTLED_AND_SEALED');

    // r2-(b): d3 정산 직전 동일 키(DIVIDEND_ACCRUED:d3:ca-r2-div-d3)로 다른 금액(dpsWon=100 vs 재실행 dpsWon=999)이 적힌 크래시 고아 레코드가 남았을 때
    //         키만 보고 조용히 넘어가지 않고 ORPHAN_PAYLOAD_MISMATCH로 즉시 차단하며 appliedCorporateActionEventIds를 오염시키지 않음을 증명!
    const beforeD3 = verifyForwardPaperChain(ledgerDir);
    const staleOrphanRec = buildSignedChainRecord({
      seq: beforeD3.state!.headSeq + 1,
      runId: boot.runId,
      recordType: 'DIVIDEND_ACCRUED',
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      configFreezeSha256: boot.configFreezeSha256,
      prevRecordSha256: beforeD3.state!.headSha256,
      payload: {
        exDate: toIsoCalendarDate(d3),
        payDate: toIsoCalendarDate(d3),
        eventId: 'ca-r2-div-d3',
        eventType: 'cash_dividend',
        code: '005930',
        dpsWon: 100, // 낡은 payload
        entries: [],
      },
    });
    appendForwardChainRecord(boot.paths, staleOrphanRec);

    const midCrashCheck = verifyForwardPaperChain(ledgerDir);
    assert.equal(
      midCrashCheck.state!.appliedCorporateActionEventIds.has('ca-r2-div-d3'),
      false,
      'SETTLEMENT_SEALED 확정 전 미완결 고아 eventId는 applied 집합에 포함되면 안 됩니다.',
    );

    const changedDivD3: CorporateActionEventRecord = {
      eventId: 'ca-r2-div-d3',
      code: '005930',
      eventType: 'cash_dividend',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d3),
      ratioNum: 1,
      ratioDen: 1,
      cashAmount: 999, // 재실행 시 변경된 배당금 -> 정규화 payload 해시 불일치!
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    const chainBytesBeforeMismatch = readFileSync(boot.paths.chainPath).byteLength;
    const snapBytesBeforeMismatch = readFileSync(boot.paths.barSnapshotsPath).byteLength;

    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir,
          evalDate: toIsoCalendarDate(d3),
          recordedAtIso: `${toIsoCalendarDate(d3)}T19:30:00+09:00`,
          symbolsByCode: sliceBundlesAtYmd(symbols, d3),
          corporateActions: { verifiedEvents: [changedDivD3] },
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.code === 'ORPHAN_PAYLOAD_MISMATCH',
    );

    assert.equal(
      readFileSync(boot.paths.chainPath).byteLength,
      chainBytesBeforeMismatch,
      '고아 payload 불일치 거부 시 체인에 추가 바이트를 기록하면 안 됩니다.',
    );
    assert.equal(
      readFileSync(boot.paths.barSnapshotsPath).byteLength,
      snapBytesBeforeMismatch,
      '고아 payload 불일치 거부 시 스냅샷에 추가 바이트를 기록하면 안 됩니다.',
    );
  });
});

// ============================================================================
// 2. 콜드 패스 읽기 전용 조회 API (GET /api/research/alpha-forward-paper) 5대 검증
// ============================================================================

test('[API ①·②·⑤] 콜드 패스 GET /api/research/alpha-forward-paper는 ensureService()를 호출하지 않고, 미초기화 폴더에 파일 0건을 유지하며, 쓰기(POST/PUT/PATCH/DELETE)를 405로 거부한다', async () => {
  await withTempDirAsync(async (sandbox) => {
    const workspaceDbPath = join(sandbox, 'workspace.sqlite');
    const researchDbPath = join(sandbox, 'research.sqlite');
    // 아직 디스크에 존재하지 않는 미초기화 원장 하위 폴더
    const uninitializedPaperDir = join(sandbox, 'nonexistent-paper-forward');

    const mount = createResearchMount(
      {
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => workspaceDbPath,
      },
      {
        researchDbPath,
        forwardPaperDir: uninitializedPaperDir,
      },
    );

    const server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void mount.handle(req, res, pathname);
    });
    const port = await listenEphemeralLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // ①·② 미초기화 상태에서 GET 조회
      const getRes = await fetch(`${baseUrl}/api/research/alpha-forward-paper`);
      assert.equal(getRes.status, 200);
      const body = (await getRes.json()) as AlphaForwardPaperDashboardResponse;
      assert.equal(body.initialized, false);
      assert.equal(body.frozenRules.sleeveA.topN, 4);
      assert.equal(body.frozenRules.sleeveA.initialCapitalWon, 50_000_000);
      assert.equal(body.frozenRules.sleeveB.universeCount, 98);
      assert.equal(body.frozenRules.sleeveB.topN, 2);
      assert.equal(body.frozenRules.sleeveB.initialCapitalWon, 50_000_000);
      assert.equal(body.frozenRules.evaluationGates.interimTradingDays, 122);
      assert.equal(body.frozenRules.evaluationGates.finalTradingDays, 244);
      assert.equal(body.frozenRules.evaluationGates.finalP10ExcessPctPt, -26.05);
      assert.equal(body.frozenRules.evaluationGates.finalP90ExcessPctPt, 33.8);
      assert.equal(body.frozenRules.killSwitchThresholds.sleeveAMaxMdd10bpPct, 52);
      assert.equal(body.frozenRules.killSwitchThresholds.sleeveBPensionMaxMdd10bpPct, 51);
      assert.equal(body.frozenRules.killSwitchThresholds.combinedAbMaxMdd10bpPct, 46);

      // ensureService() 미호출 및 디스크 폴더·SQLite 생성 0건 증명
      assert.equal(mount.hasActiveService(), false, '콜드 패스 GET은 ensureService()를 호출하면 안 됩니다.');
      assert.equal(existsSync(researchDbPath), false, 'research.sqlite가 생성되면 안 됩니다.');
      assert.equal(existsSync(uninitializedPaperDir), false, '미초기화 원장 폴더가 생성되면 안 됩니다.');

      // ⑤ POST / PUT / PATCH / DELETE 쓰기 요청 전면 거부(405) 및 여전히 ensureService() 미호출 증명
      for (const writeMethod of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        const writeRes = await fetch(`${baseUrl}/api/research/alpha-forward-paper`, {
          method: writeMethod,
          headers: {
            Origin: baseUrl,
            'X-Workbench': 'local',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'mutate' }),
        });
        assert.equal(writeRes.status, 405, `${writeMethod} 요청은 405로 거부되어야 합니다.`);
      }
      assert.equal(mount.hasActiveService(), false);
      assert.equal(existsSync(uninitializedPaperDir), false);

      // 상시 운영 보호 경로 주입 시 400 UNSAFE_LEDGER_PATH 차단 검증(운영 디렉터리 무접촉)
      const unsafeMount = createResearchMount(
        {
          getRiskHalted: () => false,
          getWorkspaceDbPath: () => workspaceDbPath,
        },
        {
          researchDbPath,
          forwardPaperDir: join(homedir(), '.local', 'share', 'gon-stock03', 'data', 'sub'),
        },
      );
      const unsafeServer = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        void unsafeMount.handle(req, res, pathname);
      });
      const unsafePort = await listenEphemeralLoopback(unsafeServer);
      try {
        const unsafeRes = await fetch(`http://127.0.0.1:${unsafePort}/api/research/alpha-forward-paper`);
        assert.equal(unsafeRes.status, 400);
        const unsafeJson = (await unsafeRes.json()) as { code?: string };
        assert.equal(unsafeJson.code, 'UNSAFE_LEDGER_PATH');
      } finally {
        await closeHttpServer(unsafeServer);
        await unsafeMount.close();
      }
    } finally {
      await closeHttpServer(server);
      await mount.close();
    }
  });
});

test('[API ③·④] 다일 정산 + CORP_ACTION_PENDING 보류 시드 원장에서 10bp/5bp 수치·보유 종목·벤치마크·절세액 일치 및 해시 변조 시 chainValid:false 경보를 반환한다', async () => {
  await withTempDirAsync(async (sandbox) => {
    const ledgerDir = join(sandbox, 'seeded-paper-forward');
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    // d3에 005930 미등록 1:50 분할 급변을 주입해 마감 초과 영속 보류(pendingCorporateActionHolds) 상태 시드
    const sam = symbols.get('005930')!;
    symbols.set('005930', {
      ...sam,
      rawBars: sam.rawBars.map((b) =>
        b.date >= d3
          ? {
              ...b,
              open: Math.max(100, Math.round(b.open / 50)),
              high: Math.max(100, Math.round(b.high / 50)),
              low: Math.max(100, Math.round(b.low / 50)),
              close: Math.max(100, Math.round(b.close / 50)),
            }
          : b,
      ),
    });

    const boot = bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-api-seeded-run',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    // d1(시가 진입), d2(연금 슬리브 1위 보유 ETF 360750 분배금 발생으로 연금 0% vs 단일 일반계좌 15.4% 원천징수 절세 차이 유도)
    const distD2: ForwardPaperAuxEvent = {
      eventId: 'aux-slice2-api-dist-360750-d2',
      code: '360750',
      eventType: 'etf_distribution',
      announceDate: toIsoCalendarDate(d0),
      exDate: toIsoCalendarDate(d2),
      payDate: toIsoCalendarDate(d2),
      cashAmount: 200,
      verified: true,
      sourceKind: 'manual',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      corporateActions: { auxEvents: [distD2] },
    });
    const r3 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T21:00:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [distD2] },
      forceMissedSealHoldOnPendingDeadlineExceeded: true,
    });
    assert.equal(r3.status, 'SETTLED_AND_SEALED');

    const chainVerify = verifyForwardPaperChain(ledgerDir);
    assert.equal(chainVerify.valid, true);

    // makeServer + GON_ALPHA_FORWARD_PAPER_DIR 환경변수 주입으로 동적 포트(0) 격리 서버 기동
    const prevEnv = process.env.GON_ALPHA_FORWARD_PAPER_DIR;
    process.env.GON_ALPHA_FORWARD_PAPER_DIR = ledgerDir;
    const store = new Store(':memory:');
    const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
    const appServer = makeServer(store, kis, [0]);
    const port = await listenEphemeralLoopback(appServer);
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // ③ 정상 시드 원장 조회 및 10bp / 5bp 정밀 대조
      const res = await fetch(`${baseUrl}/api/research/alpha-forward-paper`);
      assert.equal(res.status, 200);
      const view = (await res.json()) as AlphaForwardPaperInitializedView;
      assert.equal(view.initialized, true);
      assert.equal(view.integrity.chainValid, true);
      assert.equal(view.integrity.tamperError, null);
      assert.deepEqual(view.integrity.corruptTailFiles, []);
      assert.equal(view.progress.runId, 'slice2-api-seeded-run');
      assert.equal(view.progress.settledTradingDays, 3);
      assert.equal(view.progress.targetTradingDays, 244);
      assert.equal(view.progress.missedSealCount, 1);

      const expectedComb10 = r3.settlementRecord!.payload.summaries10bp.find(
        (s) => s.portfolioId === 'combined_ab_50_50_pension',
      )!;
      const expectedComb5 = r3.settlementRecord!.payload.summaries5bp.find(
        (s) => s.portfolioId === 'combined_ab_50_50_pension',
      )!;
      const expectedBm3_10 = r3.settlementRecord!.payload.summaries10bp.find(
        (s) => s.portfolioId === 'bm3_two_account_no_transfer',
      )!;

      assert.equal(view.tiers.bps10.combined.equityWon, expectedComb10.equityWon);
      assert.equal(view.tiers.bps5.combined.equityWon, expectedComb5.equityWon);
      assert.ok(
        view.tiers.bps5.combined.equityWon >= view.tiers.bps10.combined.equityWon,
        '5bp 참고 원장 평가액은 10bp 주 판정 원장 이상이어야 합니다.',
      );
      assert.equal(
        Math.abs(
          view.tiers.bps10.benchmarks.bm3NoTransfer.excessReturnPctPt -
            (expectedComb10.totalReturnPct - expectedBm3_10.totalReturnPct),
        ) < 1e-9,
        true,
      );
      assert.ok(
        view.tiers.bps10.comparisons.singleGeneral385.taxSavedWon > 0,
        '연금 슬리브 분배금 과세이연으로 38.5% 단일 일반계좌 대비 양(+)의 절세 효과가 산출되어야 합니다.',
      );

      // 슬리브 A(005930 기업행위 보류 포함) & 슬리브 B 보유 종목 표 확인
      assert.ok(view.tiers.bps10.sleeveA.holdings.length >= 2);
      assert.ok(view.tiers.bps10.sleeveB.holdings.length >= 1);
      const samsungHolding = view.tiers.bps10.sleeveA.holdings.find((h) => h.code === '005930');
      assert.ok(samsungHolding);
      assert.equal(samsungHolding!.name, '삼성전자');
      assert.equal(samsungHolding!.status, 'CORP_ACTION_HOLD');
      assert.equal(samsungHolding!.statusLabel, '기업행위 보류');

      assert.equal(view.alerts.pendingCorporateActionHolds.length, 1);
      assert.equal(view.alerts.pendingCorporateActionHolds[0]!.code, '005930');
      assert.equal(view.tiers.bps10.dailySeries.length, 4); // T_0 + 3 정산일
      assert.ok(view.recentTimeline.length >= 6);

      // SQLite 파생 파일이나 WAL/SHM 부수 파일이 조회 때문에 새로 생기지 않았음 확인
      assert.equal(existsSync(boot.paths.sqlitePath), false);

      // ④ 해시 변조 원장에서 chainValid: false 경보 반환 증명
      const rawLines = readFileSync(boot.paths.chainPath, 'utf8').split('\n');
      // 두 번째 레코드 JSON 내부 문자열 1바이트 변조 (개행 완결 유지)
      rawLines[1] = rawLines[1]!.replace('"stepIndex":0', '"stepIndex":9');
      writeFileSync(boot.paths.chainPath, rawLines.join('\n'), 'utf8');

      const tamperedRes = await fetch(`${baseUrl}/api/research/alpha-forward-paper`);
      assert.equal(tamperedRes.status, 200);
      const tamperedView = (await tamperedRes.json()) as AlphaForwardPaperInitializedView;
      assert.equal(tamperedView.initialized, true);
      assert.equal(tamperedView.integrity.chainValid, false);
      assert.equal(tamperedView.integrity.errorCode, 'HASH_TAMPER_DETECTED');
      assert.ok((tamperedView.integrity.tamperError ?? '').length > 0);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.GON_ALPHA_FORWARD_PAPER_DIR;
      } else {
        process.env.GON_ALPHA_FORWARD_PAPER_DIR = prevEnv;
      }
      await closeHttpServer(appServer);
      store.close();
    }
  });
});

// ============================================================================
// 3. Slice 2 R2 적대적 감사 9건 회귀 검증 (M-1 · M-2 · m-1 · m-2 · m-5 · n-1 · n-2)
// ============================================================================

test('[R2 회귀 M-1 · n-1] 실제 미검증 1:50 액면분할 상태에서 no_corporate_action_verified 오해제를 Fail-Closed 거부하고, 해제 당일 C1 신규 이상치 재검사 및 MISSED_SEAL_HOLD reason 고아 해시를 강제한다', () => {
  // (1) 미검증 실제 1:50 액면분할(raw 1/50 하락 + adjusted/raw 50배 점프 및 raw 단독 하락 변형 모두) 오해제 차단
  withTempDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;
    const d4 = allDatesYmd[evalStartIdx + 4]!;

    // d2부터 실제 1:50 액면분할 발생: rawBars는 d2 이후 1/50로 하락, adjustedBars는 전 구간 1/50 소급 조정
    const sam = symbols.get('005930')!;
    const splitRawBars = sam.rawBars.map((b) =>
      b.date >= d2
        ? {
            ...b,
            open: Math.max(100, Math.round(b.open / 50)),
            high: Math.max(100, Math.round(b.high / 50)),
            low: Math.max(100, Math.round(b.low / 50)),
            close: Math.max(100, Math.round(b.close / 50)),
          }
        : b,
    );
    const splitAdjBars = sam.adjustedBars.map((b) => ({
      ...b,
      open: Math.max(100, Math.round(b.open / 50)),
      high: Math.max(100, Math.round(b.high / 50)),
      low: Math.max(100, Math.round(b.low / 50)),
      close: Math.max(100, Math.round(b.close / 50)),
    }));

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-r2-m1-block-fake-split-clearance',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');
    const preSplitEquity =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.equityWon;

    // d2부터 분할 후 시세 반영
    symbols.set('005930', {
      ...sam,
      rawBars: splitRawBars,
      adjustedBars: splitAdjBars,
    });

    // d2 당일 즉시 오해제 시도 -> 정량 검증에 의해 Fail-Closed 거부되어야 함
    const sameDayBogusClearance: ForwardHoldClearanceAuxEvent = {
      eventId: 'aux-m1-sameday-bogus-clearance',
      code: '005930',
      eventType: 'no_corporate_action_verified',
      announceDate: toIsoCalendarDate(d2),
      exDate: toIsoCalendarDate(d2),
      detectedDate: toIsoCalendarDate(d2),
      reason: '미검증 1:50 분할 당일 강제 오해제 시도',
      approvedBy: 'adversary-probe',
      verified: true,
      sourceKind: 'manual',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r2SameDayBlocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      corporateActions: { auxEvents: [sameDayBogusClearance] },
    });
    assert.equal(
      r2SameDayBlocked.status,
      'CORP_ACTION_PENDING',
      '실제 1:50 분할 당일 no_corporate_action_verified 오해제는 거부되어야 합니다.',
    );

    // d2 마감 초과 동결
    const r2Frozen = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T21:00:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
      forceMissedSealHoldOnPendingDeadlineExceeded: true,
    });
    assert.equal(r2Frozen.status, 'SETTLED_AND_SEALED');
    assert.equal(r2Frozen.pendingCorporateActionHolds?.length, 1);

    // d3: ① 빈 sourceUrl / 비정상 sourceDocSha256 거부 확인
    const emptyMetaClearance: ForwardHoldClearanceAuxEvent = {
      eventId: 'aux-m1-empty-source-meta',
      code: '005930',
      eventType: 'no_corporate_action_verified',
      announceDate: toIsoCalendarDate(d3),
      exDate: toIsoCalendarDate(d3),
      detectedDate: toIsoCalendarDate(d2),
      reason: '빈 출처 메타데이터 주입',
      approvedBy: 'adversary-probe',
      verified: true,
      sourceKind: 'manual',
      sourceUrl: '',
      sourceDocSha256: '',
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r3EmptyMetaBlocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [emptyMetaClearance] },
    });
    assert.equal(r3EmptyMetaBlocked.status, 'CORP_ACTION_PENDING');

    // d3: ② 메타데이터 형식이 모두 유효하더라도 1:50 분할 가격·계수 괴리가 그대로이면 Fail-Closed 거부!
    const wellFormedBogusClearance: ForwardHoldClearanceAuxEvent = {
      ...emptyMetaClearance,
      eventId: 'aux-m1-wellformed-bogus-split-clearance',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
    };
    const r3BogusBlocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:20:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [wellFormedBogusClearance] },
    });
    assert.equal(
      r3BogusBlocked.status,
      'CORP_ACTION_PENDING',
      '실제 1:50 분할 괴리가 남은 상태에서 no_corporate_action_verified는 반드시 거부되어야 합니다.',
    );
    assert.equal(
      r3BogusBlocked.pendingCorporateActions[0]?.trigger,
      'VERIFIED_EVENT_FACTOR_MISMATCH',
    );

    // d3: ③ 벤더 수정주가조차 아직 미반영(adj === raw)되어 adj/raw 비율이 1.0이더라도 원시 가격 1/50 낙폭으로 거부!
    symbols.set('005930', {
      ...sam,
      rawBars: splitRawBars,
      adjustedBars: splitRawBars,
    });
    const r3UnadjustedSplitBlocked = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:25:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { auxEvents: [wellFormedBogusClearance] },
    });
    assert.equal(
      r3UnadjustedSplitBlocked.status,
      'CORP_ACTION_PENDING',
      '원시 가격이 보류 기준가 대비 분할 낙폭을 유지하면 adj/raw=1이어도 해제를 거부해야 합니다.',
    );

    // 원장 슬리브 A 평가액이 허위 24% MDD로 붕괴·봉인되지 않았음을 증명
    const verifyAfterBlocks = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifyAfterBlocks.valid, true);
    assert.ok(
      verifyAfterBlocks.state!.portfolios10bp.sleeve_a_b5a_top4_fixed2022.equityWon >
        preSplitEquity * 0.95,
      '오해제 거부로 동결 종가가 유지되어 허위 평가액 붕괴가 0건이어야 합니다.',
    );

    // (2) 표준 1:50 분할 이벤트로 d3에 보류를 정상 해제할 때 d3 당일에 또 다른 신규 C1 이상치(+60% 폭등)가 있으면 건너뛰지 않고 탐지!
    const spikedD3SplitRawBars = splitRawBars.map((b) =>
      b.date === d3
        ? {
            ...b,
            open: Math.round(b.open * 1.6),
            high: Math.round(b.high * 1.65),
            close: Math.round(b.close * 1.6),
          }
        : b,
    );
    symbols.set('005930', {
      ...sam,
      rawBars: spikedD3SplitRawBars,
      adjustedBars: splitAdjBars,
    });
    const realSplitEv: CorporateActionEventRecord = {
      eventId: 'ca-m1-real-split-d2',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const r3ReleaseDaySpikeCaught = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:30:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { verifiedEvents: [realSplitEv] },
    });
    assert.equal(
      r3ReleaseDaySpikeCaught.status,
      'CORP_ACTION_PENDING',
      '보류 해제 당일(d3) 봉에 신규 C1 가격제한폭 이탈이 있으면 c1InspectCodes 재검사로 반드시 탐지해야 합니다.',
    );
    void d4;
  });

  // (3) [n-1] MISSED_SEAL_HOLD 고아 해시가 reason 필드 변조까지 정확히 구분하는지 검증
  const idA = computePreSettlementOrphanIdentity({
    recordType: 'MISSED_SEAL_HOLD',
    payload: {
      stepIndex: 1,
      missedTargetExecDate: '2026-08-03',
      missedSealCount: 1,
      reason: '일반 주문서 미봉인 누락',
    },
  });
  const idB = computePreSettlementOrphanIdentity({
    recordType: 'MISSED_SEAL_HOLD',
    payload: {
      stepIndex: 1,
      missedTargetExecDate: '2026-08-03',
      missedSealCount: 1,
      reason: '미검증 기업행위 마감 초과 강제 동결',
    },
  });
  assert.ok(idA && idB);
  assert.equal(idA!.orphanKey, idB!.orphanKey);
  assert.notEqual(
    idA!.normalizedPayloadSha256,
    idB!.normalizedPayloadSha256,
    'MISSED_SEAL_HOLD의 reason이 달라지면 고아 정규화 해시도 달라져야 합니다.',
  );
});

test('[R2 회귀 m-1] KRX 액면분할 거래정지(d2 volume=0 HALTED) 정산 후 거래 재개일(d3)에 공식 exDate=d2 분할 이벤트를 등록하면 데드락 없이 좌수×50·원가 보존으로 정상 정산된다', () => {
  withTempDir((ledgerDir) => {
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const d2 = allDatesYmd[evalStartIdx + 2]!;
    const d3 = allDatesYmd[evalStartIdx + 3]!;

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'slice2-r2-m1-halted-exdate-split',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });

    const r1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');
    const posD1 =
      r1.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930']!;
    assert.ok(posD1 && posD1.qty > 0);

    // d2: 구주권 제출 매매거래정지(volume = 0) 상태에서 무거래 HALTED 정산 확정
    const sam = symbols.get('005930')!;
    const haltedD2RawBars = sam.rawBars.map((b) =>
      b.date === d2 ? { ...b, volume: 0, tradingValue: 0 } : b,
    );
    symbols.set('005930', {
      ...sam,
      rawBars: haltedD2RawBars,
    });

    const r2Halted = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d2),
      recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d2),
    });
    assert.equal(r2Halted.status, 'SETTLED_AND_SEALED');
    assert.equal(
      r2Halted.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions[
        '005930'
      ]?.isHaltedToday,
      true,
    );

    // d2 직후 뷰 조회 시 거래정지 상태 라벨에 영문 'HALTED'가 노출되지 않고 순수 한국어 '거래정지'로 매핑되는지 확인
    const d2View = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(d2View.initialized, true);
    if (d2View.initialized) {
      const samRow = d2View.tiers.bps10.sleeveA.holdings.find((h) => h.code === '005930');
      assert.equal(samRow?.status, 'HALTED');
      assert.equal(samRow?.statusLabel, '거래정지');
    }

    // d3: 신주 변경상장 거래 재개(1/50 분할 시세 + 소급 수정주가) 및 공식 exDate = d2 1:50 분할 이벤트 큐레이션
    const resumedD3RawBars = haltedD2RawBars.map((b) =>
      b.date >= d3
        ? {
            ...b,
            open: Math.max(100, Math.round(b.open / 50)),
            high: Math.max(100, Math.round(b.high / 50)),
            low: Math.max(100, Math.round(b.low / 50)),
            close: Math.max(100, Math.round(b.close / 50)),
          }
        : b,
    );
    const resumedD3AdjBars = sam.adjustedBars.map((b) => ({
      ...b,
      open: Math.max(100, Math.round(b.open / 50)),
      high: Math.max(100, Math.round(b.high / 50)),
      low: Math.max(100, Math.round(b.low / 50)),
      close: Math.max(100, Math.round(b.close / 50)),
    }));
    symbols.set('005930', {
      ...sam,
      rawBars: resumedD3RawBars,
      adjustedBars: resumedD3AdjBars,
    });

    const officialHaltedSplit: CorporateActionEventRecord = {
      eventId: 'ca-halted-split-005930-ex-d2',
      code: '005930',
      eventType: 'split',
      announceDate: toIsoCalendarDate(d1),
      exDate: toIsoCalendarDate(d2),
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: SAMPLE_SOURCE_URL,
      sourceDocSha256: SAMPLE_DOC_SHA256,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };

    const r3Resumed = stepForwardPaperDay({
      ledgerDir,
      evalDate: toIsoCalendarDate(d3),
      recordedAtIso: `${toIsoCalendarDate(d3)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d3),
      corporateActions: { verifiedEvents: [officialHaltedSplit] },
    });
    assert.equal(
      r3Resumed.status,
      'SETTLED_AND_SEALED',
      '연속 거래정지 무체결 구간의 exDate=d2 공식 분할 이벤트는 재개일(d3)에 데드락 없이 적용되어야 합니다.',
    );

    const posD3 =
      r3Resumed.settlementRecord!.payload.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions[
        '005930'
      ]!;
    assert.equal(posD3.qty, posD1.qty * 50, '보유 좌수가 정확히 50배로 승계되어야 합니다.');
    assert.equal(
      posD3.totalCostBasisWon,
      posD1.totalCostBasisWon,
      '총 취득원가가 100% 보존되어야 합니다.',
    );

    const d3View = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(d3View.initialized, true);
    if (d3View.initialized) {
      const caTimeline = d3View.recentTimeline.find(
        (item) => item.recordType === 'CORP_ACTION_APPLIED',
      );
      assert.ok(
        caTimeline?.summary.includes('액면분할 (1:50)'),
        `타임라인 요약이 한국어 라벨('액면분할 (1:50)')로 매핑되어야 합니다: ${caTimeline?.summary}`,
      );
    }
  });
});

test('[R2 회귀 M-2 · m-2 · m-5] 상위 심볼릭 링크 차단, TRUNCATED_TAIL_DETECTED·크기 상한·FIFO 비블로킹 방어, 비정수 리밸런싱 주기 O(1) 계산 및 STE-KO 라벨 규격을 검증한다', async () => {
  await withTempDirAsync(async (sandbox) => {
    const workspaceDbPath = join(sandbox, 'isolated-workspace.sqlite');
    const researchDbPath = join(sandbox, 'isolated-research.sqlite');

    // (1) [m-2] 상위 부모 디렉터리 심볼릭 링크 우회 차단 (resolveSafeForwardLedgerPaths + HTTP 400)
    const realTargetRoot = join(sandbox, 'real-target');
    mkdirSync(join(realTargetRoot, 'nested-ledger'), { recursive: true });
    const symlinkParent = join(sandbox, 'symlink-parent');
    symlinkSync(realTargetRoot, symlinkParent);
    const viaAncestorSymlinkDir = join(symlinkParent, 'nested-ledger');

    assert.throws(
      () => resolveSafeForwardLedgerPaths(viaAncestorSymlinkDir, { ensureDir: false }),
      (err: unknown) => err instanceof ForwardPaperError && err.code === 'UNSAFE_LEDGER_PATH',
      '상위 부모 디렉터리가 심볼릭 링크인 경로는 UNSAFE_LEDGER_PATH로 즉시 거부해야 합니다.',
    );

    const symlinkMount = createResearchMount(
      {
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => workspaceDbPath,
      },
      {
        researchDbPath,
        forwardPaperDir: viaAncestorSymlinkDir,
      },
    );
    const symlinkServer = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void symlinkMount.handle(req, res, pathname);
    });
    const symlinkPort = await listenEphemeralLoopback(symlinkServer);
    try {
      const res = await fetch(
        `http://127.0.0.1:${symlinkPort}/api/research/alpha-forward-paper`,
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'UNSAFE_LEDGER_PATH');
    } finally {
      await closeHttpServer(symlinkServer);
      await symlinkMount.close();
    }

    // (2) [M-2] TRUNCATED_TAIL_DETECTED 시 corrupt_unreadable 및 runId: null 반환 + 크기 상한 초과 차단
    const truncDir = join(sandbox, 'truncated-ledger');
    const { allDatesYmd, evalStartIdx, symbols } = createFixtureUniverse();
    const d0 = allDatesYmd[evalStartIdx]!;
    const d1 = allDatesYmd[evalStartIdx + 1]!;
    const boot = bootstrapForwardPaperRun({
      ledgerDir: truncDir,
      runId: 'slice2-r2-truncated-tail',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      initialSymbolsByCode: sliceBundlesAtYmd(symbols, d0),
    });
    stepForwardPaperDay({
      ledgerDir: truncDir,
      evalDate: toIsoCalendarDate(d1),
      recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
      symbolsByCode: sliceBundlesAtYmd(symbols, d1),
    });

    // 크기 상한 초과(maxChainReadBytes: 256) 읽기 전용 에러 보고 검증
    const oversizedReport = verifyForwardPaperChain(truncDir, {
      quarantineTruncatedTail: false,
      maxChainReadBytes: 256,
    });
    assert.equal(oversizedReport.valid, false);
    assert.equal(oversizedReport.errorCode, 'LEDGER_FILE_OVERSIZED_OR_INVALID');

    // 개행 없는 절단 꼬리 주입
    appendFileSync(boot.paths.chainPath, '{"seq":99,"incomplete":true', 'utf8');
    const truncView = readAlphaForwardPaperDashboardView(truncDir);
    assert.equal(truncView.initialized, true);
    if (truncView.initialized) {
      assert.equal(truncView.integrity.chainValid, false);
      assert.equal(truncView.integrity.errorCode, 'TRUNCATED_TAIL_DETECTED');
      assert.equal(truncView.progress.lifecycleStatus, 'corrupt_unreadable');
      assert.equal(truncView.progress.runId, null);
    }

    // (3) [M-2] 명명된 파이프(FIFO)가 원장 파일 자리에 놓여도 O_NONBLOCK + 일반 파일 선검증으로 블로킹 없이 즉시 경보 반환
    const fifoDir = join(sandbox, 'fifo-ledger');
    mkdirSync(fifoDir, { recursive: true });
    const fifoChainPath = join(fifoDir, FORWARD_CHAIN_FILENAME);
    const mkfifoRes = spawnSync('mkfifo', [fifoChainPath]);
    if (mkfifoRes.status === 0) {
      const fifoMount = createResearchMount(
        {
          getRiskHalted: () => false,
          getWorkspaceDbPath: () => workspaceDbPath,
        },
        {
          researchDbPath,
          forwardPaperDir: fifoDir,
        },
      );
      const fifoServer = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        void fifoMount.handle(req, res, pathname);
      });
      const fifoPort = await listenEphemeralLoopback(fifoServer);
      try {
        const t0 = performance.now();
        const res = await fetch(
          `http://127.0.0.1:${fifoPort}/api/research/alpha-forward-paper`,
          { signal: AbortSignal.timeout(2_000) },
        );
        const elapsedMs = performance.now() - t0;
        assert.equal(res.status, 200);
        assert.ok(elapsedMs < 1_000, `FIFO 경로에서 블로킹 없이 응답해야 합니다(${elapsedMs}ms).`);
        const fifoBody = (await res.json()) as AlphaForwardPaperInitializedView;
        assert.equal(fifoBody.initialized, true);
        assert.equal(fifoBody.integrity.chainValid, false);
        assert.equal(fifoBody.integrity.errorCode, 'LEDGER_FILE_OVERSIZED_OR_INVALID');
      } finally {
        await closeHttpServer(fifoServer);
        await fifoMount.close();
      }
    }

    // (4) [M-2] 비정수(1.5)·거대 정수(1e15) rebalanceEveryTradingDays O(1) 리밸런싱 계산 무블로킹 증명
    assert.deepEqual(computeNextRebalanceSchedule(3, 1.5, 0.7), {
      nextRebalanceStepIndex: 4,
      tradingDaysUntilNextRebalance: 1,
    });
    const hugeSchedule = computeNextRebalanceSchedule(10, 1e15, -3);
    assert.ok(Number.isInteger(hugeSchedule.nextRebalanceStepIndex));
    assert.ok(hugeSchedule.tradingDaysUntilNextRebalance >= 1);

    // 자체 해시 일관성을 갖춘 비정수 rebalanceEveryTradingDays: 1.5 RUN_BOOTSTRAPPED 디스크 원장 GET 검증
    const nonIntDir = join(sandbox, 'non-int-reb-ledger');
    const cleanBoot = bootstrapForwardPaperRun({
      ledgerDir: nonIntDir,
      runId: 'slice2-r2-non-integer-rebalance',
      startedDate: toIsoCalendarDate(d0),
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
    });
    const mutatedFrozenCfg: FrozenAlphaForwardPaperConfig = {
      ...freezeAlphaForwardPaperConfig().config,
      rebalanceEveryTradingDays: 1.5,
    };
    const mutatedCfgSha = canonicalJsonSha256(mutatedFrozenCfg);
    const selfConsistentNonIntBoot = buildSignedChainRecord({
      seq: 1,
      runId: 'slice2-r2-non-integer-rebalance',
      recordType: 'RUN_BOOTSTRAPPED',
      recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
      configFreezeSha256: mutatedCfgSha,
      prevRecordSha256: FORWARD_CHAIN_GENESIS_PREV_SHA256,
      payload: {
        ...cleanBoot.bootstrapRecord.payload,
        frozenConfig: mutatedFrozenCfg,
      },
    });
    writeFileSync(
      cleanBoot.paths.chainPath,
      `${canonicalJsonStringify(selfConsistentNonIntBoot)}\n`,
      'utf8',
    );
    const tStart = performance.now();
    const nonIntView = readAlphaForwardPaperDashboardView(nonIntDir);
    const nonIntElapsed = performance.now() - tStart;
    assert.ok(nonIntElapsed < 200, `O(1) 계산으로 즉시 반환되어야 합니다(${nonIntElapsed}ms).`);
    assert.equal(nonIntView.initialized, true);
    if (nonIntView.initialized) {
      assert.equal(nonIntView.integrity.chainValid, true);
      assert.equal(Number.isInteger(nonIntView.progress.nextRebalanceStepIndex), true);
    }

    // (5) [m-5] 한국어 Enum 매핑 및 STE-KO startupProcedure 12어절 상한 검증
    for (const stepText of nonIntView.frozenRules.startupProcedure) {
      const wordCount = stepText.trim().split(/\s+/).length;
      assert.ok(
        wordCount <= 12,
        `STE-KO UI 안내문 어절 상한(12어절) 초과(${wordCount}어절): "${stepText}"`,
      );
    }
    assert.equal(formatCorporateActionTypeLabel('split'), '액면분할');
    assert.equal(formatKillSwitchReasonLabel('MDD_BREACH'), '최대 낙폭 한도 초과');
    assert.equal(
      formatFinalVerdictLabel('ELIGIBLE_FOR_SATELLITE_REVIEW'),
      '소액 위성 심의 상정 적격',
    );
  });
});
