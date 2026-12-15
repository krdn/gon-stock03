/**
 * 이슈 #333 PR A-1 독립 기업행위(corporate_action_factors) 순수 수학 · append-only 원장 · 교차검증 · 오프라인 CLI 전 매트릭스 단위 테스트.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { test } from 'node:test';
import { isKrxHistoricalTradingDay } from '../shared/krx-calendar.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  KRX_HOLIDAYS_COVERED_YEARS,
  KRX_HOLIDAYS_MAX_YEAR,
  KRX_HOLIDAYS_MIN_YEAR,
  KRX_HOLIDAY_MMDD_BY_YEAR,
  RAW_EXECUTION_DIAGNOSTIC_CODES,
  checkCorporateActionKrxTradingDay,
  compareAsciiLex,
  computeAsOfAdjustmentFactor,
  computeCorporateActionEventsSha256,
  computeExDateBasePrice,
  crossCheckCorporateActionFactors,
  deriveAsOfAdjustmentFactor,
  gcdBigInt,
  isCorporateActionCoverageSatisfied,
  isCorporateActionKrxTradingDay,
  positiveBigIntFractionToNumber,
  resolveActiveCorporateActionEvents,
  validateCorporateActionRuleVersion,
  validateCorporateActionSourceUrl,
  type CorporateActionEventRecord,
  type CorporateActionPriceObservation,
} from '../shared/quant/index.ts';
import {
  parseImportCorporateActionsArgs,
  runImportCorporateActions,
} from '../scripts/import-corporate-actions.ts';
import {
  ResearchStore,
  createResearchStoreForTesting,
  ensureCorporateActionAppendOnlyTriggers,
  readCorporateActionSnapshotReadOnly,
  type ResearchStoreOptions,
} from '../server/research/research-store.ts';
import { ResearchHttpError } from '../server/research/types.ts';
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
  assert.equal(beforeEx.ratioNum, 1n);
  assert.equal(beforeEx.ratioDen, 50n);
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
  assert.equal(onEx.ratioNum, 1n);
  assert.equal(onEx.ratioDen, 1n);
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
  assert.equal(forward.ratioNum, 1n);
  assert.equal(forward.ratioDen, 4n);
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

test('8. scripts/import-corporate-actions.ts CLI: --help, cwd/.local 경로 경계, --dry-run 무쓰기·멱등, 필드 충돌 거부, 비-https·주말/휴장일·DB별칭 거부', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-import-ca-cli-'));
  const localDir = join(tmpDir, '.local');
  mkdirSync(localDir, { recursive: true });
  const resDb = join(localDir, 'isolated-research.sqlite');
  const wsDb = join(localDir, 'workspace.sqlite');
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
      status: 'verified' as const,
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
      crossCheck: {
        asOf: '2024-05-10',
        symbols: [
          {
            code: '005930',
            observations: [
              { date: '2024-04-30', rawClose: 2_650_000, adjustedClose: 53_000 },
              { date: '2024-05-02', rawClose: 53_000, adjustedClose: 53_000 },
            ],
          },
        ],
      },
    };
    writeFileSync(validJsonPath, JSON.stringify(validPayload, null, 2), 'utf8');

    // 2) --dry-run 실행 시 exit 0 및 DB 파일 미생성 보장
    const dryOut = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        'valid-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--dry-run',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    const dryReport = JSON.parse(dryOut) as Record<string, unknown>;
    assert.equal(dryReport.status, 'DRY_RUN_OK');
    assert.equal(dryReport.replayed, false);
    assert.equal(dryReport.insertedCount, 1);
    assert.equal(dryReport.ledgerStatus, 'verified');
    assert.equal(existsSync(resDb), false, '--dry-run은 연구 DB 파일을 디스크에 생성해서는 안 됩니다.');

    // 3) 본 임포트 실행 -> IMPORTED (ledgerVersion = 1, verified)
    const impOut1 = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        'valid-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    const impReport1 = JSON.parse(impOut1) as Record<string, unknown>;
    assert.equal(impReport1.status, 'IMPORTED');
    assert.equal(impReport1.ledgerVersion, 1);
    assert.equal(impReport1.ledgerStatus, 'verified');
    assert.equal(impReport1.insertedCount, 1);

    // 4) crossCheck 포함 동일 파일 멱등 재실행 & --dry-run 재실행 -> replayed=true, 버전 미증가(1 고정)
    const dryReplayOut = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        'valid-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--dry-run',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    const dryReplayReport = JSON.parse(dryReplayOut) as Record<string, unknown>;
    assert.equal(dryReplayReport.status, 'DRY_RUN_OK');
    assert.equal(dryReplayReport.replayed, true);
    assert.equal(dryReplayReport.ledgerVersion, 1);
    assert.equal(dryReplayReport.insertedCount, 0);

    const impOut2 = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        'valid-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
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
        'conflict-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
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
        'bad-url-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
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
        'holiday-ca.json',
        '--db',
        '.local/isolated-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    assert.equal(holidayRun.status, 2);
    assert.equal(
      (JSON.parse(holidayRun.stdout) as Record<string, unknown>).code,
      'INVALID_EX_DATE_TRADING_DAY',
    );

    // 8) --db가 --workspace-db와 심볼릭 링크로 충돌 시 exit 2 거부
    writeFileSync(wsDb, '', 'utf8');
    const symDb = join(localDir, 'sym-research.sqlite');
    symlinkSync(wsDb, symDb);
    const aliasRun = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        IMPORT_CLI_PATH,
        '--file',
        'valid-ca.json',
        '--db',
        '.local/sym-research.sqlite',
        '--workspace-db',
        '.local/workspace.sqlite',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    assert.equal(aliasRun.status, 2);
    assert.ok(
      ['FORBIDDEN_DB_PATH', 'FORBIDDEN_SHARED_WORKSPACE_DB'].includes(
        String((JSON.parse(aliasRun.stdout) as Record<string, unknown>).code),
      ),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. [R2 회귀 #1·#5·#6·#9·#10] BigInt 정확 기약분수(1e-14 오차 불허)·지수 분리 변환·UTF-16 코드유닛 정렬·정정 공시 시간역행 차단·KRX 휴장일 패리티 검증', () => {
  // 1) [Astra B1] (10_000_001/10_000_000) * (9_999_999/10_000_000) = 1 - 1e-14 -> ratioNum !== ratioDen
  const microUp = makeEvent({
    eventId: 'ev-micro-1',
    announceDate: '2024-04-01',
    exDate: '2024-05-02',
    ratioNum: 10_000_001,
    ratioDen: 10_000_000,
    sourceDocSha256: SHA_A,
  });
  const microDown = makeEvent({
    eventId: 'ev-micro-2',
    announceDate: '2024-04-01',
    exDate: '2024-05-03',
    ratioNum: 9_999_999,
    ratioDen: 10_000_000,
    sourceDocSha256: SHA_B,
  });
  const microDerived = deriveAsOfAdjustmentFactor({
    events: [microUp, microDown],
    code: '005930',
    tradeDate: '2024-04-30',
    asOf: '2024-05-10',
  });
  assert.ok(Math.abs(microDerived.factor - 1) < 1e-12, '부동소수로는 1e-12 이내이지만');
  assert.notEqual(microDerived.ratioNum, microDerived.ratioDen, '기약분수 BigInt는 정확히 상이해야 합니다.');
  assert.equal(microDerived.ratioNum, 99_999_999_999_999n);
  assert.equal(microDerived.ratioDen, 100_000_000_000_000n);

  // 2) [Astra m1] 지수 차가 큰 유한 분수(1e300, 1e-300) 및 MAX_SAFE_INTEGER 초과 분수 변환 + 실제 오버플로/언더플로 거부
  const big1e300 = positiveBigIntFractionToNumber(10n ** 300n, 1n);
  assert.ok(Number.isFinite(big1e300) && Math.abs(big1e300 - 1e300) / 1e300 < 1e-14);
  const tiny1em300 = positiveBigIntFractionToNumber(1n, 10n ** 300n);
  assert.ok(Number.isFinite(tiny1em300) && tiny1em300 > 0 && Math.abs(tiny1em300 - 1e-300) / 1e-300 < 1e-14);
  const aboveSafe = positiveBigIntFractionToNumber(9_007_199_254_740_993n, 3_002_399_751_580_331n);
  assert.equal(aboveSafe, 3);
  assert.throws(() => positiveBigIntFractionToNumber(10n ** 400n, 1n), /오버플로|유효하지 않은/);
  assert.throws(() => positiveBigIntFractionToNumber(1n, 10n ** 400n), /언더플로|유효하지 않은/);

  // 3) [Opus M3] 호스트 로캘 무관 UTF-16 코드유닛 정렬('ca-B' < 'ca-a' < 'caa-1' < 'cz-1') 및 해시 결정성
  assert.equal(compareAsciiLex('ca-B', 'ca-a'), -1);
  assert.equal(compareAsciiLex('caa-1', 'cz-1'), -1);
  const localeSensitiveEvents = [
    makeEvent({ eventId: 'cz-1', exDate: '2024-05-02', ratioNum: 1, ratioDen: 2, sourceDocSha256: SHA_D }),
    makeEvent({ eventId: 'ca-a', exDate: '2024-05-02', ratioNum: 1, ratioDen: 3, sourceDocSha256: SHA_B }),
    makeEvent({ eventId: 'caa-1', exDate: '2024-05-02', ratioNum: 1, ratioDen: 5, sourceDocSha256: SHA_C }),
    makeEvent({ eventId: 'ca-B', exDate: '2024-05-02', ratioNum: 1, ratioDen: 7, sourceDocSha256: SHA_A }),
  ];
  const lexDerived = deriveAsOfAdjustmentFactor({
    events: localeSensitiveEvents,
    code: '005930',
    tradeDate: '2024-04-30',
    asOf: '2024-05-10',
  });
  assert.deepEqual(lexDerived.appliedEventIds, ['ca-B', 'ca-a', 'caa-1', 'cz-1']);
  const shaForward = computeCorporateActionEventsSha256(localeSensitiveEvents).sha256;
  const shaReverse = computeCorporateActionEventsSha256([...localeSensitiveEvents].reverse()).sha256;
  assert.equal(shaForward, shaReverse);

  // 4) [Astra M4] 정정 공시의 announceDate가 선행 이벤트보다 이르면 즉시 거부
  const origEv = makeEvent({
    eventId: 'ev-orig-time',
    announceDate: '2025-04-10',
    exDate: '2025-04-21',
    ratioNum: 1,
    ratioDen: 2,
    sourceDocSha256: SHA_A,
  });
  const retroEv = makeEvent({
    eventId: 'ev-retro-supersede',
    announceDate: '2025-04-05',
    exDate: '2025-04-21',
    ratioNum: 1,
    ratioDen: 5,
    sourceDocSha256: SHA_B,
    supersedesEventId: 'ev-orig-time',
  });
  assert.throws(
    () => resolveActiveCorporateActionEvents([origEv, retroEv], { asOf: '2025-04-08' }),
    /이른 공시일/,
  );

  // 5) [Opus m1/m2/m6] sourceUrl 끝점(localhost.)·IPv6([::1])·서브로컬 차단, ruleVersion 비문자열 차단, 2022~2026 전 일자(1,826일) KRX 거래일 패리티
  for (const blockedUrl of [
    'https://localhost./main.do',
    'https://sub.localhost/main.do',
    'https://dart.fss.or.kr./main.do',
    'https://[::1]/main.do',
    'https://127.1/main.do',
    'https://0x7f.1/main.do',
    'https://host.local/main.do',
  ]) {
    assert.throws(() => validateCorporateActionSourceUrl(blockedUrl), `차단 누락 URL: ${blockedUrl}`);
  }
  assert.throws(() => validateCorporateActionRuleVersion({}), /문자열/);
  assert.throws(() => validateCorporateActionRuleVersion('[object Object]'), /형식/);
  assert.throws(() => validateCorporateActionRuleVersion('v1?appsecret=leak'), /형식/);

  const cursor = new Date('2022-01-01T00:00:00Z');
  let checkedDays = 0;
  while (cursor.getUTCFullYear() <= 2027) {
    const iso = cursor.toISOString().slice(0, 10);
    assert.equal(
      isCorporateActionKrxTradingDay(iso),
      isKrxHistoricalTradingDay(iso),
      `KRX 휴장일 패리티 불일치: ${iso}`,
    );
    checkedDays += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  assert.equal(checkedDays, 2191);
});

test('10. [R2 회귀 #2·#3·#4·#7·#8] INSERT OR REPLACE 완전 차단 · 해시 변조 로더 탐지 · [tradeDate,asOf] 커버리지 · verified 5대 요건 & 비상속 · CLI 경계 차단 검증', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-r2-invariants-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'gon-ca-r2-outside-'));
  const localDir = join(tmpDir, '.local');
  mkdirSync(localDir, { recursive: true });
  const resPath = join(localDir, 'research.sqlite');
  const wsPath = join(localDir, 'workspace.sqlite');

  try {
    // 1) [Astra M2 + Opus M2] isCorporateActionCoverageSatisfied가 [tradeDate, asOf] 전체 포괄 강제
    const partialCov = {
      symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2025-06-30' }],
    };
    assert.equal(isCorporateActionCoverageSatisfied(partialCov, '005930', '2025-06-10', '2025-06-30'), true);
    assert.equal(
      isCorporateActionCoverageSatisfied(partialCov, '005930', '2025-06-10', '2025-07-01'),
      false,
      'toDate < asOf이면 (toDate, asOf] 미큐레이션 위험으로 반드시 false여야 합니다.',
    );

    const store = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      // 2) [Astra M3 + Opus M1] verified 5대 조건 위반 전면 거부
      // (2-a) 무대조 verified 거부
      assert.throws(
        () =>
          store.importCorporateActions({
            status: 'verified',
            coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
            events: [],
          }),
        (err: any) => err?.status === 400 && err?.code === 'INVALID_VERIFIED_STATUS',
      );

      // (2-b) 5%(0.05) 완화 허용오차 verified 거부
      assert.throws(
        () =>
          store.importCorporateActions({
            status: 'verified',
            coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
            events: [],
            crossCheck: {
              asOf: '2024-12-30',
              tolerance: 0.05,
              symbols: [
                {
                  code: '005930',
                  observations: [{ date: '2024-12-26', rawClose: 55_000, adjustedClose: 55_000 }],
                },
              ],
            },
          }),
        (err: any) => err?.status === 400 && err?.code === 'INVALID_VERIFIED_STATUS',
      );

      // (2-c) 관측일 date > asOf 거부
      assert.throws(
        () =>
          store.importCorporateActions({
            status: 'verified',
            coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
            events: [],
            crossCheck: {
              asOf: '2024-12-20',
              symbols: [
                {
                  code: '005930',
                  observations: [{ date: '2024-12-26', rawClose: 55_000, adjustedClose: 55_000 }],
                },
              ],
            },
          }),
        (err: any) => err?.status === 400 && err?.code === 'INVALID_CROSS_CHECK',
      );

      // 정상 5대 요건 충족 시 verified 버전 1 생성
      const v1 = store.importCorporateActions({
        status: 'verified',
        coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
        events: [
          {
            eventId: 'ev-r2-1',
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
        crossCheck: {
          asOf: '2024-12-30',
          tolerance: 1e-3,
          symbols: [
            {
              code: '005930',
              observations: [
                { date: '2024-04-30', rawClose: 700_000, adjustedClose: 70_000 },
                { date: '2024-05-02', rawClose: 70_000, adjustedClose: 70_000 },
              ],
            },
          ],
        },
      });
      assert.equal(v1.status, 'verified');
      assert.equal(v1.ledgerVersion?.version, 1);

      // (2-d) 새 종목(000660) 커버리지 확장 시 교차검증이 없으면 직전 verified를 상속하지 않고 draft로 강등 기록
      assert.throws(
        () =>
          store.importCorporateActions({
            status: 'verified',
            coverage: { symbols: [{ code: '000660', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
            events: [],
          }),
        (err: any) => err?.status === 400 && err?.code === 'INVALID_VERIFIED_STATUS',
      );
      const v2Expanded = store.importCorporateActions({
        coverage: { symbols: [{ code: '000660', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
        events: [],
      });
      assert.equal(v2Expanded.ledgerVersion?.version, 2);
      assert.equal(v2Expanded.status, 'draft', '새 종목 커버리지 추가 시 직전 verified를 절대 상속해서는 안 됩니다.');

      // 3) [Astra M1 + Opus M4] 외부 SQLite 연결(recursive_triggers=OFF 기본)에서 INSERT OR REPLACE 시도 -> BEFORE INSERT 트리거 즉시 차단!
      const extDb = new DatabaseSync(resPath);
      try {
        assert.throws(
          () => {
            extDb
              .prepare(
                `INSERT OR REPLACE INTO corporate_action_events (
                  event_id, code, event_type, announce_date, ex_date,
                  ratio_num, ratio_den, ex_base_price, prev_close_ref, cash_amount,
                  source_kind, source_url, source_doc_sha256, rule_version,
                  supersedes_event_id, ledger_version, recorded_at
                ) VALUES ('ev-r2-1', '005930', 'split', '2024-04-01', '2024-05-02', 1, 999, NULL, NULL, NULL, 'dart', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001', ?, 'krx-ca-asof-v1', NULL, 1, '2024-05-02T00:00:00Z')`,
              )
              .run(SHA_A);
          },
          /corporate_action_events is append-only/,
        );
        assert.throws(
          () => {
            extDb
              .prepare(
                `INSERT OR REPLACE INTO corporate_action_events (
                  event_id, code, event_type, announce_date, ex_date,
                  ratio_num, ratio_den, ex_base_price, prev_close_ref, cash_amount,
                  source_kind, source_url, source_doc_sha256, rule_version,
                  supersedes_event_id, ledger_version, recorded_at
                ) VALUES ('ev-r2-dup-nat', '005930', 'split', '2024-04-01', '2024-05-02', 1, 999, NULL, NULL, NULL, 'dart', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001', ?, 'krx-ca-asof-v1', NULL, 1, '2024-05-02T00:00:00Z')`,
              )
              .run(SHA_A);
          },
          /corporate_action_events is append-only/,
        );
        assert.throws(
          () => {
            extDb
              .prepare(
                `INSERT OR REPLACE INTO corporate_action_ledger_versions (
                  version, events_sha256, rule_version, coverage_json, status,
                  cross_check_report_json, verified_at, created_at
                ) VALUES (2, ?, 'krx-ca-asof-v1', '{"symbols":[]}', 'verified', NULL, '2024-05-02T00:00:00Z', '2024-05-02T00:00:00Z')`,
              )
              .run(SHA_B);
          },
          /corporate_action_ledger_versions is append-only/,
        );
      } finally {
        extDb.close();
      }
    } finally {
      store.close();
    }

    // 4) [Opus M4 + m3] 트리거 외부 변조(해시 불일치 및 손상된 coverage_json) 시 로더가 즉시 LEDGER_HASH_MISMATCH / LEDGER_INTEGRITY_ERROR 탐지
    const tamperedHashDbPath = join(localDir, 'tampered-hash.sqlite');
    const thStore = new ResearchStore({ researchDbPath: tamperedHashDbPath, workspaceDbPath: wsPath });
    thStore.close();
    const rawTamper = new DatabaseSync(tamperedHashDbPath);
    try {
      rawTamper
        .prepare(
          `INSERT INTO corporate_action_ledger_versions (
            events_sha256, rule_version, coverage_json, status,
            cross_check_report_json, verified_at, created_at
          ) VALUES (?, 'krx-ca-asof-v1', '{"symbols":[]}', 'draft', NULL, NULL, '2025-01-01T00:00:00Z')`,
        )
        .run('f'.repeat(64));
    } finally {
      rawTamper.close();
    }
    const reopenTampered = new ResearchStore({
      researchDbPath: tamperedHashDbPath,
      workspaceDbPath: wsPath,
    });
    try {
      assert.throws(
        () => reopenTampered.getLatestCorporateActionLedgerVersion(),
        (err: any) => err?.code === 'LEDGER_HASH_MISMATCH',
      );
      assert.throws(
        () => readCorporateActionSnapshotReadOnly(tamperedHashDbPath, wsPath),
        (err: any) => err?.code === 'LEDGER_HASH_MISMATCH',
      );
    } finally {
      reopenTampered.close();
    }

    const corruptedCovDbPath = join(localDir, 'corrupted-cov.sqlite');
    const ccStore = new ResearchStore({ researchDbPath: corruptedCovDbPath, workspaceDbPath: wsPath });
    ccStore.close();
    const rawCorrupt = new DatabaseSync(corruptedCovDbPath);
    try {
      const emptySha = computeCorporateActionEventsSha256([]).sha256;
      rawCorrupt
        .prepare(
          `INSERT INTO corporate_action_ledger_versions (
            events_sha256, rule_version, coverage_json, status,
            cross_check_report_json, verified_at, created_at
          ) VALUES (?, 'krx-ca-asof-v1', '{broken-json', 'draft', NULL, NULL, '2025-01-01T00:00:00Z')`,
        )
        .run(emptySha);
    } finally {
      rawCorrupt.close();
    }
    assert.throws(
      () => readCorporateActionSnapshotReadOnly(corruptedCovDbPath, wsPath),
      (err: any) => err?.code === 'LEDGER_INTEGRITY_ERROR',
    );

    // 5) [Astra M5] 명시 DI 없을 때 CLI 저장소/작업디렉터리 밖 경로(/etc/passwd, ../outside.json, /tmp/outside.sqlite) 전면 거부
    const outsideJson = join(outsideDir, 'outside.json');
    writeFileSync(outsideJson, '{"events":[]}', 'utf8');
    const symEscapeJson = join(tmpDir, 'sym-escape.json');
    symlinkSync(outsideJson, symEscapeJson);

    assert.throws(
      () => parseImportCorporateActionsArgs(['--file', '/etc/passwd'], tmpDir),
      (err: any) => err?.code === 'FORBIDDEN_FILE_PATH' && err?.exitCode === 2,
    );
    assert.throws(
      () => parseImportCorporateActionsArgs(['--file', '../outside.json'], tmpDir),
      (err: any) => err?.code === 'FORBIDDEN_FILE_PATH' && err?.exitCode === 2,
    );
    const localJson = join(tmpDir, 'inside.json');
    writeFileSync(localJson, '{"status":"rejected","events":[]}', 'utf8');
    assert.throws(
      () =>
        parseImportCorporateActionsArgs(
          ['--file', 'inside.json', '--db', join(outsideDir, 'outside.sqlite')],
          tmpDir,
        ),
      (err: any) => err?.code === 'FORBIDDEN_DB_PATH' && err?.exitCode === 2,
    );
    assert.throws(
      () =>
        parseImportCorporateActionsArgs(
          ['--file', 'inside.json', '--db', 'not-in-dot-local.sqlite'],
          tmpDir,
        ),
      (err: any) => err?.code === 'FORBIDDEN_DB_PATH' && err?.exitCode === 2,
    );

    // 심볼릭 링크 파일 탈출 거부
    const parsedSym = parseImportCorporateActionsArgs(['--file', 'sym-escape.json'], tmpDir, {
      allowedInputRoots: [tmpDir, outsideDir],
    });
    assert.throws(
      () => runImportCorporateActions(parsedSym, { cwd: tmpDir, allowedInputRoots: [tmpDir] }),
      (err: any) =>
        (err?.code === 'INVALID_FILE_TYPE' || err?.code === 'FORBIDDEN_FILE_PATH') &&
        err?.exitCode === 2,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('11. [R3 최종 회귀 #1·#2·#3] BEFORE INSERT 암묵 rowid 충돌 차단 · superseded 선행 이벤트 포함 전체 원장 해시 검증 · IEEE-754 서브노멀(Number.MIN_VALUE) 최근접 짝수 반올림 검증', () => {
  // 1) [Astra R2 m1] 서브노멀 및 극단 분수 IEEE-754 최근접 짝수 반올림 정밀 검증
  assert.equal(
    positiveBigIntFractionToNumber(2n ** 53n + 1n, 2n ** 1128n),
    Number.MIN_VALUE,
    '(2^53 + 1) / 2^1128 > 0.5 * Number.MIN_VALUE는 정확히 Number.MIN_VALUE로 반올림되어야 합니다.',
  );
  assert.throws(
    () => positiveBigIntFractionToNumber(1n, 2n ** 1075n),
    /언더플로/,
    '1 / 2^1075(정확히 0.5 * Number.MIN_VALUE)는 최근접 짝수 반올림 0이므로 언더플로 거부되어야 합니다.',
  );
  assert.equal(
    positiveBigIntFractionToNumber(3n, 2n ** 1075n),
    2 * Number.MIN_VALUE,
    '3 / 2^1075(1.5 * Number.MIN_VALUE)는 최근접 짝수 반올림으로 2 * Number.MIN_VALUE여야 합니다.',
  );
  assert.equal(positiveBigIntFractionToNumber(10n ** 400n + 1n, 10n ** 399n), 10);
  assert.equal(positiveBigIntFractionToNumber(1n, 10n ** 320n), 1e-320);
  assert.throws(() => positiveBigIntFractionToNumber(10n ** 309n, 1n), /오버플로/);

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-r3-final-'));
  const resPath = join(tmpDir, 'research-r3.sqlite');
  const wsPath = join(tmpDir, 'workspace-r3.sqlite');
  const SHA_NEW = '9999999999999999999999999999999999999999999999999999999999999999';

  try {
    const store = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      // 원공시(ratioDen=2) + 정정 공시(supersedesEventId='ev-r3-orig', ratioDen=5) 등록
      store.importCorporateActions({
        coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
        events: [
          {
            eventId: 'ev-r3-orig',
            code: '005930',
            eventType: 'split',
            announceDate: '2024-04-01',
            exDate: '2024-05-02',
            ratioNum: 1,
            ratioDen: 2,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
            sourceDocSha256: SHA_A,
          },
        ],
      });
      const v2 = store.importCorporateActions({
        events: [
          {
            eventId: 'ev-r3-corr',
            code: '005930',
            eventType: 'split',
            announceDate: '2024-04-10',
            exDate: '2024-05-02',
            ratioNum: 1,
            ratioDen: 5,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240410000002',
            sourceDocSha256: SHA_B,
            supersedesEventId: 'ev-r3-orig',
          },
        ],
      });
      assert.equal(v2.ledgerVersion?.version, 2);
      assert.equal(v2.activeEventCount, 1);
      assert.equal(v2.totalEventCount, 2);
    } finally {
      store.close();
    }

    // 2) [Astra R2 M1] 외부 SQLite 접속(PRAGMA recursive_triggers = OFF)에서 기존 rowid + 신규 event_id/sha로 INSERT OR REPLACE 시도 -> BEFORE INSERT 트리거 즉시 차단 및 원본 행 무손상 보존!
    const extDb = new DatabaseSync(resPath);
    try {
      extDb.exec('PRAGMA recursive_triggers = OFF');
      const origRow = extDb
        .prepare("SELECT rowid, event_id, ratio_den FROM corporate_action_events WHERE event_id = 'ev-r3-orig'")
        .get() as { rowid: number; event_id: string; ratio_den: number };
      assert.equal(origRow.ratio_den, 2);

      assert.throws(
        () => {
          extDb
            .prepare(
              `INSERT OR REPLACE INTO corporate_action_events (
                rowid, event_id, code, event_type, announce_date, ex_date,
                ratio_num, ratio_den, ex_base_price, prev_close_ref, cash_amount,
                source_kind, source_url, source_doc_sha256, rule_version,
                supersedes_event_id, ledger_version, recorded_at
              ) VALUES (?, 'ev-r3-brand-new', '000660', 'split', '2024-06-03', '2024-06-20', 1, 99, NULL, NULL, NULL, 'dart', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240603000099', ?, 'krx-ca-asof-v1', NULL, 2, '2024-06-03T00:00:00Z')`,
            )
            .run(origRow.rowid, SHA_NEW);
        },
        /corporate_action_events is append-only/,
      );

      const preservedRow = extDb
        .prepare('SELECT rowid, event_id, ratio_den FROM corporate_action_events WHERE rowid = ?')
        .get(origRow.rowid) as { rowid: number; event_id: string; ratio_den: number };
      assert.equal(preservedRow.event_id, 'ev-r3-orig');
      assert.equal(preservedRow.ratio_den, 2);

      assert.throws(
        () => {
          extDb
            .prepare(
              `INSERT OR REPLACE INTO corporate_action_ledger_versions (
                rowid, events_sha256, rule_version, coverage_json, status,
                cross_check_report_json, verified_at, created_at
              ) VALUES (1, ?, 'krx-ca-asof-v1', '{"symbols":[]}', 'verified', NULL, '2024-06-03T00:00:00Z', '2024-06-03T00:00:00Z')`,
            )
            .run(SHA_NEW);
        },
        /corporate_action_ledger_versions is append-only/,
      );

      // 3) [Astra R2 M2] 트리거 DROP 후 정정으로 가려진 선행 이벤트(ev-r3-orig)의 ratio_den(2 -> 3)을 변조하면
      //    events_sha256 전체 append-only 해시 대조가 즉시 LEDGER_HASH_MISMATCH를 발생시켜 과거 as-of 위변조를 차단한다!
      extDb.exec('DROP TRIGGER trg_corporate_action_events_no_update');
      const updRes = extDb
        .prepare("UPDATE corporate_action_events SET ratio_den = 3 WHERE event_id = 'ev-r3-orig'")
        .run();
      assert.equal(updRes.changes, 1);
    } finally {
      extDb.close();
    }

    assert.throws(
      () => readCorporateActionSnapshotReadOnly(resPath, wsPath),
      (err: any) => err?.code === 'LEDGER_HASH_MISMATCH',
    );

    const reopened = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      assert.throws(
        () => reopened.getLatestCorporateActionLedgerVersion(),
        (err: any) => err?.code === 'LEDGER_HASH_MISMATCH',
      );
      assert.throws(
        () => reopened.getCorporateActionLedgerVersion(2),
        (err: any) => err?.code === 'LEDGER_HASH_MISMATCH',
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. [R4 최종 마감 회귀] 최신 트리거 일치 시 DROP/CREATE DDL 0건 생략 및 setAuthorizer CREATE TRIGGER 거부 시 ROLLBACK으로 기존 트리거 100% 보존 검증', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-r4-trigger-atomic-'));
  const resPath = join(tmpDir, 'research-r4.sqlite');
  const wsPath = join(tmpDir, 'workspace-r4.sqlite');
  const { SQLITE_OK, SQLITE_DENY, SQLITE_CREATE_TRIGGER, SQLITE_DROP_TRIGGER } = sqliteConstants;

  try {
    // 1) 초기 ResearchStore 생성 및 이벤트 1건 임포트
    const initStore = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      initStore.importCorporateActions({
        coverage: { symbols: [{ code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' }] },
        events: [
          {
            eventId: 'ev-r4-1',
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
    } finally {
      initStore.close();
    }

    // 2) 이미 최신 트리거 6종이 설치된 DB를 재오픈할 때: DROP TRIGGER / CREATE TRIGGER를 모두 DENY로 막아도
    //    DROP TRIGGER 0회 · CREATE TRIGGER 0회로 정상 기동됨을 단언!
    let reopenDropCount = 0;
    let reopenCreateCount = 0;
    const noopReopenStore = createResearchStoreForTesting(
      {
        researchDbPath: resPath,
        workspaceDbPath: wsPath,
      },
      {
        configureDatabase: (db) => {
          db.setAuthorizer((actionCode) => {
            if (actionCode === SQLITE_DROP_TRIGGER) {
              reopenDropCount += 1;
              return SQLITE_DENY;
            }
            if (actionCode === SQLITE_CREATE_TRIGGER) {
              reopenCreateCount += 1;
              return SQLITE_DENY;
            }
            return SQLITE_OK;
          });
        },
      },
    );
    try {
      assert.equal(reopenDropCount, 0, '최신 트리거가 이미 일치하면 DROP TRIGGER가 0회여야 합니다.');
      assert.equal(reopenCreateCount, 0, '최신 트리거가 이미 일치하면 CREATE TRIGGER가 0회여야 합니다.');
      assert.equal(noopReopenStore.countCorporateActionEvents(), 1);
    } finally {
      noopReopenStore.close();
    }

    // 3) 구버전 트리거가 있는 상태를 구성한 뒤 setAuthorizer로 CREATE TRIGGER를 거부시켰을 때,
    //    BEGIN IMMEDIATE 트랜잭션이 ROLLBACK되어 기존 트리거가 단 1개도 유실되지 않고 100% 보존됨을 검증!
    const seedLegacyDb = new DatabaseSync(resPath);
    let triggersBeforeFailedUpgrade: Array<{ name: string; sql: string }> = [];
    try {
      seedLegacyDb.exec('DROP TRIGGER trg_corporate_action_events_no_replace');
      seedLegacyDb.exec(`
        CREATE TRIGGER trg_corporate_action_events_no_replace
        BEFORE INSERT ON corporate_action_events
        WHEN EXISTS (SELECT 1 FROM corporate_action_events WHERE event_id = NEW.event_id)
        BEGIN
          SELECT RAISE(ABORT, 'corporate_action_events is append-only');
        END
      `);
      triggersBeforeFailedUpgrade = seedLegacyDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('corporate_action_ledger_versions', 'corporate_action_events') ORDER BY name ASC",
        )
        .all() as Array<{ name: string; sql: string }>;
      assert.equal(triggersBeforeFailedUpgrade.length, 6);
    } finally {
      seedLegacyDb.close();
    }

    let failedDropAttempts = 0;
    let failedCreateAttempts = 0;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: resPath,
            workspaceDbPath: wsPath,
          },
          {
            configureDatabase: (db) => {
              db.setAuthorizer((actionCode) => {
                if (actionCode === SQLITE_DROP_TRIGGER) {
                  failedDropAttempts += 1;
                  return SQLITE_OK;
                }
                if (actionCode === SQLITE_CREATE_TRIGGER) {
                  failedCreateAttempts += 1;
                  return SQLITE_DENY;
                }
                return SQLITE_OK;
              });
            },
          },
        ),
      /not authorized/i,
    );
    assert.equal(failedDropAttempts, 1, '구버전 트리거 교체 트랜잭션에서 DROP이 시도되어야 합니다.');
    assert.equal(failedCreateAttempts, 1, '직후 CREATE TRIGGER 거부가 발생해야 합니다.');

    // ROLLBACK 이후 별도 외부 연결로 확인: 기존 6개 트리거 정의가 바이트 단위로 100% 무손상 보존되며 보호 동작 유지!
    const verifyRollbackDb = new DatabaseSync(resPath);
    try {
      verifyRollbackDb.exec('PRAGMA recursive_triggers = OFF');
      const triggersAfterRollback = verifyRollbackDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('corporate_action_ledger_versions', 'corporate_action_events') ORDER BY name ASC",
        )
        .all() as Array<{ name: string; sql: string }>;
      assert.deepEqual(
        triggersAfterRollback,
        triggersBeforeFailedUpgrade,
        'CREATE TRIGGER 실패 시 ROLLBACK으로 기존 트리거 6종이 100% 보존되어야 합니다.',
      );

      assert.throws(
        () => {
          verifyRollbackDb
            .prepare(
              `INSERT OR REPLACE INTO corporate_action_events (
                event_id, code, event_type, announce_date, ex_date,
                ratio_num, ratio_den, ex_base_price, prev_close_ref, cash_amount,
                source_kind, source_url, source_doc_sha256, rule_version,
                supersedes_event_id, ledger_version, recorded_at
              ) VALUES ('ev-r4-1', '005930', 'split', '2024-04-01', '2024-05-02', 1, 999, NULL, NULL, NULL, 'dart', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001', ?, 'krx-ca-asof-v1', NULL, 1, '2024-05-02T00:00:00Z')`,
            )
            .run(SHA_A);
        },
        /corporate_action_events is append-only/,
      );

      // 직접 헬퍼 재호출(정상 권한) 시 구버전 트리거 1개만 원자 교체(reconciledCount === 1)되고 두 번째 호출은 0건 생략
      const firstReconcile = ensureCorporateActionAppendOnlyTriggers(verifyRollbackDb);
      assert.equal(firstReconcile.reconciledCount, 1);
      const secondReconcile = ensureCorporateActionAppendOnlyTriggers(verifyRollbackDb);
      assert.equal(secondReconcile.reconciledCount, 0);
    } finally {
      verifyRollbackDb.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. [Phase 0-B P1-6] 단일 원천 KRX 휴장일(2022~2027) 정합화: 2027 평일 공휴일·연말휴장일 거부 및 2028년 이후 Fail-Closed 검증', () => {
  assert.equal(KRX_HOLIDAYS_MIN_YEAR, 2022);
  assert.equal(KRX_HOLIDAYS_MAX_YEAR, 2027);
  assert.deepEqual([...KRX_HOLIDAYS_COVERED_YEARS], [2022, 2023, 2024, 2025, 2026, 2027]);
  assert.equal(Object.isFrozen(KRX_HOLIDAY_MMDD_BY_YEAR), true);
  assert.equal(Object.isFrozen(KRX_HOLIDAY_MMDD_BY_YEAR[2027]), true);

  // 2027년 공식 KRX 평일 공휴일·대체공휴일·연말휴장일 거부 확인
  for (const holiday2027 of [
    '2027-01-01', // 신정
    '2027-02-08', // 설날 연휴
    '2027-02-09', // 설날 대체공휴일
    '2027-03-01', // 삼일절
    '2027-05-03', // 노동절 대체공휴일
    '2027-05-05', // 어린이날
    '2027-05-13', // 부처님오신날
    '2027-07-19', // 제헌절 대체공휴일
    '2027-08-16', // 광복절 대체공휴일
    '2027-09-14', // 추석 연휴
    '2027-09-15', // 추석
    '2027-09-16', // 추석 연휴
    '2027-10-04', // 개천절 대체공휴일
    '2027-10-11', // 한글날 대체공휴일
    '2027-12-27', // 기독탄신일 대체공휴일
    '2027-12-31', // KRX 연말휴장일
  ]) {
    assert.deepEqual(
      checkCorporateActionKrxTradingDay(holiday2027),
      { valid: false, reason: 'KRX_HOLIDAY' },
      `${holiday2027}은 2027년 KRX 휴장일로 거부되어야 합니다.`,
    );
    assert.equal(isCorporateActionKrxTradingDay(holiday2027), false);
  }

  // 2027년 정상 거래일(2026년 휴장일이었던 02-16 포함)은 허용
  for (const trading2027 of ['2027-01-04', '2027-02-16', '2027-05-10', '2027-12-30']) {
    assert.deepEqual(checkCorporateActionKrxTradingDay(trading2027), { valid: true });
    assert.equal(isCorporateActionKrxTradingDay(trading2027), true);
  }

  // 2028년 이후 및 2022년 미만 미검증 연도는 Fail-Closed(UNCOVERED_YEAR) 거부
  for (const uncoveredDay of ['2028-01-03', '2028-05-02', '2021-12-30']) {
    assert.deepEqual(
      checkCorporateActionKrxTradingDay(uncoveredDay),
      { valid: false, reason: 'UNCOVERED_YEAR' },
      `${uncoveredDay}는 미검증 연도로 Fail-Closed 거부되어야 합니다.`,
    );
    assert.equal(isCorporateActionKrxTradingDay(uncoveredDay), false);
  }

  // ResearchStore 임포트 경로에서도 2027년 휴장일 및 2028년 미검증 연도 exDate 즉시 거부
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-2027-ssot-'));
  try {
    const localDir = join(tmpDir, '.local');
    mkdirSync(localDir, { recursive: true });
    const store = new ResearchStore({
      researchDbPath: join(localDir, 'research.sqlite'),
      workspaceDbPath: join(localDir, 'workspace.sqlite'),
    });
    try {
      for (const [announceDate, badExDate] of [
        ['2026-12-15', '2027-01-01'],
        ['2027-01-20', '2027-02-08'],
        ['2027-12-10', '2027-12-31'],
        ['2027-12-20', '2028-01-03'],
      ] as const) {
        assert.throws(
          () =>
            store.importCorporateActions({
              coverage: { symbols: [{ code: '005930', fromDate: '2026-01-02', toDate: '2028-01-31' }] },
              events: [
                {
                  eventId: `ev-bad-${badExDate}`,
                  code: '005930',
                  eventType: 'split',
                  announceDate,
                  exDate: badExDate,
                  ratioNum: 1,
                  ratioDen: 2,
                  sourceKind: 'dart',
                  sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20270101000001',
                  sourceDocSha256: SHA_A,
                },
              ],
            }),
          (err: any) => err?.status === 400 && err?.code === 'INVALID_EX_DATE_TRADING_DAY',
          `${badExDate} exDate는 INVALID_EX_DATE_TRADING_DAY로 거부되어야 합니다.`,
        );
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. [#337 2-2 회귀] append-only 트리거 대조 SELECT의 BEGIN IMMEDIATE 통합, 신규 테이블~트리거 단일 트랜잭션 원자화, 중첩 SAVEPOINT 롤백 및 configureDatabase 캡슐화를 검증한다', () => {
  const {
    SQLITE_OK,
    SQLITE_DENY,
    SQLITE_CREATE_TRIGGER,
    SQLITE_DROP_TRIGGER,
    SQLITE_TRANSACTION,
    SQLITE_SAVEPOINT,
  } = sqliteConstants;
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-337-atomicity-'));

  try {
    const localDir = join(tmpDir, '.local');
    mkdirSync(localDir, { recursive: true });
    const wsPath = join(localDir, 'workspace.sqlite');

    // (1) 신규 빈 DB 초기화 시 CREATE TRIGGER 실패가 발생하면 테이블 생성까지 단일 트랜잭션으로 전체 ROLLBACK되어
    //     append-only 트리거 없는 반쪽 테이블이 디스크에 커밋되지 않아야 한다.
    const freshFailPath = join(localDir, 'fresh-atomic-fail.sqlite');
    let freshCreateTriggerDenied = 0;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: freshFailPath,
            workspaceDbPath: wsPath,
          },
          {
            configureDatabase: (db) => {
              db.setAuthorizer((actionCode) => {
                if (actionCode === SQLITE_CREATE_TRIGGER) {
                  freshCreateTriggerDenied += 1;
                  return SQLITE_DENY;
                }
                return SQLITE_OK;
              });
            },
          },
        ),
      /not authorized/i,
    );
    assert.equal(freshCreateTriggerDenied, 1);

    const inspectFreshDb = new DatabaseSync(freshFailPath);
    try {
      const committedTables = inspectFreshDb
        .prepare(
          "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN ('corporate_action_ledger_versions', 'corporate_action_events', 'research_genomes')",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        committedTables,
        [],
        '신규 DB 초기화 중 트리거 생성 실패 시 반쪽 테이블이 단 1개도 커밋되지 않아야 합니다.',
      );
      const committedTriggers = inspectFreshDb
        .prepare(
          "SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name IN ('corporate_action_ledger_versions', 'corporate_action_events')",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(committedTriggers, []);
    } finally {
      inspectFreshDb.close();
    }

    // (2) 대조 SELECT가 BEGIN IMMEDIATE 내부에서 실행됨을 인터리빙으로 실증:
    //     구버전 트리거가 있는 DB에서 ensureCorporateActionAppendOnlyTriggers(connA)의 BEGIN 직전에
    //     외부 연결 connB가 최신 트리거로 업그레이드하면, connA는 잠금 획득 후 대조 SELECT를 수행해
    //     불필요한 DROP/CREATE 없이 reconciledCount === 0으로 종료해야 한다.
    const racePath = join(localDir, 'trigger-reconcile-race.sqlite');
    const seedStore = new ResearchStore({ researchDbPath: racePath, workspaceDbPath: wsPath });
    seedStore.close();

    const downgradeDb = new DatabaseSync(racePath);
    try {
      downgradeDb.exec('DROP TRIGGER trg_corporate_action_events_no_replace');
      downgradeDb.exec(`
        CREATE TRIGGER trg_corporate_action_events_no_replace
        BEFORE INSERT ON corporate_action_events
        WHEN EXISTS (SELECT 1 FROM corporate_action_events WHERE event_id = NEW.event_id)
        BEGIN
          SELECT RAISE(ABORT, 'corporate_action_events is append-only');
        END
      `);
    } finally {
      downgradeDb.close();
    }

    const connA = new DatabaseSync(racePath);
    let interleavedAtBegin = false;
    let connADropCount = 0;
    let connACreateCount = 0;
    try {
      connA.exec('PRAGMA busy_timeout = 5000');
      connA.setAuthorizer((actionCode, arg1) => {
        if (!interleavedAtBegin && actionCode === SQLITE_TRANSACTION && arg1 === 'BEGIN') {
          interleavedAtBegin = true;
          const connB = new DatabaseSync(racePath);
          try {
            connB.exec('PRAGMA busy_timeout = 5000');
            const bRes = ensureCorporateActionAppendOnlyTriggers(connB);
            assert.equal(bRes.reconciledCount, 1);
          } finally {
            connB.close();
          }
        }
        if (actionCode === SQLITE_DROP_TRIGGER) {
          connADropCount += 1;
        }
        if (actionCode === SQLITE_CREATE_TRIGGER) {
          connACreateCount += 1;
        }
        return SQLITE_OK;
      });
      const aRes = ensureCorporateActionAppendOnlyTriggers(connA);
      assert.equal(interleavedAtBegin, true, 'BEGIN IMMEDIATE 진입 직전 인터리빙이 발생해야 합니다.');
      assert.equal(aRes.reconciledCount, 0, '잠금 획득 후 대조 SELECT가 최신 상태를 확인해 중복 교체를 건너뛰어야 합니다.');
      assert.equal(connADropCount, 0);
      assert.equal(connACreateCount, 0);
    } finally {
      connA.close();
    }

    // (3) 이미 활성 트랜잭션(db.isTransaction === true) 내부에서 호출될 때 SAVEPOINT로 중첩 안전 롤백:
    //     CREATE TRIGGER 실패 시 부분 DROP만 SAVEPOINT 롤백되어 기존 트리거 6종이 보존되고 외부 트랜잭션도 살아 있어야 한다.
    const nestedDb = new DatabaseSync(racePath);
    try {
      nestedDb.exec('DROP TRIGGER trg_corporate_action_events_no_delete');
      nestedDb.exec(`
        CREATE TRIGGER trg_corporate_action_events_no_delete
        BEFORE DELETE ON corporate_action_events
        BEGIN
          SELECT RAISE(ABORT, 'legacy-delete-guard');
        END
      `);
      nestedDb.exec('BEGIN IMMEDIATE');
      nestedDb.setAuthorizer((actionCode) => {
        if (actionCode === SQLITE_CREATE_TRIGGER) return SQLITE_DENY;
        return SQLITE_OK;
      });
      assert.throws(() => ensureCorporateActionAppendOnlyTriggers(nestedDb), /not authorized/i);
      nestedDb.setAuthorizer(null);
      assert.equal(nestedDb.isTransaction, true, 'SAVEPOINT 롤백 후 외부 트랜잭션은 유지되어야 합니다.');
      const preservedRow = nestedDb
        .prepare("SELECT sql FROM main.sqlite_master WHERE type = 'trigger' AND name = 'trg_corporate_action_events_no_delete'")
        .get() as { sql?: string } | undefined;
      assert.ok(
        preservedRow?.sql?.includes('legacy-delete-guard'),
        'SAVEPOINT 롤백으로 기존 구버전 트리거 정의가 손실 없이 복원되어야 합니다.',
      );
      nestedDb.exec('ROLLBACK');
    } finally {
      nestedDb.close();
    }

    // (3-b) [C-m1] 중첩 SAVEPOINT의 RELEASE 실패 후 정리(ROLLBACK TO + RELEASE)까지 연속 거부되어
    //       내부 세이브포인트가 잔류할 때, 정리 실패를 삼키지 않고 cause(원 오류)와 외부 ROLLBACK 안내를 담아 전파해야 한다.
    const cleanupFailDb = new DatabaseSync(racePath);
    try {
      cleanupFailDb.exec('BEGIN IMMEDIATE');
      cleanupFailDb.setAuthorizer((actionCode, arg1) => {
        if (actionCode === SQLITE_SAVEPOINT && arg1 === 'RELEASE') {
          return SQLITE_DENY;
        }
        return SQLITE_OK;
      });
      assert.throws(
        () => ensureCorporateActionAppendOnlyTriggers(cleanupFailDb),
        (err: unknown) =>
          err instanceof ResearchHttpError &&
          err.status === 500 &&
          err.code === 'TRIGGER_SAVEPOINT_CLEANUP_FAILED' &&
          /ROLLBACK/.test(err.message) &&
          err.cause instanceof Error &&
          /not authorized/i.test(err.cause.message),
      );
      cleanupFailDb.setAuthorizer(null);
      assert.equal(cleanupFailDb.isTransaction, true);
      cleanupFailDb.exec('ROLLBACK');
    } finally {
      cleanupFailDb.close();
    }

    // (4) configureDatabase 캡슐화: 공개 ResearchStore 생성자에 비공식 configureDatabase 속성을 주입해도 무시되고,
    //     전용 createResearchStoreForTesting 헬퍼를 통해서만 훅이 실행되어야 한다.
    const capPath = join(localDir, 'encapsulation.sqlite');
    let publicHookInvoked = false;
    const publicStore = new ResearchStore({
      researchDbPath: capPath,
      workspaceDbPath: wsPath,
      configureDatabase: () => {
        publicHookInvoked = true;
      },
    } as unknown as ResearchStoreOptions);
    publicStore.close();
    assert.equal(publicHookInvoked, false, '공개 ResearchStore 생성자는 임의 주입된 configureDatabase를 실행하지 않아야 합니다.');

    let testingHookInvoked = 0;
    const rawOpts = {
      researchDbPath: capPath,
      workspaceDbPath: wsPath,
      configureDatabase: () => { publicHookInvoked = true; },
    } as unknown as ResearchStoreOptions;
    const testingStore = createResearchStoreForTesting(rawOpts, {
      configureDatabase: () => {
        testingHookInvoked += 1;
        const nestedStore = new ResearchStore(rawOpts);
        nestedStore.close();
      },
    });
    testingStore.close();
    assert.equal(publicHookInvoked, false);
    assert.equal(testingHookInvoked, 1);
    assert.throws(
      () => createResearchStoreForTesting({ researchDbPath: capPath, workspaceDbPath: wsPath }, { configureDatabase: 'bad' as unknown as () => void }),
      TypeError,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
