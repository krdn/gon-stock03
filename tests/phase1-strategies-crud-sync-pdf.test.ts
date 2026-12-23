import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  resolveStrategyRevision,
  stateSnapshotSchema,
  strategyDeleteInput,
  strategyUpdateInput,
} from '../shared/contracts.ts';
import {
  DEFAULT_SYNC_UNIVERSE_CODES,
  DEFAULT_SYNC_UNIVERSE_NAMES,
  type MasterInstrument,
} from '../shared/market-data.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import { planLimits, planStem } from '../shared/trading-plan.ts';
import { PORTFOLIO_CATALOG } from '../shared/portfolio-rules.ts';
import { STRATEGY_CATALOG } from '../shared/strategy-rules.ts';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  DEFAULT_KODEX_429_RETRY_BASE_DELAY_MS,
  DEFAULT_KODEX_INTER_SYMBOL_PACING_MS,
  DEFAULT_TIGER_DRIFT_RETRY_BASE_DELAY_MS,
  EtfPdfSyncService,
  MAX_KODEX_429_INLINE_RETRY_DELAY_MS,
} from '../server/etf-pdf-sync.ts';
import {
  buildKisPaperInstrumentPool,
  buildRuleAndOverlay,
  editorDraftFromStrategy,
  resolveStrategyExecutionPathBadge,
} from '../src/pages/research-rule-form.ts';
import { startTestServer } from './test-server.ts';

function buildCore28MasterRows(): MasterInstrument[] {
  const etfCodes = new Set(['069500', '229200', '102110', '091160', '091170', '143860']);
  return DEFAULT_SYNC_UNIVERSE_CODES.map((code) => ({
    code,
    isin: `KR7${code}001`,
    name: DEFAULT_SYNC_UNIVERSE_NAMES[code],
    exchange: 'KOSPI',
    kind: etfCodes.has(code) ? 'etf' : 'stock',
    group: etfCodes.has(code) ? 'EF' : 'ST',
    sector: etfCodes.has(code) ? undefined : '전기·전자',
    tradingHalted: false,
    liquidation: false,
  }));
}

test('1-A. strategyUpdateInput / strategyDeleteInput 스키마 검증 및 레거시 revision 미지정(ma-01) 정규화', () => {
  assert.equal(resolveStrategyRevision({}), 1);
  assert.equal(resolveStrategyRevision({ revision: undefined }), 1);
  assert.equal(resolveStrategyRevision({ revision: 3 }), 3);

  const validUpdate = strategyUpdateInput.safeParse({
    id: 'ma-01',
    expectedRevision: 1,
    name: '개선된 코어 전략',
    code: '069500',
    fast: 5,
    slow: 20,
    qty: 2,
    environment: 'demo',
  });
  assert.equal(validUpdate.success, true);

  // strict() 위반(알 수 없는 필드), 기간 역전, demo 영숫자 코드, 다종목 오버레이 거부
  assert.equal(
    strategyUpdateInput.safeParse({
      id: 'ma-01',
      expectedRevision: 1,
      name: '알 수 없는 필드',
      code: '069500',
      fast: 5,
      slow: 20,
      qty: 1,
      extraField: true,
    }).success,
    false,
  );
  assert.equal(
    strategyUpdateInput.safeParse({
      id: 'ma-01',
      expectedRevision: 1,
      name: '기간 역전',
      code: '069500',
      fast: 20,
      slow: 10,
      qty: 1,
    }).success,
    false,
  );
  assert.equal(
    strategyUpdateInput.safeParse({
      id: 'ma-01',
      expectedRevision: 1,
      name: 'DEMO 영숫자 불가',
      code: '0126Z0',
      fast: 5,
      slow: 20,
      qty: 1,
      environment: 'demo',
    }).success,
    false,
  );
  assert.equal(
    strategyUpdateInput.safeParse({
      id: 'ma-01',
      expectedRevision: 1,
      name: 'KIS 영숫자 마스터 허용',
      code: '0126Z0',
      fast: 5,
      slow: 20,
      qty: 1,
      environment: 'kis-paper',
    }).success,
    true,
  );
  assert.equal(
    strategyDeleteInput.safeParse({ id: 'ma-01', expectedRevision: 1, extra: 1 }).success,
    false,
  );
  assert.equal(
    strategyDeleteInput.safeParse({ id: 'ma-01', expectedRevision: 0 }).success,
    true,
  );
});

test('1-B. POST /api/strategies/update·delete 정상 흐름, 레거시 ma-01 호환, 404, 409 REVISION_CONFLICT, active 차단, 고정 계약 차단', async () => {
  const store = new Store(':memory:');
  const kis = new KisClient(
    { key: '', secret: '', account: '', product: '' },
    async () => {
      throw new Error('network forbidden');
    },
    0,
  );
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: '2026-12-16T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      rows: [
        ...buildCore28MasterRows(),
        {
          code: '042700',
          isin: 'KR7042700005',
          name: '한미반도체',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '전기·전자',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '900001',
          isin: 'KR7900001001',
          name: '거래정지종목',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          tradingHalted: true,
          liquidation: false,
        },
      ],
    },
  ]);

  const { url, close } = await startTestServer(store, kis);
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${url}/api/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workbench': 'local',
        Connection: 'close',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };

  try {
    // 1) 미존재 ID -> 404
    const notFoundUpd = await post('strategies/update', {
      id: 'non-existent',
      expectedRevision: 1,
      name: '미존재',
      code: '069500',
      fast: 5,
      slow: 20,
      qty: 1,
    });
    assert.equal(notFoundUpd.status, 404);
    assert.equal(notFoundUpd.data.code, 'STRATEGY_NOT_FOUND');

    const notFoundDel = await post('strategies/delete', {
      id: 'non-existent',
      expectedRevision: 1,
    });
    assert.equal(notFoundDel.status, 404);
    assert.equal(notFoundDel.data.code, 'STRATEGY_NOT_FOUND');

    // 2) 레거시 ma-01(revision 필드 없음) -> expectedRevision=0 불일치 시 409 REVISION_CONFLICT, expectedRevision=1 정상 수정 -> revision=2
    store.update((s) => {
      const legacy = s.strategies.find((item) => item.id === 'ma-01')!;
      delete legacy.revision;
      legacy.lastSignal = 'buy';
      legacy.lastTick = 42;
      legacy.entryTick = 10;
    });

    const legacyConflict = await post('strategies/update', {
      id: 'ma-01',
      expectedRevision: 0,
      name: '레거시 충돌 확인',
      code: '069500',
      fast: 5,
      slow: 20,
      qty: 1,
    });
    assert.equal(legacyConflict.status, 409);
    assert.equal(legacyConflict.data.code, 'REVISION_CONFLICT');
    assert.match(String(legacyConflict.data.error), /REVISION_CONFLICT/);

    const legacyUpdated = await post('strategies/update', {
      id: 'ma-01',
      expectedRevision: 1,
      name: '코어 200 추세 8·24',
      code: '005930',
      fast: 8,
      slow: 24,
      qty: 3,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 8, slow: 24 },
    });
    assert.equal(legacyUpdated.status, 200);
    assert.equal(legacyUpdated.data.revision, 2);

    const afterLegacy = store.read().strategies.find((s) => s.id === 'ma-01')!;
    assert.equal(afterLegacy.name, '코어 200 추세 8·24');
    assert.equal(afterLegacy.code, '005930');
    assert.equal(afterLegacy.qty, 3);
    assert.equal(afterLegacy.revision, 2);
    assert.equal(afterLegacy.lastSignal, 'hold');
    assert.equal(afterLegacy.lastTick, -1);
    assert.equal(afterLegacy.entryTick, undefined);

    // 이전 revision(1) 재전송 시 409 REVISION_CONFLICT
    const staleRev = await post('strategies/update', {
      id: 'ma-01',
      expectedRevision: 1,
      name: '구버전 덮어쓰기 차단',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
    });
    assert.equal(staleRev.status, 409);
    assert.equal(staleRev.data.code, 'REVISION_CONFLICT');

    // 3) active === true 실행 중 전략 수정·삭제 409 차단
    await post('strategies/toggle', { id: 'ma-01' });
    assert.equal(store.read().strategies.find((s) => s.id === 'ma-01')?.active, true);

    const activeUpd = await post('strategies/update', {
      id: 'ma-01',
      expectedRevision: 2,
      name: '실행 중 수정 시도',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
    });
    assert.equal(activeUpd.status, 409);
    assert.equal(activeUpd.data.code, 'STRATEGY_ACTIVE');

    const activeDel = await post('strategies/delete', {
      id: 'ma-01',
      expectedRevision: 2,
    });
    assert.equal(activeDel.status, 409);
    assert.equal(activeDel.data.code, 'STRATEGY_ACTIVE');

    // 정지 후 복원 확인
    await post('strategies/toggle', { id: 'ma-01' });

    // 4) KIS 모의 전략 생성(비시드 KRX 마스터 종목 042700 한미반도체) -> 코어 28종목(105560 KB금융)으로 수정 -> 거래정지 종목(900001) 거부
    const createdKis = await post('strategies', {
      name: 'KIS 반도체 돌파',
      code: '042700',
      fast: 5,
      slow: 20,
      qty: 2,
      environment: 'kis-paper',
      rule: STRATEGY_CATALOG.donchian_breakout.presets.basic,
      overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 3 } },
    });
    assert.equal(createdKis.status, 200);
    const kisId = String(createdKis.data.id);

    const haltedReject = await post('strategies/update', {
      id: kisId,
      expectedRevision: 1,
      name: '정지 종목 변경 시도',
      code: '900001',
      fast: 5,
      slow: 20,
      qty: 2,
      environment: 'kis-paper',
      rule: STRATEGY_CATALOG.donchian_breakout.presets.basic,
    });
    assert.equal(haltedReject.status, 400);

    const updatedKis = await post('strategies/update', {
      id: kisId,
      expectedRevision: 1,
      name: 'KIS KB금융 추세',
      code: '105560',
      fast: 5,
      slow: 20,
      qty: 4,
      environment: 'kis-paper',
      rule: STRATEGY_CATALOG.rsi2_pullback.presets.basic,
    });
    assert.equal(updatedKis.status, 200);
    assert.equal(updatedKis.data.revision, 2);
    assert.equal(store.read().strategies.find((s) => s.id === kisId)?.overlay, undefined);

    // 5) trading-plans 미고정 초안(fixed: false)은 허용, 고정 계약(fixed: true) 연결 시 수정·삭제 모두 409 차단
    const draftTerms = {
      kind: 'strategy' as const,
      strategyId: kisId,
      revision: 2,
      startsAt: '2027-12-28T09:00:00+09:00',
      endsAt: '2027-12-30T15:00:00+09:00',
      maxOrderAmount: 200_000,
      maxAttempts: 2,
      maxTotalAmount: 400_000,
      sellPolicy: 'deny' as const,
    };
    const draftId = randomUUID();
    store.changeTradingPlan('strategy', null, () => ({
      draft: {
        id: draftId,
        terms: draftTerms,
        fixed: false,
        limits: planLimits(store.read()),
      },
    }));

    // 미고정 초안 상태에서는 수정 허용 (-> revision 3)
    const allowedWithUnfixedDraft = await post('strategies/update', {
      id: kisId,
      expectedRevision: 2,
      name: 'KIS KB금융 추세 v3',
      code: '105560',
      fast: 5,
      slow: 20,
      qty: 5,
      environment: 'kis-paper',
      rule: STRATEGY_CATALOG.rsi2_pullback.presets.basic,
    });
    assert.equal(allowedWithUnfixedDraft.status, 200);
    assert.equal(allowedWithUnfixedDraft.data.revision, 3);

    // 고정 계약(draft.fixed = true) 연결 시 수정·삭제 409 차단
    const fixedDraftId = randomUUID();
    store.changeTradingPlan('strategy', draftId, () => ({
      draft: {
        id: fixedDraftId,
        runId: randomUUID(),
        terms: { ...draftTerms, revision: 3 },
        fixed: true,
        limits: planLimits(store.read()),
      },
    }));

    const blockedFixedUpd = await post('strategies/update', {
      id: kisId,
      expectedRevision: 3,
      name: '고정 계약 수정 시도',
      code: '105560',
      fast: 5,
      slow: 20,
      qty: 1,
      environment: 'kis-paper',
    });
    assert.equal(blockedFixedUpd.status, 409);
    assert.equal(blockedFixedUpd.data.code, 'STRATEGY_CONTRACT_BOUND');

    const blockedFixedDel = await post('strategies/delete', {
      id: kisId,
      expectedRevision: 3,
    });
    assert.equal(blockedFixedDel.status, 409);
    assert.equal(blockedFixedDel.data.code, 'STRATEGY_CONTRACT_BOUND');

    // 새 미고정 초안이 저장되어 기존 고정 계약이 previous.fixed로 이동한 경우에도 여전히 409 차단
    store.changeTradingPlan('strategy', fixedDraftId, (old) => ({
      draft: {
        id: randomUUID(),
        terms: { ...draftTerms, strategyId: 'other-id', revision: 1 },
        fixed: false,
        limits: planLimits(store.read()),
      },
      previous: old?.draft,
    }));
    const blockedPrevFixedDel = await post('strategies/delete', {
      id: kisId,
      expectedRevision: 3,
    });
    assert.equal(blockedPrevFixedDel.status, 409);
    assert.equal(blockedPrevFixedDel.data.code, 'STRATEGY_CONTRACT_BOUND');

    // 6) 연결되지 않은 ma-01(rev.2) 삭제 + 레거시 revision 미지정 항목 직접 삭제 검증
    let legacyNoRevId = '';
    store.update((s) => {
      legacyNoRevId = 'legacy-no-rev';
      s.strategies.push({
        id: legacyNoRevId,
        name: '레거시 삭제 대상',
        code: '069500',
        fast: 5,
        slow: 20,
        qty: 1,
        active: false,
        lastSignal: 'hold',
        lastTick: -1,
      });
    });

    const delLegacy = await post('strategies/delete', {
      id: legacyNoRevId,
      expectedRevision: 1,
    });
    assert.equal(delLegacy.status, 200);
    assert.deepEqual(
      { ok: delLegacy.data.ok, id: delLegacy.data.id, remainingCount: delLegacy.data.remainingCount },
      { ok: true, id: legacyNoRevId, remainingCount: 2 },
    );

    const delMa01 = await post('strategies/delete', {
      id: 'ma-01',
      expectedRevision: 2,
    });
    assert.equal(delMa01.status, 200);
    assert.deepEqual(
      { ok: delMa01.data.ok, id: delMa01.data.id, remainingCount: delMa01.data.remainingCount },
      { ok: true, id: 'ma-01', remainingCount: 1 },
    );

    // /api/state 스냅샷 스키마 정합성 최종 검증
    const stateRes = await fetch(`${url}/api/state`);
    const snapshot = stateSnapshotSchema.parse(await stateRes.json());
    assert.deepEqual(
      snapshot.strategies.map((s) => s.id),
      [kisId],
    );
  } finally {
    await close();
    store.close();
  }
});

test('1-C. 활성 StrategyContract(createHttpServer contract / store.bindStrategyContract) 연결 전략 수정·삭제 409 차단', async () => {
  const store = new Store(':memory:');
  const kis = new KisClient(
    { key: 'test-key', secret: 'test-secret', account: '12345678', product: '01' },
    async () => {
      throw new Error('network forbidden');
    },
    0,
  );
  const strategyId = 'bound-kis-01';
  store.update((s) => {
    s.strategies.push({
      id: strategyId,
      name: '전용 계약 전략',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      environment: 'kis-paper',
      revision: 1,
    });
  });
  const activeContract = {
    contractId: randomUUID(),
    ledgerPath: ':memory:',
    accountFingerprint: kis.accountFingerprint(),
    strategyId,
    revision: 1,
    code: '005930',
    fast: 5,
    slow: 20,
    qty: 1,
    startsAt: '2026-12-16T00:00:00.000Z',
    endsAt: '2026-12-17T00:00:00.000Z',
    maxOrderAmount: 200_000,
    maxAttempts: 2,
    maxTotalAmount: 400_000,
    sellPolicy: 'deny' as const,
  };
  store.bindStrategyContract(activeContract);

  const { url, close } = await startTestServer(store, kis, undefined, undefined, activeContract);
  try {
    const upd = await fetch(`${url}/api/strategies/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local', Connection: 'close' },
      body: JSON.stringify({
        id: strategyId,
        expectedRevision: 1,
        name: '우회 수정',
        code: '005930',
        fast: 5,
        slow: 20,
        qty: 2,
        environment: 'kis-paper',
      }),
    });
    assert.equal(upd.status, 409);
    assert.equal(((await upd.json()) as { code: string }).code, 'STRATEGY_CONTRACT_BOUND');

    const del = await fetch(`${url}/api/strategies/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local', Connection: 'close' },
      body: JSON.stringify({ id: strategyId, expectedRevision: 1 }),
    });
    assert.equal(del.status, 409);
    assert.equal(((await del.json()) as { code: string }).code, 'STRATEGY_CONTRACT_BOUND');
  } finally {
    await close();
    store.close();
  }
});

test('2. market-sync: 코어 외 단일·다종목(PortfolioRule) 저장 전략 12개 + 비코어 보유 10종목 추가 시에도 코어 28종목·보유 종목 100% 최우선 보존 및 scopeLimit 하한 자동 확장', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T15:45:00+09:00') });
  const store = new Store(':memory:');
  try {
    const heldNonCoreCodes = Array.from({ length: 10 }, (_, idx) => `4100${String(idx).padStart(2, '0')}`);
    const extraStrategyCodes = Array.from({ length: 15 }, (_, idx) => `4200${String(idx).padStart(2, '0')}`);
    const watchlistCodes = ['430001', '430002', '430003'];

    const extraMasterRows: MasterInstrument[] = [
      ...heldNonCoreCodes,
      ...extraStrategyCodes,
      ...watchlistCodes,
    ].map((code) => ({
      code,
      isin: `KR7${code}009`,
      name: `종목_${code}`,
      exchange: 'KOSPI',
      kind: 'stock',
      group: 'ST',
      sector: '일반서비스',
      tradingHalted: false,
      liquidation: false,
    }));

    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'e'.repeat(64),
        collectedAt: '2026-12-08T06:45:00.000Z',
        rows: [...buildCore28MasterRows(), ...extraMasterRows],
      },
    ]);

    store.update((s) => {
      s.watchlist = watchlistCodes;
      // 코어 외 단일 종목 전략 10개 + 다종목 PortfolioRule(assets + safeAsset 모두 코어 외 종목) 2개 = 총 12개 추가
      s.strategies = [
        ...extraStrategyCodes.slice(0, 10).map((code, idx) => ({
          id: `non-core-single-${idx}`,
          name: `비코어 단일 ${idx}`,
          code,
          fast: 5,
          slow: 20,
          qty: 1,
          active: false,
          lastSignal: 'hold' as const,
          lastTick: -1,
          environment: 'kis-paper' as const,
          revision: 1,
        })),
        {
          id: 'non-core-portfolio-1',
          name: '비코어 듀얼모멘텀',
          code: extraStrategyCodes[10]!,
          fast: 5,
          slow: 20,
          qty: 1,
          active: false,
          lastSignal: 'hold',
          lastTick: -1,
          environment: 'kis-paper',
          revision: 1,
          rule: {
            kind: 'dual_momentum',
            ...PORTFOLIO_CATALOG.dual_momentum.presets.basic,
            assets: [extraStrategyCodes[10]!, extraStrategyCodes[11]!, extraStrategyCodes[12]!],
            safeAsset: extraStrategyCodes[13]!,
          },
        },
        {
          id: 'non-core-portfolio-2',
          name: '비코어 파버 GTAA',
          code: extraStrategyCodes[13]!,
          fast: 5,
          slow: 20,
          qty: 1,
          active: false,
          lastSignal: 'hold',
          lastTick: -1,
          environment: 'kis-paper',
          revision: 1,
          rule: {
            kind: 'faber_gtaa',
            ...PORTFOLIO_CATALOG.faber_gtaa.presets.basic,
            assets: [extraStrategyCodes[13]!, extraStrategyCodes[14]!],
            safeAsset: extraStrategyCodes[10]!,
          },
        },
      ];
    });

    const creds = { key: 'test-key', secret: 'test-secret', account: '00000000', product: '01' };
    const observedSymbols: string[] = [];
    const kis = new KisClient(creds, async () => {
      throw new Error('unexpected transport');
    });
    t.mock.method(kis, 'connection', () => ({
      configured: true,
      mode: 'paper' as const,
      connected: true,
      checkStartedAt: null,
      message: 'ok',
      status: {
        environment: 'kis-paper' as const,
        source: 'kis-rest' as const,
        phase: 'ready' as const,
        observedAt: '2026-12-08T06:45:00.000Z',
        lastSuccessAt: '2026-12-08T06:45:00.000Z',
        staleAfterMs: 60_000,
        complete: true,
        error: null,
        pages: 1,
      },
      injection: { phase: 'present' as const, missing: [] },
      authentication: {
        phase: 'ready' as const,
        lastSuccessAt: '2026-12-08T06:45:00.000Z',
        validUntil: '2026-12-09T06:45:00.000Z',
        retryAt: null,
        failure: null,
      },
      failure: null,
      balance: {
        cash: 10_000_000,
        totalEquity: 20_000_000,
        positions: heldNonCoreCodes.map((code) => ({
          code,
          name: `종목_${code}`,
          qty: 5,
          sellable: 5,
          average: 10_000,
          price: 10_000,
        })),
      },
    }));
    t.mock.method(kis, 'dailyPage', async (input: { code: string }, from: string, to: string) => {
      if (!observedSymbols.includes(input.code)) observedSymbols.push(input.code);
      return krxTradingDates(from, to).map((date) => ({
        date,
        open: 100,
        high: 100,
        low: 100,
        close: 100,
        volume: 10,
      }));
    });

    const market = new MarketData(store, kis);
    const sync = new MarketDataSync(store, kis, market, () => false);
    // 기본 scopeLimit=35이지만 unique(tier1 ∪ DEFAULT_SYNC_UNIVERSE_CODES) = 10 + 28 = 38종목이므로 scopeLimit가 38로 자동 상향되어야 함
    const started = sync.start({ targetDate: '20261208', includeMaster: false });
    assert.equal(started.code, 202);
    await sync.waitForIdle();

    const latest = sync.inventory(1).latest!;
    assert.equal(latest.status, 'succeeded');
    assert.equal(latest.scopeLimit, 38);
    assert.equal(latest.totalSymbols, 38);
    assert.equal(latest.summary.tier1Truncated, false);
    assert.deepEqual(latest.summary.omitted, []);

    // 보유 10종목 100% 보존 + 코어 28종목 100% 보존 확인
    for (const heldCode of heldNonCoreCodes) {
      assert.equal(observedSymbols.includes(heldCode), true, `보유 종목 ${heldCode} 누락 금지`);
    }
    for (const coreCode of DEFAULT_SYNC_UNIVERSE_CODES) {
      assert.equal(observedSymbols.includes(coreCode), true, `코어 종목 ${coreCode} 누락 금지`);
    }
    // 코어 외 저장 전략 종목 때문에 코어·보유 종목이 밀려나지 않았음을 확인
    for (const stratCode of extraStrategyCodes) {
      assert.equal(observedSymbols.includes(stratCode), false);
    }
  } finally {
    store.close();
  }
});

test('3-A. etf-pdf-sync: kodex_api HTTP 429 지수 백오프 + Retry-After 재시도 회복·소진 및 연속 KODEX ETF 종목 간 최소 페이싱 검증', async () => {
  const store = new Store(':memory:');
  try {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'fixture',
        collectedAt: '2026-12-14T08:00:00.000Z',
        sha256: 'f'.repeat(64),
        rows: [
          {
            code: '005930',
            isin: 'KR7005930003',
            name: '삼성전자',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '전기·전자',
            tradingHalted: false,
            liquidation: false,
          },
          {
            code: '069500',
            isin: 'KR7069500007',
            name: 'KODEX 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            tradingHalted: false,
            liquidation: false,
          },
          {
            code: '229200',
            isin: 'KR7229200001',
            name: 'KODEX 코스닥150',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);

    // fId 사전 캐시로 각 KODEX 종목당 product-pdf 1회씩만 호출되도록 고정
    store.saveEtfSourceMapping({
      etfCode: '069500',
      sourceKind: 'kodex_api',
      externalId: '2ETF01',
      isin: 'KR7069500007',
      etfName: 'KODEX 200',
      nowIso: '2026-12-14T00:00:00.000Z',
    });
    store.saveEtfSourceMapping({
      etfCode: '229200',
      sourceKind: 'kodex_api',
      externalId: '2ETF02',
      isin: 'KR7229200001',
      etfName: 'KODEX 코스닥150',
      nowIso: '2026-12-14T00:00:00.000Z',
    });

    // (1) 일시적 429 2회(무헤더 -> 지수백오프+지터, Retry-After: 7 -> 7000ms 우선) 후 3번째 성공 + 다음 KODEX 종목(229200) 최소 페이싱 확인
    const recordedSleeps: number[] = [];
    let firstSymbolAttempts = 0;
    let secondSymbolAttempts = 0;

    const okKodexPayload = () =>
      Response.json({
        gijunYMD: '20261214',
        pdf: {
          list: [
            { itmNo: '005930', secNm: '삼성전자', applyQ: 100, evalA: 99_500_000, ratio: 99.5 },
            { itmNo: 'KRD010010001', secNm: '원화예금', applyQ: 0, evalA: 500_000, ratio: 0.5 },
          ],
        },
      });

    const recoverSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:00:00+09:00'),
      randomFn: () => 0.5, // 결정론적 지터
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      transport: async (input) => {
        const url = String(input);
        if (url.includes('2ETF01')) {
          firstSymbolAttempts += 1;
          if (firstSymbolAttempts === 1) {
            return new Response('Too Many Requests', { status: 429 });
          }
          if (firstSymbolAttempts === 2) {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'Retry-After': '7' },
            });
          }
          return okKodexPayload();
        }
        secondSymbolAttempts += 1;
        return okKodexPayload();
      },
    });

    const recoveredSummary = await recoverSvc.sync({
      codes: ['069500', '229200'],
      targetDate: '20261214',
    });
    assert.equal(recoveredSummary.verifiedCount, 2);
    assert.equal(firstSymbolAttempts, 3);
    assert.equal(secondSymbolAttempts, 1);
    // 1차 429 백오프: 2000 + floor(0.5 * 500) = 2250ms
    assert.equal(recordedSleeps[0], DEFAULT_KODEX_429_RETRY_BASE_DELAY_MS + 250);
    // 2차 429 Retry-After(7s = 7000ms > 4000 + 250): 7000ms 반영
    assert.equal(recordedSleeps[1], 7_000);
    // 연속 KODEX 종목(069500 완료 -> 229200 시작) 간 최소 페이싱(>= 2500ms) 대기 확인
    assert.ok(
      recordedSleeps.some((ms) => ms >= DEFAULT_KODEX_INTER_SYMBOL_PACING_MS - 50),
      `연속 KODEX 종목 간 페이싱 대기 기록 필요: ${JSON.stringify(recordedSleeps)}`,
    );

    // (2) 영구 429(초기 1회 + 재시도 3회 = 총 4회 모두 429) 시 서킷브레이커 트립 및 후속 KODEX 종목 0회 호출 검증
    const exhaustedSleeps: number[] = [];
    let totalCallsOnExhaust = 0;
    const exhaustSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:05:00+09:00'),
      hostPacingMs: 0,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        exhaustedSleeps.push(ms);
      },
      transport: async () => {
        totalCallsOnExhaust += 1;
        return new Response('Rate Limit Exceeded', { status: 429 });
      },
    });

    const exhaustSummary = await exhaustSvc.sync({
      codes: ['069500', '229200'],
      targetDate: '20261214',
    });
    assert.equal(totalCallsOnExhaust, 4); // 069500에서 1 + 3회 시도 후 트립 -> 229200은 0회
    assert.deepEqual(exhaustedSleeps, [2_000, 4_000, 8_000]);
    assert.equal(exhaustSummary.rejectedCount, 2);
    assert.equal(exhaustSummary.results[0]?.reasonCode, 'UPSTREAM_HTTP_ERROR');
    assert.equal(exhaustSummary.results[1]?.reasonCode, 'UPSTREAM_HTTP_ERROR');

    // (3) [Major-1] Retry-After > MAX_KODEX_429_INLINE_RETRY_DELAY_MS(15초) 시 인라인 대기 0회로 즉시 서킷브레이커 전환
    const longRetrySleeps: number[] = [];
    let longRetryCalls = 0;
    const longRetrySvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:10:00+09:00'),
      hostPacingMs: 0,
      sleepFn: async (ms) => {
        longRetrySleeps.push(ms);
      },
      transport: async () => {
        longRetryCalls += 1;
        return new Response('Rate Limit Exceeded', {
          status: 429,
          headers: { 'Retry-After': '45' }, // 45,000ms > 15,000ms
        });
      },
    });
    const longRetrySummary = await longRetrySvc.sync({
      codes: ['069500', '229200'],
      targetDate: '20261214',
    });
    assert.equal(longRetryCalls, 1, '장기 Retry-After(45s)는 재시도 없이 1회 호출 즉시 트립되어야 함');
    assert.deepEqual(longRetrySleeps, [], '장기 Retry-After 시 인라인 백오프 대기 0회여야 함');
    assert.equal(longRetrySummary.rejectedCount, 2);
    assert.equal(longRetrySummary.results[0]?.reasonCode, 'UPSTREAM_HTTP_ERROR');
    assert.equal(longRetrySummary.results[1]?.reasonCode, 'UPSTREAM_HTTP_ERROR');

    // (4) [Major-1] 요청 타임아웃 타이머(40ms)보다 백오프 대기(80ms)가 길어도 이전 타이머 누수로 다음 시도가 abort되지 않음
    let timerLeakCalls = 0;
    const timerCleanSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:12:00+09:00'),
      hostPacingMs: 0,
      requestTimeoutMs: 40,
      kodex429RetryBaseDelayMs: 80,
      kodex429RetryJitterMs: 0,
      transport: async () => {
        timerLeakCalls += 1;
        if (timerLeakCalls === 1) {
          return new Response('Too Many Requests', { status: 429 });
        }
        return okKodexPayload();
      },
    });
    const timerCleanRes = await timerCleanSvc.sync({
      codes: ['069500'],
      targetDate: '20261214',
    });
    assert.equal(timerCleanRes.verifiedCount, 1);
    assert.equal(timerLeakCalls, 2);

    // (5) [Major-1 + Minor-2] 기본 sleepFn(429 백오프) 및 KODEX 종목 간 페이싱 대기 중 close() 호출 시 즉시 중단 및 SERVICE_CLOSED 처리
    let closeDuringBackoffCalls = 0;
    const closeBackoffSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:15:00+09:00'),
      hostPacingMs: 0,
      kodex429RetryBaseDelayMs: 10_000, // 기본 setTimeout 10초 대기 중 close() 즉시 해제 검증
      kodex429RetryJitterMs: 0,
      transport: async () => {
        closeDuringBackoffCalls += 1;
        setTimeout(() => closeBackoffSvc.close(), 10);
        return new Response('Too Many Requests', { status: 429 });
      },
    });
    const t0 = Date.now();
    const closedBackoffSummary = await closeBackoffSvc.sync({
      codes: ['069500'],
      targetDate: '20261214',
    });
    const closeElapsedMs = Date.now() - t0;
    assert.ok(closeElapsedMs < 1_000, `close() 후 10초 타이머를 기다리지 않고 즉시 종료되어야 함(${closeElapsedMs}ms)`);
    assert.equal(closeDuringBackoffCalls, 1);
    assert.equal(closedBackoffSummary.results[0]?.reasonCode, 'SERVICE_CLOSED');

    // KODEX 종목 간 페이싱 대기 중 close() 호출 시 2번째 종목 네트워크 0회 호출로 즉시 SERVICE_CLOSED 종료
    let interPacingCalls = 0;
    let notifyInterSleepEntered!: () => void;
    const interSleepEntered = new Promise<void>((resolveEntered) => {
      notifyInterSleepEntered = resolveEntered;
    });
    const closeInterPacingSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:20:00+09:00'),
      hostPacingMs: 0,
      kodexInterSymbolPacingMs: 10_000,
      sleepFn: () => {
        notifyInterSleepEntered();
        return new Promise<void>(() => {
          // 영구 대기 모킹이어도 interruptibleSleep + close()로 즉시 해제되어야 함
        });
      },
      transport: async () => {
        interPacingCalls += 1;
        return okKodexPayload();
      },
    });
    const interPacingSyncPromise = closeInterPacingSvc.sync({
      codes: ['069500', '229200'],
      targetDate: '20261214',
    });
    await interSleepEntered;
    await delay(5);
    closeInterPacingSvc.close();
    const interClosedSummary = await interPacingSyncPromise;
    assert.equal(interPacingCalls, 1, '종목 간 페이싱 중 close() 시 229200 네트워크 요청은 0회여야 함');
    assert.equal(interClosedSummary.results[0]?.outcome, 'verified');
    assert.equal(interClosedSummary.results[1]?.reasonCode, 'SERVICE_CLOSED');
  } finally {
    store.close();
  }
});

test('3-B. etf-pdf-sync: tiger_ajax TIGER_SNAPSHOT_DRIFT 수신 중 기준일·총건수 변동 재시도 회복 및 영구 드리프트 Fail-Closed 검증', async () => {
  const store = new Store(':memory:');
  try {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'fixture',
        collectedAt: '2026-12-14T08:00:00.000Z',
        sha256: 'b'.repeat(64),
        rows: [
          {
            code: '005930',
            isin: 'KR7005930003',
            name: '삼성전자',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '전기·전자',
            tradingHalted: false,
            liquidation: false,
          },
          {
            code: '000660',
            isin: 'KR7000660001',
            name: 'SK하이닉스',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '전기·전자',
            tradingHalted: false,
            liquidation: false,
          },
          {
            code: '102110',
            isin: 'KR7102110004',
            name: 'TIGER 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);

    // 1차 시도 중 공시 기준일이 20261211(2행) -> 20261214(3행)로 전환되어 ABA 드리프트 발생,
    // 짧은 대기 후 2차 재수집에서는 20261214(3행)로 일관된 스냅샷을 확보해 verified 회복!
    let jsonCallCount = 0;
    const driftSleeps: number[] = [];
    const recoverTigerSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:00:00+09:00'),
      hostPacingMs: 0,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        driftSleeps.push(ms);
      },
      transport: async (_input, init) => {
        const accept = new Headers(init?.headers).get('accept') ?? '';
        const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
        if (accept.includes('application/json')) {
          jsonCallCount += 1;
          // jsonCallCount === 1 (1차 사전 메타): 아직 구버전(20261211, totCnt=2)
          // jsonCallCount >= 2 (1차 사후 확인 및 2차 재수집 사전·사후 메타): 신버전(20261214, totCnt=3) 확정
          const rolledOver = jsonCallCount >= 2;
          return Response.json({
            rtnData: {
              ksdFund: 'KR7102110004',
              pdfBaseDate: rolledOver ? '20261214' : '20261211',
              fixDate: rolledOver ? '20261214' : '20261211',
              totCnt: rolledOver ? 3 : 2,
              paginationInfo: { totalRecordCount: rolledOver ? 3 : 2, totalPageCount: 1 },
            },
          });
        }
        const reqDate = form.get('fixDate');
        const htmlRows =
          reqDate === '20261214'
            ? [
                '<tr data-tot-cnt="3"><td>005930</td><td>삼성전자</td><td>100</td><td>600,000</td><td>60.00</td></tr>',
                '<tr data-tot-cnt="3"><td>000660</td><td>SK하이닉스</td><td>50</td><td>390,000</td><td>39.00</td></tr>',
                '<tr data-tot-cnt="3"><td>KRD010010001</td><td>원화예금</td><td>10,000</td><td>10,000</td><td>1.00</td></tr>',
              ].join('\n')
            : [
                '<tr data-tot-cnt="2"><td>005930</td><td>삼성전자</td><td>100</td><td>990,000</td><td>99.00</td></tr>',
                '<tr data-tot-cnt="2"><td>KRD010010001</td><td>원화예금</td><td>10,000</td><td>10,000</td><td>1.00</td></tr>',
              ].join('\n');
        return new Response(htmlRows, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=UTF-8' },
        });
      },
    });

    const tigerRecovered = await recoverTigerSvc.sync({
      codes: ['102110'],
      targetDate: '20261214',
    });
    assert.equal(tigerRecovered.verifiedCount, 1);
    assert.equal(tigerRecovered.results[0]?.outcome, 'verified');
    assert.equal(tigerRecovered.results[0]?.asOfDate, '20261214');
    assert.equal(tigerRecovered.results[0]?.constituentCount, 2); // 삼성전자 + SK하이닉스 (원화예금 현금 분리)
    assert.deepEqual(driftSleeps, [DEFAULT_TIGER_DRIFT_RETRY_BASE_DELAY_MS]);
    assert.equal(jsonCallCount, 4); // 1차(사전+사후 드리프트) + 2차(사전+사후 일치)

    // (2) [Nit-1] 영구 드리프트(사전 메타와 사후 확인 메타가 매 시도마다 상이) 시 3회 재시도([500, 1000, 1500]ms) 소진 후 TIGER_SNAPSHOT_DRIFT 반환
    let persistentJsonCalls = 0;
    const persistentDriftSleeps: number[] = [];
    const persistentDriftSvc = new EtfPdfSyncService({
      store,
      now: () => Date.parse('2026-12-14T18:30:00+09:00'),
      hostPacingMs: 0,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        persistentDriftSleeps.push(ms);
      },
      transport: async (_input, init) => {
        const accept = new Headers(init?.headers).get('accept') ?? '';
        if (accept.includes('application/json')) {
          persistentJsonCalls += 1;
          const isConfirmCall = persistentJsonCalls % 2 === 0;
          return Response.json({
            rtnData: {
              ksdFund: 'KR7102110004',
              pdfBaseDate: isConfirmCall ? '20261214' : '20261211',
              fixDate: isConfirmCall ? '20261214' : '20261211',
              totCnt: 2,
              paginationInfo: { totalRecordCount: 2, totalPageCount: 1 },
            },
          });
        }
        return new Response(
          [
            '<tr data-tot-cnt="2"><td>005930</td><td>삼성전자</td><td>100</td><td>990,000</td><td>99.00</td></tr>',
            '<tr data-tot-cnt="2"><td>KRD010010001</td><td>원화예금</td><td>10,000</td><td>10,000</td><td>1.00</td></tr>',
          ].join('\n'),
          { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
        );
      },
    });

    const tigerExhausted = await persistentDriftSvc.sync({
      codes: ['102110'],
      targetDate: '20261214',
    });
    assert.equal(tigerExhausted.verifiedCount, 0);
    assert.equal(tigerExhausted.rejectedCount, 1);
    assert.equal(tigerExhausted.results[0]?.outcome, 'rejected');
    assert.equal(tigerExhausted.results[0]?.reasonCode, 'TIGER_SNAPSHOT_DRIFT');
    assert.deepEqual(persistentDriftSleeps, [500, 1_000, 1_500]);
    assert.equal(persistentJsonCalls, 8); // 초기 1회 + 재시도 3회 = 총 4회 시도 × 2회 메타 JSON 호출
  } finally {
    store.close();
  }
});

test('1-D. [Minor-3] 디스크 원장 trading_pins 매니페스트 스키마 불량 시 Fail-Closed 409 차단', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gon-strategy-pin-schema-'));
  const store = new Store(join(tempDir, 'workspace.sqlite'));
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' }, async () => {
    throw new Error('network forbidden');
  }, 0);

  // 과거 고정 이력(trading_pins)에 등록된 디스크 매니페스트의 config.strategyId 스키마가 손상된 상태 시뮬레이션
  const legacyFixedDraftId = randomUUID();
  const legacyFixedRunId = randomUUID();
  store.changeTradingPlan('strategy', null, () => ({
    draft: {
      id: legacyFixedDraftId,
      runId: legacyFixedRunId,
      fixed: true,
      limits: planLimits(store.read()),
      terms: {
        kind: 'strategy',
        strategyId: 'old-bound-strategy',
        revision: 1,
        startsAt: '2027-12-28T09:00:00+09:00',
        endsAt: '2027-12-30T15:00:00+09:00',
        maxOrderAmount: 100_000,
        maxAttempts: 1,
        maxTotalAmount: 100_000,
        sellPolicy: 'deny',
      },
    },
  }));
  // draft와 previous를 모두 새 초안으로 밀어내어 trading_pins 디스크 매니페스트 조회 분기를 타게 구성
  const nextFixedId = randomUUID();
  store.changeTradingPlan('strategy', legacyFixedDraftId, () => ({
    draft: {
      id: nextFixedId,
      runId: randomUUID(),
      fixed: true,
      limits: planLimits(store.read()),
      terms: {
        kind: 'strategy',
        strategyId: 'another-strategy',
        revision: 1,
        startsAt: '2027-12-28T09:00:00+09:00',
        endsAt: '2027-12-30T15:00:00+09:00',
        maxOrderAmount: 100_000,
        maxAttempts: 1,
        maxTotalAmount: 100_000,
        sellPolicy: 'deny',
      },
    },
  }));
  store.changeTradingPlan('strategy', nextFixedId, (old) => ({
    draft: {
      id: randomUUID(),
      fixed: false,
      limits: planLimits(store.read()),
      terms: {
        kind: 'strategy',
        strategyId: 'draft-only-strategy',
        revision: 1,
        startsAt: '2027-12-28T09:00:00+09:00',
        endsAt: '2027-12-30T15:00:00+09:00',
        maxOrderAmount: 100_000,
        maxAttempts: 1,
        maxTotalAmount: 100_000,
        sellPolicy: 'deny',
      },
    },
    previous: old?.draft,
  }));

  const pinDir = join(tempDir, 'trading-runs', planStem('strategy', legacyFixedDraftId));
  mkdirSync(pinDir, { recursive: true, mode: 0o700 });
  // 유효한 JSON이지만 config.strategyId가 누락된 손상 스키마
  writeFileSync(
    join(pinDir, planStem('strategy', legacyFixedRunId) + '.json'),
    JSON.stringify({ version: 1, config: { strategyId: 12345 } }),
  );

  const { url, close } = await startTestServer(store, kis);
  try {
    const delRes = await fetch(`${url}/api/strategies/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local', Connection: 'close' },
      body: JSON.stringify({ id: 'ma-01', expectedRevision: 1 }),
    });
    assert.equal(delRes.status, 409, '손상된 trading_pins 매니페스트 감지 시 Fail-Closed 409 거부해야 함');
    assert.equal(((await delRes.json()) as { code: string }).code, 'STRATEGY_CONTRACT_BOUND');
  } finally {
    await close();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('4. 프론트엔드 전략 유틸: KIS 상태 배지 3분류, 편집 모드 초안 왕복, kis-paper 코어 28종목 + KRX 마스터 검색 풀 조립', () => {
  // (1) 실행 경로 상태 배지 3분류
  assert.deepEqual(
    resolveStrategyExecutionPathBadge({
      environment: 'demo',
      code: '005930',
      slow: 20,
    }),
    {
      kind: 'demo-only',
      label: 'DEMO 가상 전용 · KIS 미연동',
      tone: 'neutral',
    },
  );
  // 실시간 체결가 기본 SMA
  assert.deepEqual(
    resolveStrategyExecutionPathBadge({
      environment: 'kis-paper',
      code: '005930',
      slow: 20,
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    }),
    {
      kind: 'kis-contract-eligible',
      label: 'KIS 전용 계약 가능 · 자율매매 별도',
      tone: 'teal',
    },
  );
  // 확정 일봉 호환(돈키안 + 샹들리에)
  assert.deepEqual(
    resolveStrategyExecutionPathBadge({
      environment: 'kis-paper',
      code: '105560',
      slow: 20,
      rule: STRATEGY_CATALOG.donchian_breakout.presets.basic,
      overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 3 } },
    }),
    {
      kind: 'kis-contract-eligible',
      label: 'KIS 전용 계약 가능 · 자율매매 별도',
      tone: 'teal',
    },
  );
  // 미지원(윌리엄스 변동성 돌파, 변동성 패리티, 다종목 자산배분)
  for (const unsupported of [
    {
      environment: 'kis-paper' as const,
      code: '005930',
      slow: 20,
      rule: STRATEGY_CATALOG.volatility_breakout.presets.basic,
    },
    {
      environment: 'kis-paper' as const,
      code: '005930',
      slow: 20,
      rule: STRATEGY_CATALOG.rsi2_pullback.presets.basic,
      overlay: {
        volatilityParity: { volLookback: 20, targetAnnualVolPct: 15, maxAllocationPct: 50 },
      },
    },
    {
      environment: 'kis-paper' as const,
      code: '069500',
      slow: 20,
      rule: {
        kind: 'dual_momentum' as const,
        ...PORTFOLIO_CATALOG.dual_momentum.presets.basic,
        assets: ['069500', '229200'],
        safeAsset: null,
      },
    },
  ]) {
    assert.deepEqual(resolveStrategyExecutionPathBadge(unsupported), {
      kind: 'backtest-studio-only',
      label: '백테스트·스튜디오 검증 전용',
      tone: 'warning',
    });
  }

  // (2) editorDraftFromStrategy 왕복 복원(레거시 revision 미지정 포함)
  const editDraft = editorDraftFromStrategy({
    id: 'ma-01',
    name: '추세를 따라가는 5·20',
    code: '105560',
    fast: 5,
    slow: 20,
    qty: 7,
    active: false,
    lastSignal: 'hold',
    lastTick: -1,
    environment: 'kis-paper',
    rule: STRATEGY_CATALOG.donchian_breakout.presets.aggressive,
    overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 2.5 } },
  });
  assert.equal(editDraft.editingId, 'ma-01');
  assert.equal(editDraft.editingExpectedRevision, 1);
  assert.equal(editDraft.editingEnvironment, 'kis-paper');
  assert.equal(editDraft.code, '105560');
  assert.equal(editDraft.qty, '7');
  const rebuilt = buildRuleAndOverlay(editDraft.ruleForm);
  assert.equal(rebuilt.ok, true);
  if (rebuilt.ok) {
    assert.deepEqual(rebuilt.rule, STRATEGY_CATALOG.donchian_breakout.presets.aggressive);
    assert.deepEqual(rebuilt.overlay, { chandelier: { atrPeriod: 14, atrMultiplier: 2.5 } });
  }

  // (3) buildKisPaperInstrumentPool: 코어 28종목 우선 제공 + KRX 마스터 검색 + 거래정지 제외 + 선택된 비코어 마스터 유지
  const emptyMasterPool = buildKisPaperInstrumentPool({
    stateInstruments: [{ code: '005930', name: '삼성전자' }],
    masterData: null,
    selectedCode: '105560',
    searchQuery: 'KB금융',
  });
  assert.equal(emptyMasterPool.coreOptions.length, 28);
  assert.equal(emptyMasterPool.allValidCodes.has('105560'), true);
  assert.equal(emptyMasterPool.searchResults[0]?.code, '105560');

  const populatedPool = buildKisPaperInstrumentPool({
    stateInstruments: [{ code: '005930', name: '삼성전자' }],
    masterData: {
      instruments: [
        ...buildCore28MasterRows(),
        {
          code: '042700',
          isin: 'KR7042700005',
          name: '한미반도체',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '900099',
          isin: 'KR7900099001',
          name: '한미정지주',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          tradingHalted: true,
          liquidation: false,
        },
      ],
      removed: [],
    },
    selectedCode: '042700',
    searchQuery: '',
  });
  // 검색어를 비운 뒤에도 이미 선택한 비코어 KRX 마스터 종목(042700)이 selectedMasterOption으로 유지됨
  assert.equal(populatedPool.selectedMasterOption?.code, '042700');
  assert.equal(populatedPool.selectedMasterOption?.name, '한미반도체');
  assert.equal(populatedPool.allValidCodes.has('042700'), true);
  assert.equal(populatedPool.allValidCodes.has('900099'), false);

  const searchPool = buildKisPaperInstrumentPool({
    stateInstruments: [],
    masterData: {
      instruments: [
        ...buildCore28MasterRows(),
        {
          code: '042700',
          isin: 'KR7042700005',
          name: '한미반도체',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          tradingHalted: false,
          liquidation: false,
        },
      ],
      removed: [],
    },
    selectedCode: '069500',
    searchQuery: '한미',
  });
  assert.deepEqual(
    searchPool.searchResults.map((r) => r.code),
    ['042700'],
  );
});
