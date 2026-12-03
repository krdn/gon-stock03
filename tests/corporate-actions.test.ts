/**
 * 이슈 #333 PR A-1 독립 기업행위(corporate_action_factors) 순수 수학 · append-only 원장 · 교차검증 · 오프라인 CLI 전 매트릭스 단위 테스트.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  CORPORATE_ACTION_RULE_VERSION,
  RAW_EXECUTION_DIAGNOSTIC_CODES,
  computeAsOfAdjustmentFactor,
  computeCorporateActionEventsSha256,
  computeExDateBasePrice,
  crossCheckCorporateActionFactors,
  deriveAsOfAdjustmentFactor,
  gcdBigInt,
  isCorporateActionCoverageSatisfied,
  positiveBigIntFractionToNumber,
  resolveActiveCorporateActionEvents,
  validateCorporateActionSourceUrl,
  type CorporateActionEventRecord,
  type CorporateActionPriceObservation,
} from '../shared/quant/index.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import {
  RAW_EXECUTION_DIAGNOSTIC_LABELS,
  formatRawExecutionDiagnosticLabel,
} from '../src/components/research/research-helpers.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const IMPORT_CLI_PATH = resolve(REPO_ROOT, 'scripts', 'import-corporate-actions.ts');
const TSX_BIN_PATH = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');

const SHA_A = '1111111111111111111111111111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222222222222222222222222222';
const SHA_C = '3333333333333333333333333333333333333333333333333333333333333333';
const SHA_D = '4444444444444444444444444444444444444444444444444444444444444444';

function makeEvent(overrides: Partial<CorporateActionEventRecord> & { eventId: string }): CorporateActionEventRecord {
  return {
    code: '005930',
    eventType: 'split',
    announceDate: '2024-04-01',
    exDate: '2024-05-02',
    ratioNum: 1,
    ratioDen: 50,
    exBasePrice: null,
    prevCloseRef: null,
    cashAmount: null,
    sourceKind: 'dart',
    sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
    sourceDocSha256: SHA_A,
    ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    supersedesEventId: null,
    ...overrides,
  };
}

test('1. ex_date - 1 / ex_date / ex_date + 1 경계 및 전 이벤트 유형(split·reverse_split·bonus_issue·cash_dividend) 검증', () => {
  const splitEvent = makeEvent({
    eventId: 'ev-split-50',
    eventType: 'split',
    announceDate: '2024-04-15',
    exDate: '2024-05-02',
    ratioNum: 1,
    ratioDen: 50,
  });

  // ex_date - 1 (2024-04-30): tradeDate < exDate <= asOf -> factor = 1/50 = 0.02
  const beforeEx = deriveAsOfAdjustmentFactor({
    events: [splitEvent],
    code: '005930',
    tradeDate: '2024-04-30',
    asOf: '2024-05-10',
  });
  assert.equal(beforeEx.factor, 0.02);
  assert.equal(beforeEx.ratioNum, '1');
  assert.equal(beforeEx.ratioDen, '50');
  assert.deepEqual(beforeEx.appliedEventIds, ['ev-split-50']);

  // YYYYMMDD 입력도 동일하게 정규화 처리
  assert.equal(computeAsOfAdjustmentFactor([splitEvent], '005930', '20240430', '20240510'), 0.02);

  // ex_date 당일 (2024-05-02): tradeDate === exDate -> 이미 분할 후 가격이므로 factor === 1
  const onEx = deriveAsOfAdjustmentFactor({
    events: [splitEvent],
    code: '005930',
    tradeDate: '2024-05-02',
    asOf: '2024-05-10',
  });
  assert.equal(onEx.factor, 1);
  assert.equal(onEx.ratioNum, '1');
  assert.equal(onEx.ratioDen, '1');
  assert.deepEqual(onEx.appliedEventIds, []);

  // ex_date + 1 (2024-05-03): tradeDate > exDate -> factor === 1
  const afterEx = deriveAsOfAdjustmentFactor({
    events: [splitEvent],
    code: '005930',
    tradeDate: '2024-05-03',
    asOf: '2024-05-10',
  });
  assert.equal(afterEx.factor, 1);

  // asOf < ex_date (2024-04-30 기준 시점): 미래 분할 미반영 -> factor === 1
  const beforeAsOf = deriveAsOfAdjustmentFactor({
    events: [splitEvent],
    code: '005930',
    tradeDate: '2024-04-29',
    asOf: '2024-04-30',
  });
  assert.equal(beforeAsOf.factor, 1);

  // 역분할/액면병합(reverse_split 5:1 -> factor = 5)
  const reverseSplit = makeEvent({
    eventId: 'ev-rev-5',
    code: '000660',
    eventType: 'reverse_split',
    announceDate: '2024-06-01',
    exDate: '2024-06-20',
    ratioNum: 5,
    ratioDen: 1,
    sourceDocSha256: SHA_B,
  });
  assert.equal(computeAsOfAdjustmentFactor([reverseSplit], '000660', '2024-06-19', '2024-06-25'), 5);
  assert.equal(computeAsOfAdjustmentFactor([reverseSplit], '000660', '2024-06-20', '2024-06-25'), 1);

  // 무상증자(bonus_issue 100% 1:2 -> factor = 0.5) + 현금배당(cash_dividend -> factor = 1 분리)
  const bonusEvent = makeEvent({
    eventId: 'ev-bonus-2',
    code: '035420',
    eventType: 'bonus_issue',
    announceDate: '2024-07-01',
    exDate: '2024-07-15',
    ratioNum: 1,
    ratioDen: 2,
    sourceDocSha256: SHA_C,
  });
  const cashDivEvent = makeEvent({
    eventId: 'ev-cash-div',
    code: '035420',
    eventType: 'cash_dividend',
    announceDate: '2024-12-10',
    exDate: '2024-12-27',
    ratioNum: 1,
    ratioDen: 1,
    cashAmount: 1_200,
    sourceDocSha256: SHA_D,
  });

  const cashOnlyWindow = deriveAsOfAdjustmentFactor({
    events: [bonusEvent, cashDivEvent],
    code: '035420',
    tradeDate: '2024-12-20',
    asOf: '2024-12-30',
  });
  assert.equal(cashOnlyWindow.factor, 1, '현금배당 단독 구간은 factor === 1이어야 합니다.');
  assert.deepEqual(cashOnlyWindow.ignoredCashDividendEventIds, ['ev-cash-div']);

  const combinedWindow = deriveAsOfAdjustmentFactor({
    events: [bonusEvent, cashDivEvent],
    code: '035420',
    tradeDate: '2024-07-10',
    asOf: '2024-12-30',
  });
  assert.equal(combinedWindow.factor, 0.5);
  assert.deepEqual(combinedWindow.appliedEventIds, ['ev-bonus-2']);
  assert.deepEqual(combinedWindow.ignoredCashDividendEventIds, ['ev-cash-div']);
});

test('2. 동일일 복수 이벤트 결정론 BigInt 기약분수 누적 및 거대 분수 오버플로 안전 변환', () => {
  assert.equal(gcdBigInt(250n, 100n), 50n);

  // 동일 ex_date(2025-03-10)에 2/3 비율과 3/8 비율 이벤트가 역순 입력되어도 기약분수 1/4 = 0.25로 정확히 수렴
  const evB = makeEvent({
    eventId: 'ev-same-b',
    announceDate: '2025-02-20',
    exDate: '2025-03-10',
    ratioNum: 3,
    ratioDen: 8,
    sourceDocSha256: SHA_B,
  });
  const evA = makeEvent({
    eventId: 'ev-same-a',
    announceDate: '2025-02-20',
    exDate: '2025-03-10',
    ratioNum: 2,
    ratioDen: 3,
    sourceDocSha256: SHA_A,
  });

  const forward = deriveAsOfAdjustmentFactor({
    events: [evA, evB],
    code: '005930',
    tradeDate: '2025-03-07',
    asOf: '2025-03-12',
  });
  const reversed = deriveAsOfAdjustmentFactor({
    events: [evB, evA],
    code: '005930',
    tradeDate: '2025-03-07',
    asOf: '2025-03-12',
  });

  assert.equal(forward.factor, 0.25);
  assert.equal(forward.ratioNum, '1');
  assert.equal(forward.ratioDen, '4');
  assert.deepEqual(forward.appliedEventIds, ['ev-same-a', 'ev-same-b']);
  assert.deepEqual(forward, reversed);

  // IEEE-754 MAX_VALUE(~1.79e308)를 초과하는 거대 서로소 BigInt 분수도 NaN 없이 유한 양수로 변환
  const hugeNum = 3n ** 700n;
  const hugeDen = 2n * 3n ** 700n + 1n;
  const hugeRatio = positiveBigIntFractionToNumber(hugeNum, hugeDen);
  assert.ok(Number.isFinite(hugeRatio) && Math.abs(hugeRatio - 0.5) < 1e-12);
});

test('3. announce_date > asOf 미래 공시 누출(Look-Ahead) 차단 및 시점별 supersedes_event_id 정정·취소 검증', () => {
  // 3-1) ex_date <= asOf 이더라도 announce_date > asOf(지연/사후 정정 공시)이면 미래 공시 누출 차단
  const delayedDisclosure = makeEvent({
    eventId: 'ev-delayed',
    announceDate: '2025-05-20',
    exDate: '2025-05-10',
    ratioNum: 1,
    ratioDen: 10,
  });
  const asOfBeforeAnnounce = deriveAsOfAdjustmentFactor({
    events: [delayedDisclosure],
    code: '005930',
    tradeDate: '2025-05-08',
    asOf: '2025-05-15',
    enforceAnnounceLeExDate: false,
  });
  assert.equal(asOfBeforeAnnounce.factor, 1, 'announce_date > asOf인 공시는 미래 누출 방지를 위해 제외되어야 합니다.');

  const asOfAfterAnnounce = deriveAsOfAdjustmentFactor({
    events: [delayedDisclosure],
    code: '005930',
    tradeDate: '2025-05-08',
    asOf: '2025-05-20',
    enforceAnnounceLeExDate: false,
  });
  assert.equal(asOfAfterAnnounce.factor, 0.1);

  // 3-2) 초기 공시(ev-v1: 1/2, announce 2025-04-01) -> 정정 공시(ev-v2: 1/5, announce 2025-04-10, ex_date 2025-04-15)
  const evV1 = makeEvent({
    eventId: 'ev-v1',
    announceDate: '2025-04-01',
    exDate: '2025-04-15',
    ratioNum: 1,
    ratioDen: 2,
    sourceDocSha256: SHA_A,
  });
  const evV2 = makeEvent({
    eventId: 'ev-v2',
    announceDate: '2025-04-10',
    exDate: '2025-04-15',
    ratioNum: 1,
    ratioDen: 5,
    sourceDocSha256: SHA_B,
    supersedesEventId: 'ev-v1',
  });

  // 2025-04-05 시점에는 ev-v2가 아직 미공시이므로 활성 이벤트는 ev-v1 단독
  const activeEarly = resolveActiveCorporateActionEvents([evV1, evV2], { asOf: '2025-04-05' });
  assert.deepEqual(activeEarly.map((e) => e.eventId), ['ev-v1']);

  // 2025-04-20 시점에는 ev-v2가 ev-v1을 대체하여 factor = 1/5 = 0.2
  const activeLate = resolveActiveCorporateActionEvents([evV1, evV2], { asOf: '2025-04-20' });
  assert.deepEqual(activeLate.map((e) => e.eventId), ['ev-v2']);
  assert.equal(computeAsOfAdjustmentFactor([evV1, evV2], '005930', '2025-04-14', '2025-04-20'), 0.2);

  // 3-3) 공시 취소(ev-v3: 1:1 비율로 ev-v2 대체) -> factor === 1 복원
  const evCancel = makeEvent({
    eventId: 'ev-v3-cancel',
    announceDate: '2025-04-12',
    exDate: '2025-04-15',
    ratioNum: 1,
    ratioDen: 1,
    sourceDocSha256: SHA_C,
    supersedesEventId: 'ev-v2',
  });
  assert.equal(
    computeAsOfAdjustmentFactor([evV1, evV2, evCancel], '005930', '2025-04-14', '2025-04-20'),
    1,
  );
});

test('4. ResearchStore append-only 트리거(UPDATE/DELETE 차단) · supersedes 정정 트랜잭션 · events_sha256 결정성 실증', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-store-append-only-'));
  const resPath = join(tmpDir, 'research.sqlite');
  const wsPath = join(tmpDir, 'workspace.sqlite');

  const store = new ResearchStore({
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
  });

  try {
    const firstImport = store.importCorporateActions({
      coverage: {
        symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2026-11-30' }],
      },
      events: [
        {
          eventId: 'ev-orig-1',
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-01',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 10,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
          sourceDocSha256: SHA_A,
        },
      ],
    });
    assert.equal(firstImport.insertedCount, 1);
    assert.equal(firstImport.ledgerVersion?.version, 1);
    const shaV1 = firstImport.eventsSha256;

    // 직접 SQLite 핸들로 corporate_action_events 및 corporate_action_ledger_versions UPDATE/DELETE 시도 -> 트리거 즉시 차단!
    const directDb = new DatabaseSync(resPath);
    try {
      assert.throws(
        () => {
          directDb
            .prepare('UPDATE corporate_action_events SET ratio_den = 50 WHERE event_id = ?')
            .run('ev-orig-1');
        },
        /corporate_action_events is append-only/,
      );
      assert.throws(
        () => {
          directDb
            .prepare('DELETE FROM corporate_action_events WHERE event_id = ?')
            .run('ev-orig-1');
        },
        /corporate_action_events is append-only/,
      );
      assert.throws(
        () => {
          directDb
            .prepare("UPDATE corporate_action_ledger_versions SET status = 'verified' WHERE version = 1")
            .run();
        },
        /corporate_action_ledger_versions is append-only/,
      );
      assert.throws(
        () => {
          directDb
            .prepare('DELETE FROM corporate_action_ledger_versions WHERE version = 1')
            .run();
        },
        /corporate_action_ledger_versions is append-only/,
      );
    } finally {
      directDb.close();
    }

    // 정정은 오직 supersedes_event_id 신규 이벤트 추가로만 가능(version = 2 단조 증가 + 새 eventsSha256)
    const correctionImport = store.importCorporateActions({
      events: [
        {
          eventId: 'ev-corr-2',
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-10',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 50,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240410000002',
          sourceDocSha256: SHA_B,
          supersedesEventId: 'ev-orig-1',
        },
      ],
    });
    assert.equal(correctionImport.ledgerVersion?.version, 2);
    assert.notEqual(correctionImport.eventsSha256, shaV1);
    assert.equal(store.countCorporateActionEvents(), 2, '원본 행과 정정 행 모두 append-only 보존');

    const activeNow = store.listCorporateActionEvents({ activeOnly: true });
    assert.equal(activeNow.length, 1);
    assert.equal(activeNow[0]!.eventId, 'ev-corr-2');
    assert.equal(activeNow[0]!.ratioDen, 50);

    // 과거 ledgerVersion = 1 기준 조회 시 원본 이벤트 스냅샷 그대로 재현
    const atV1 = store.listCorporateActionEvents({ maxLedgerVersion: 1, activeOnly: true });
    assert.equal(atV1.length, 1);
    assert.equal(atV1[0]!.eventId, 'ev-orig-1');
    assert.equal(computeCorporateActionEventsSha256(atV1).sha256, shaV1);
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. 합성 픽스처(액면분할 1건 + 무상증자 1건 + 현금배당 1건) KIS raw/adjusted 교차검증 통과 및 1건 누락 시 불일치 탐지·무자동수정 검증', () => {
  // 시나리오:
  // - 2024-03-04 ~ 2024-03-08: 분할 전·무상 전 (원주가 200,000원 -> 사후 수정주가 200,000 * (1/5) * (1/2) = 20,000원, factor = 0.1)
  // - 2024-03-11: 액면분할 1:5 ex_date -> 원주가 40,000원, 사후 무상증자(1:2)만 남으므로 수정주가 20,000원 (factor = 0.5)
  // - 2024-06-10: 무상증자 100%(1:2) ex_date -> 원주가 20,000원, 수정주가 20,000원 (factor = 1)
  // - 2024-12-27: 현금배당 500원 ex_date -> 가격 조정계수 불변(factor = 1), 원주가 21,000원, 수정주가 21,000원
  const split1to5 = makeEvent({
    eventId: 'synth-split-1to5',
    code: '005930',
    eventType: 'split',
    announceDate: '2024-02-15',
    exDate: '2024-03-11',
    ratioNum: 1,
    ratioDen: 5,
    sourceDocSha256: SHA_A,
  });
  const bonus1to2 = makeEvent({
    eventId: 'synth-bonus-1to2',
    code: '005930',
    eventType: 'bonus_issue',
    announceDate: '2024-05-20',
    exDate: '2024-06-10',
    ratioNum: 1,
    ratioDen: 2,
    sourceDocSha256: SHA_B,
  });
  const cashDiv500 = makeEvent({
    eventId: 'synth-cash-500',
    code: '005930',
    eventType: 'cash_dividend',
    announceDate: '2024-12-02',
    exDate: '2024-12-27',
    ratioNum: 1,
    ratioDen: 1,
    cashAmount: 500,
    sourceDocSha256: SHA_C,
  });

  const observations: CorporateActionPriceObservation[] = [
    { date: '2024-03-07', rawClose: 200_000, adjustedClose: 20_000 },
    { date: '2024-03-08', rawClose: 205_000, adjustedClose: 20_500 },
    { date: '2024-03-11', rawClose: 41_000, adjustedClose: 20_500 },
    { date: '2024-06-07', rawClose: 42_000, adjustedClose: 21_000 },
    { date: '2024-06-10', rawClose: 21_000, adjustedClose: 21_000 },
    { date: '2024-12-26', rawClose: 21_500, adjustedClose: 21_500 },
    { date: '2024-12-27', rawClose: 21_000, adjustedClose: 21_000 },
  ];

  const fullEvents = [split1to5, bonus1to2, cashDiv500];
  const passReport = crossCheckCorporateActionFactors({
    events: fullEvents,
    asOf: '2024-12-30',
    symbols: [{ code: '005930', observations }],
  });

  assert.equal(passReport.passed, true);
  assert.equal(passReport.totalCheckedDays, 7);
  assert.equal(passReport.totalMismatchDays, 0);
  assert.deepEqual(passReport.mismatchCandidates, []);

  // 무상증자(bonus1to2) 1건을 누락시킨 상태에서 교차검증 실행 -> 2024-06-10 이전 4거래일 전부 불일치 보고 + 입력 원장 불변(자동 수정 0건)
  const incompleteEvents = [split1to5, cashDiv500];
  const snapshotBefore = JSON.stringify(incompleteEvents);

  const failReport = crossCheckCorporateActionFactors({
    events: incompleteEvents,
    asOf: '2024-12-30',
    symbols: [{ code: '005930', observations }],
  });

  assert.equal(JSON.stringify(incompleteEvents), snapshotBefore, '교차검증기는 입력 원장을 절대 수정해서는 안 됩니다.');
  assert.equal(failReport.passed, false);
  assert.equal(failReport.totalMismatchDays, 4);
  assert.deepEqual(
    failReport.mismatchCandidates.map((m) => m.date),
    ['2024-03-07', '2024-03-08', '2024-03-11', '2024-06-07'],
  );
  assert.ok(
    failReport.mismatchCandidates.every(
      (m) => m.candidateHint === 'MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT',
    ),
  );
});

test('6. computeExDateBasePrice: 명시 기준가 우선 · 비율+KRX 호가 유도 · EX_DATE_BASE_UNRESOLVED Fail-Closed 검증', () => {
  const splitNoExplicit = makeEvent({
    eventId: 'ev-exbase-derived',
    code: '005930',
    eventType: 'split',
    announceDate: '2024-04-01',
    exDate: '2024-05-02',
    ratioNum: 1,
    ratioDen: 3,
    exBasePrice: null,
  });

  // 1) 일반 거래일(ex_date 아님): 원본 prevRawClose 그대로 반환, basePriceSource === 'raw'
  const rawRes = computeExDateBasePrice({
    events: [splitNoExplicit],
    code: '005930',
    tradeDate: '2024-05-03',
    prevRawClose: 75_000,
    isEtf: false,
  });
  assert.equal(rawRes.ok, true);
  if (rawRes.ok) {
    assert.equal(rawRes.basePriceSource, 'raw');
    assert.equal(rawRes.originalPrevRawClose, 75_000);
    assert.equal(rawRes.effectiveBasePrice, 75_000);
  }

  // 2) ex_date 당일 + exBasePrice 미지정: 100,000 * (1/3) = 33,333.33... -> 주식 2만~5만 구간 호가단위(50원) 반올림 = 33,350원
  const derivedRes = computeExDateBasePrice({
    events: [splitNoExplicit],
    code: '005930',
    tradeDate: '2024-05-02',
    prevRawClose: 100_000,
    isEtf: false,
  });
  assert.equal(derivedRes.ok, true);
  if (derivedRes.ok) {
    assert.equal(derivedRes.basePriceSource, 'ex_date_adjusted');
    assert.equal(derivedRes.originalPrevRawClose, 100_000);
    assert.equal(derivedRes.effectiveBasePrice, 33_350);
    assert.deepEqual(derivedRes.appliedEventIds, ['ev-exbase-derived']);
  }

  // 3) ex_date 당일 + 명시된 exBasePrice(33,300원, 50원 호가 정렬): 명시값 우선 사용
  const splitExplicit = makeEvent({
    eventId: 'ev-exbase-explicit',
    code: '005930',
    eventType: 'rights_issue',
    announceDate: '2024-04-01',
    exDate: '2024-05-02',
    ratioNum: 1,
    ratioDen: 3,
    exBasePrice: 33_300,
  });
  const explicitRes = computeExDateBasePrice({
    events: [splitExplicit],
    code: '005930',
    tradeDate: '2024-05-02',
    prevRawClose: 100_000,
    isEtf: false,
  });
  assert.equal(explicitRes.ok, true);
  if (explicitRes.ok) {
    assert.equal(explicitRes.basePriceSource, 'ex_date_adjusted');
    assert.equal(explicitRes.effectiveBasePrice, 33_300);
  }

  // 4) 호가 미정렬 exBasePrice(33,313원) 또는 prevCloseRef 불일치 또는 비유한 prevRawClose -> EX_DATE_BASE_UNRESOLVED
  const misalignedExplicit = makeEvent({
    ...splitExplicit,
    eventId: 'ev-bad-tick',
    exBasePrice: 33_313,
  });
  const badTickRes = computeExDateBasePrice({
    events: [misalignedExplicit],
    code: '005930',
    tradeDate: '2024-05-02',
    prevRawClose: 100_000,
    isEtf: false,
  });
  assert.equal(badTickRes.ok, false);
  if (!badTickRes.ok) {
    assert.equal(badTickRes.reasonCode, 'EX_DATE_BASE_UNRESOLVED');
  }

  const prevCloseMismatchEvent = makeEvent({
    ...splitNoExplicit,
    eventId: 'ev-prev-ref-mismatch',
    prevCloseRef: 99_000,
  });
  const mismatchRefRes = computeExDateBasePrice({
    events: [prevCloseMismatchEvent],
    code: '005930',
    tradeDate: '2024-05-02',
    prevRawClose: 100_000,
    isEtf: false,
  });
  assert.equal(mismatchRefRes.ok, false);
  if (!mismatchRefRes.ok) {
    assert.equal(mismatchRefRes.reasonCode, 'EX_DATE_BASE_UNRESOLVED');
  }

  const zeroPrevRes = computeExDateBasePrice({
    events: [splitNoExplicit],
    code: '005930',
    tradeDate: '2024-05-02',
    prevRawClose: 0,
    isEtf: false,
  });
  assert.equal(zeroPrevRes.ok, false);
});

test('7. sourceUrl 보안 검증기 및 프론트엔드 구조화 진단 사유 라벨 8종 완비 검증', () => {
  assert.equal(
    validateCorporateActionSourceUrl('https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250102000123'),
    'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250102000123',
  );

  const rejectedUrls = [
    'http://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250102000123',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@dart.fss.or.kr/main.do',
    'https://@dart.fss.or.kr/main.do',
    'https://dart.fss.or.kr:8443/main.do',
    'https://127.0.0.1/main.do',
    'https://localhost/main.do',
    'https://dart.fss.or.kr/main.do?appsecret=supersecret',
    'https://dart.fss.or.kr/main.do?acct=12345678-01',
  ];
  for (const bad of rejectedUrls) {
    assert.throws(() => validateCorporateActionSourceUrl(bad), `비허용 URL 통과 불가: ${bad}`);
  }

  assert.equal(
    isCorporateActionCoverageSatisfied(
      { symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2026-11-30' }] },
      '005930',
      '20250610',
    ),
    true,
  );
  assert.equal(
    isCorporateActionCoverageSatisfied(
      { symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2026-11-30' }] },
      '005930',
      '2021-12-30',
    ),
    false,
  );

  for (const code of RAW_EXECUTION_DIAGNOSTIC_CODES) {
    const label = RAW_EXECUTION_DIAGNOSTIC_LABELS[code];
    assert.equal(typeof label, 'string');
    assert.ok(label.length > 0);
    assert.equal(formatRawExecutionDiagnosticLabel(code), label);
  }
  assert.equal(formatRawExecutionDiagnosticLabel('UNKNOWN_CODE'), '원주가 실행 대조 상태 미확인');
});

test('8. scripts/import-corporate-actions.ts CLI: --help, --dry-run 무쓰기, 멱등 재실행, 필드 충돌 거부, 비-https·주말/휴장일·DB별칭 거부', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-import-ca-cli-'));
  const resDb = join(tmpDir, 'isolated-research.sqlite');
  const wsDb = join(tmpDir, 'workspace.sqlite');
  const validJsonPath = join(tmpDir, 'valid-ca.json');
  const conflictJsonPath = join(tmpDir, 'conflict-ca.json');
  const badUrlJsonPath = join(tmpDir, 'bad-url-ca.json');
  const holidayJsonPath = join(tmpDir, 'holiday-ca.json');

  try {
    // 1) Node 24 --no-warnings 및 tsx 양쪽 --help exit 0 확인
    const helpNode = execFileSync(process.execPath, ['--no-warnings', IMPORT_CLI_PATH, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.match(helpNode, /독립 기업행위\(corporate_action_factors\)/);

    const helpTsx = execFileSync(TSX_BIN_PATH, [IMPORT_CLI_PATH, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.match(helpTsx, /--dry-run/);

    const validPayload = {
      coverage: {
        symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2026-11-30' }],
      },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-01',
          exDate: '2024-05-02', // 2024-05-02 목요일 (정상 KRX 거래일)
          ratioNum: 1,
          ratioDen: 50,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
          sourceDocSha256: SHA_A,
        },
      ],
    };
    writeFileSync(validJsonPath, JSON.stringify(validPayload, null, 2), 'utf8');

    // 2) --dry-run 실행 시 exit 0 및 DB 파일 미생성 보장
    const dryOut = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        validJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--dry-run',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const dryReport = JSON.parse(dryOut) as Record<string, unknown>;
    assert.equal(dryReport.status, 'DRY_RUN_OK');
    assert.equal(dryReport.insertedCount, 1);
    assert.equal(existsSync(resDb), false, '--dry-run은 연구 DB 파일을 디스크에 생성해서는 안 됩니다.');

    // 3) 본 임포트 실행 -> IMPORTED (ledgerVersion = 1)
    const impOut1 = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        validJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const impReport1 = JSON.parse(impOut1) as Record<string, unknown>;
    assert.equal(impReport1.status, 'IMPORTED');
    assert.equal(impReport1.ledgerVersion, 1);
    assert.equal(impReport1.insertedCount, 1);

    // 4) 동일 파일 멱등 재실행 -> IDEMPOTENT_NOOP (exit 0, replayed=true, ledgerVersion 불변 1)
    const impOut2 = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        validJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const impReport2 = JSON.parse(impOut2) as Record<string, unknown>;
    assert.equal(impReport2.status, 'IDEMPOTENT_NOOP');
    assert.equal(impReport2.replayed, true);
    assert.equal(impReport2.ledgerVersion, 1);
    assert.equal(impReport2.insertedCount, 0);
    assert.equal(impReport2.skippedCount, 1);

    // 5) 동일 멱등 키 + 비율 필드 충돌(ratioDen: 25) -> exit 1 (CORPORATE_ACTION_CONFLICT) 거부
    writeFileSync(
      conflictJsonPath,
      JSON.stringify({
        ...validPayload,
        events: [{ ...validPayload.events[0]!, ratioDen: 25 }],
      }),
      'utf8',
    );
    const conflictRun = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        conflictJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(conflictRun.status, 1);
    const conflictJson = JSON.parse(conflictRun.stdout) as Record<string, unknown>;
    assert.equal(conflictJson.code, 'CORPORATE_ACTION_CONFLICT');

    // 6) 비-https URL(http://) -> exit 2 거부
    writeFileSync(
      badUrlJsonPath,
      JSON.stringify({
        events: [
          {
            ...validPayload.events[0]!,
            sourceUrl: 'http://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
            sourceDocSha256: SHA_B,
          },
        ],
      }),
      'utf8',
    );
    const badUrlRun = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        badUrlJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(badUrlRun.status, 2);
    assert.equal((JSON.parse(badUrlRun.stdout) as Record<string, unknown>).code, 'INVALID_SOURCE_URL');

    // 7) 2025-10-03(개천절 KRX 휴장일) ex_date -> exit 2 (INVALID_EX_DATE_TRADING_DAY) 거부
    writeFileSync(
      holidayJsonPath,
      JSON.stringify({
        events: [
          {
            ...validPayload.events[0]!,
            announceDate: '2025-09-15',
            exDate: '2025-10-03',
            sourceDocSha256: SHA_C,
          },
        ],
      }),
      'utf8',
    );
    const holidayRun = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        holidayJsonPath,
        '--db',
        resDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(holidayRun.status, 2);
    assert.equal(
      (JSON.parse(holidayRun.stdout) as Record<string, unknown>).code,
      'INVALID_EX_DATE_TRADING_DAY',
    );

    // 8) --db가 --workspace-db와 심볼릭 링크로 충돌 시 exit 2 (FORBIDDEN_SHARED_WORKSPACE_DB) 거부
    writeFileSync(wsDb, '', 'utf8');
    const symDb = join(tmpDir, 'sym-research.sqlite');
    symlinkSync(wsDb, symDb);
    const aliasRun = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        validJsonPath,
        '--db',
        symDb,
        '--workspace-db',
        wsDb,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(aliasRun.status, 2);
    assert.equal(
      (JSON.parse(aliasRun.stdout) as Record<string, unknown>).code,
      'FORBIDDEN_SHARED_WORKSPACE_DB',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
