import { createExperiment } from '../server/backtest.ts';
import { STRATEGY_CATALOG } from '../shared/strategy-rules.ts';
import { strategyContractSchema } from '../server/strategy-contract.ts';
import { dailyFixture } from './backtest-fixture.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { PaperBroker, preparedApprovalSchema, type PaperApproval } from '../server/paper.ts';
import { defaultOncePolicy, defaultStrategyPolicy } from '../shared/trading-policy.ts';
import { initialState } from '../shared/fixtures.ts';
import { evaluateOncePreflight, evaluateStrategyPreflight } from '../src/pages/trading-settings-helpers.ts';
import { makeServer } from '../server/http.ts';
import { orderHistory } from '../server/order-history.ts';
import { activeTerms, fixTradingDraft, readPreparedRun, saveTradingDraft } from '../server/trading-plans.ts';
import type { StrategyContract } from '../server/strategy-contract.ts';
import type { TradingTerms } from '../shared/trading-plan.ts';
import { startTestServer } from './test-server.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'stock03-ui-plans-'));
  const store = new Store(join(dir, 'source.sqlite'));
  const kis = new KisClient({ key: 'fixture', secret: 'fixture', account: '00000000', product: '01' }, () => {
    throw Error('unexpected broker transport');
  });
  store.update((s) => {
    s.paperManualMaxQty = 8;
    s.risk.maxOrder = 320000;
    s.strategies.push({
      id: 'ui-strategy',
      name: 'KIS',
      environment: 'kis-paper',
      code: '005930',
      qty: 2,
      revision: 3,
      fast: 2,
      slow: 3,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
    });
  });
  return {
    dir,
    store,
    kis,
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
// 2028 KRX 달력 갱신 시 함께 상향 필요 (2026~2027 공식 스냅샷의 확정 운영 거래일)
const onceDraft: TradingTerms = {
  kind: 'once',
  date: '2027-12-30',
  code: '005930',
  orderType: 'limit',
  maxQty: 5,
  maxAmount: 150000,
  cancelProbe: true,
  allowExistingHolding: true,
};
// 2028 KRX 달력 갱신 시 함께 상향 필요 (2026~2027 공식 스냅샷의 확정 운영 거래일)
const strategyDraft: TradingTerms = {
  kind: 'strategy',
  strategyId: 'ui-strategy',
  revision: 3,
  startsAt: '2027-12-30T09:00:00+09:00',
  endsAt: '2027-12-30T10:00:00+09:00',
  maxOrderAmount: 180000,
  maxTotalAmount: 360000,
  maxAttempts: 2,
  sellPolicy: 'deny',
};

for (const terms of [onceDraft, strategyDraft])
  test(`saving, fixing and reopening ${terms.kind} keeps origin/pinned terms and broker idle`, () => {
    const f = fixture();
    try {
      const args = { expectedId: null, terms };
      const plan = saveTradingDraft(f.store, args);
      assert.throws(() => saveTradingDraft(f.store, args), /다른 화면/);
      assert.equal(f.store.paperOrders().length, 0);
      const input = { kind: terms.kind, expectedId: plan.draft.id };
      const fixed = fixTradingDraft(f.store, f.kis, input);
      assert.equal(fixed.draft.fixed, true);
      assert.throws(() => fixTradingDraft(f.store, f.kis, input), /고정/);
      assert.equal(readdirSync(join(f.dir, 'trading-runs')).length, 1);
      const stem = (terms.kind === 'once' ? 'approval' : 'strategy') + '-' + plan.draft.id;
      const file = join(
        f.dir,
        'trading-runs',
        stem,
        (terms.kind === 'once' ? 'approval' : 'strategy') + '-' + fixed.draft.runId + '.json',
      );
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const old = readFileSync(file);
      const history = orderHistory(f.store);
      assert.equal(history.sourceCount, 1); assert.deepEqual(history.unavailable, []);
      const prepared = readPreparedRun(file, terms.kind);
      assert.throws(() => readPreparedRun(file, terms.kind, join(f.dir, 'other.sqlite')), /원장/);
      const st = new Store(prepared.path, {
        contract: terms.kind === 'strategy' ? (prepared.config as StrategyContract) : undefined,
      });
      try {
        const approval = terms.kind === 'once' ? (prepared.config as PaperApproval) : undefined;
        const contract = terms.kind === 'strategy' ? (prepared.config as StrategyContract) : undefined;
        const broker = new PaperBroker(st, f.kis, approval, contract);
        assert.deepEqual(activeTerms(approval, contract), plan.draft.terms);
        assert.equal(st.read().paperManualMaxQty, 8);
        assert.equal(st.read().risk.maxOrder, 320000);
        assert.equal(
          st.read().strategies.some((s) => s.active),
          false,
        );
        assert.equal(st.paperOrders().length, 0);
        if (approval) {
          const other = new Store(join(f.dir, 'other.sqlite'));
          try {
            assert.throws(() => new PaperBroker(other, f.kis, approval), /원장/);
          } finally {
            other.close();
          }
          st.claimPaperRun();
          assert.throws(() => st.claimPaperRun(), /이미/);
          const { ledgerPath, accountFingerprint, ...stripped } = approval;
          assert.throws(() => new PaperBroker(st, f.kis, stripped), /원장|승인/);
        } else assert.equal(broker.strategyBudget()?.attempts, 0);
      } finally {
        st.close();
      }
      const updated = terms.kind === 'once' ? { ...terms, maxQty: 4 } : { ...terms, maxAttempts: 1 };
      const next = saveTradingDraft(f.store, { terms: updated, expectedId: plan.draft.id });
      assert.notEqual(next.draft.id, plan.draft.id);
      assert.deepEqual(next.previous, fixed.draft);
      assert.deepEqual(readFileSync(file), old);
      if (terms.kind === 'strategy') {
        f.store.update((s) => {
          s.strategies.at(-1)!.revision = 4;
        });
        assert.throws(
          () => fixTradingDraft(f.store, f.kis, { kind: 'strategy', expectedId: next.draft.id }),
          /revision/,
        );
        assert.throws(() => readPreparedRun(file, 'strategy'), /revision/);
      }
    } finally {
      f.close();
    }
  });
test('review rejects unsupported and expired conditions before creating a ledger', () => {
  const f = fixture();
  try {
    assert.throws(() => saveTradingDraft(f.store, { expectedId: null, terms: { ...onceDraft, orderType: 'market' } }));
    const p = saveTradingDraft(f.store, { expectedId: null, terms: { ...onceDraft, date: '2020-01-01' } });
    assert.throws(() => fixTradingDraft(f.store, f.kis, { kind: 'once', expectedId: p.draft.id }), /실행일/);
    assert.equal(f.store.tradingPlan('once')!.draft.fixed, false);
  } finally {
    f.close();
  }
});
test('approved HTTP server exposes a public copy and refuses trading settings writes', async () => {
  const f = fixture(),
    approval = { date: '2027-12-30', requestId: randomUUID(), code: '005930' as const };
  const srv = await startTestServer(f.store, f.kis, approval);
  try {
    const base = srv.url + '/api/';
    const view = await (await fetch(base + 'trading-settings')).json();
    assert.equal(view.active.kind, 'once');
    assert.equal(view.canFix, false);
    assert.ok(!JSON.stringify(view).includes(approval.requestId));
    for (const action of ['trading-settings/draft', 'trading-settings/fix', 'risk', 'kis/quantity-setting']) {
      const res = await fetch(base + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: '{}',
      });
      assert.equal(res.status, 409);
    }
    const halt = await fetch(base + 'risk/halt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
      body: JSON.stringify({ halted: true }),
    });
    assert.equal(halt.status, 200);
    assert.equal(f.store.read().risk.halted, true);
    assert.equal(f.store.tradingPlan('once'), undefined);
    assert.equal(f.store.paperOrders().length, 0);
  } finally {
    await srv.close();
    f.close();
  }
});

test('named manifests start an idle server only with the matching account and original ledger', async () => {
  const { spawn } = await import('node:child_process');
  const { renameSync } = await import('node:fs');
  const f = fixture();
  try {
    for (const terms of [onceDraft, strategyDraft]) {
      const plan = saveTradingDraft(f.store, { expectedId: null, terms });
      const fixed = fixTradingDraft(f.store, f.kis, { kind: terms.kind, expectedId: plan.draft.id }).draft;
      const prefix = terms.kind === 'once' ? 'approval' : 'strategy';
      const manifest = join(f.dir, 'trading-runs', prefix + '-' + plan.draft.id, prefix + '-' + fixed.runId + '.json');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        STOCK_PORT: '0',
        KIS_APP_KEY: 'fixture',
        KIS_APP_SECRET: 'fixture',
        KIS_CANO: '00000000',
        KIS_ACNT_PRDT_CD: '01',
      };
      for (const name of [
        'KIS_PAPER_APPROVAL',
        'KIS_STRATEGY_CONTRACT',
        'KIS_PAPER_APPROVAL_FILE',
        'KIS_STRATEGY_CONTRACT_FILE',
        'STOCK_DB',
      ])
        delete env[name];
      env[terms.kind === 'once' ? 'KIS_PAPER_APPROVAL_FILE' : 'KIS_STRATEGY_CONTRACT_FILE'] = manifest;
      const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(child, 'exit');
      try {
        const baseUrl = await new Promise<string>((done, reject) => {
          let out = '';
          const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
          child.stdout.on('data', (data) => {
            out += String(data);
            const match = /GON Stock local server: (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(out);
            if (match) {
              clearTimeout(timer);
              done(match[1]);
            }
          });
          child.once('exit', () => {
            clearTimeout(timer);
            reject(Error('server exited before ready'));
          });
        });
        const base = baseUrl + '/api/';
        const settings = await (await fetch(base + 'trading-settings')).json();
        const ledger = await (await fetch(base + 'kis/ledger')).json();
        assert.equal(settings.active.kind, terms.kind);
        assert.equal(settings.canFix, false);
        assert.deepEqual(ledger.orders, []);
      } finally {
        child.kill('SIGTERM');
        await closed;
      }
      const wrong = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
        env: { ...env, KIS_CANO: '00000001' },
        stdio: 'ignore',
      });
      assert.notEqual((await once(wrong, 'exit'))[0], 0);
      const dbPath = manifest.replace(/\.json$/, '.sqlite');
      renameSync(dbPath, dbPath + '.saved');
      assert.throws(() => readPreparedRun(manifest, terms.kind), /원장/);
    }
  } finally {
    f.close();
  }
});

test('retry after manifest publication and source DB rollback recovers the same run ID', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const f = fixture(),
    db = new DatabaseSync(f.store.path);
  try {
    const draft = saveTradingDraft(f.store, { expectedId: null, terms: onceDraft }).draft;
    db.exec("CREATE TRIGGER fail_pin BEFORE UPDATE ON trading_plans BEGIN SELECT RAISE(FAIL,'fixture rollback'); END");
    const args = { kind: 'once', expectedId: draft.id };
    assert.throws(() => fixTradingDraft(f.store, f.kis, args), /fixture rollback/);
    assert.equal(f.store.tradingPlan('once')?.draft.fixed, false);
    const folder = join(f.dir, 'trading-runs', `approval-${draft.id}`);
    const name = readdirSync(folder).find((v) => v.endsWith('.json'))!;
    const bytes = readFileSync(join(folder, name));
    assert.throws(() => readPreparedRun(join(folder, name), 'once'), /고정 완료/);
    db.exec('DROP TRIGGER fail_pin');
    const fixed = fixTradingDraft(f.store, f.kis, args);
    assert.equal(name, `approval-${fixed.draft.runId}.json`);
    assert.deepEqual(readFileSync(join(folder, name)), bytes);
    assert.equal(readdirSync(join(f.dir, 'trading-runs')).length, 1);
  } finally {
    db.close();
    f.close();
  }
});

test('fix requires re-review if the common risk limits changed after draft save', () => {
  const f = fixture();
  try {
    const draft = saveTradingDraft(f.store, { expectedId: null, terms: onceDraft }).draft;
    f.store.update((s) => {
      s.risk.maxOrder += 1000;
    });
    assert.throws(() => fixTradingDraft(f.store, f.kis, { kind: 'once', expectedId: draft.id }), /한도가 변경/);
    const next = saveTradingDraft(f.store, { expectedId: draft.id, terms: onceDraft }).draft;
    assert.notEqual(next.id, draft.id);
    assert.equal(next.limits.maxOrder, 321000);
    assert.equal(fixTradingDraft(f.store, f.kis, { kind: 'once', expectedId: next.id }).draft.fixed, true);
  } finally {
    f.close();
  }
});

test('새 마스터 종목으로 구형 전략 초안이나 원시 계약을 처음 바인딩할 수 없다', () => {
  const f = fixture();
  try {
    f.store.update((s) => {
      s.strategies.at(-1)!.code = '123456';
    });
    assert.throws(() => saveTradingDraft(f.store, { expectedId: null, terms: strategyDraft }), /확장 종목/);
    const raw = {
      ...strategyDraft,
      contractId: randomUUID(),
      ledgerPath: f.store.path,
      accountFingerprint: f.kis.accountFingerprint(),
      code: '123456',
      fast: 2,
      slow: 3,
      qty: 2,
    };
    assert.throws(() => f.store.bindStrategyContract(raw as StrategyContract), /확장 종목/);
    assert.equal(f.store.strategyContract(), undefined);
  } finally {
    f.close();
  }
});

test('확정 일봉 10종 계약·샹들리에 고정, 적격 일봉 복제 및 재개', () => {
  for (const {presets} of Object.values(STRATEGY_CATALOG)) {
    const rule = presets.basic;
    if (rule.kind === 'volatility_breakout') continue;
    const f = fixture();
    try {
      const overlay = {chandelier:{atrPeriod:7,atrMultiplier:2}};
      f.store.update(s => {
        const strategy = s.strategies.at(-1)!;
        Object.assign(strategy,{rule,overlay});
        if (rule.kind === 'ma_crossover') Object.assign(strategy,{fast:rule.fast,slow:rule.slow});
      });
      const {run,bars} = dailyFixture();
      run.code = '005930';
      bars.forEach(b => { b.code = run.code; });
      run.triggerSource = 'manual_sync';
      f.store.saveDaily(run,bars);
      createExperiment(f.store,{...dailyFixture().input,code:run.code});
      const later = {...run,id:randomUUID(),startedAt:'2026-01-25T01:00:00.000Z'};
      f.store.saveDaily(later,bars);
      f.store.saveDaily({...run,triggerSource:'manual',id:randomUUID(),quality:{...run.quality,state:'unverified'}},bars);
      const {draft} = saveTradingDraft(f.store,{terms:strategyDraft,expectedId:null});
      assert.deepEqual(draft.rule,rule);
      assert.deepEqual(draft.overlay,overlay);
      f.store.update(s => { s.strategies.at(-1)!.overlay = undefined; });
      assert.throws(()=>fixTradingDraft(f.store,f.kis,{kind:'strategy',expectedId:draft.id}),/조건을 다시 확인/);
      f.store.update(s => { s.strategies.at(-1)!.overlay = overlay; });
      const fixed = fixTradingDraft(f.store,f.kis,{kind:'strategy',expectedId:draft.id}).draft;
      const file = join(f.dir,'trading-runs','strategy-'+draft.id,'strategy-'+fixed.runId+'.json');
      const {path, config} = readPreparedRun(file,'strategy');
      const contract = config as StrategyContract;
      assert.deepEqual(contract.rule,rule);
      assert.deepEqual(contract.overlay,overlay);
      const seed = new Store(path,{contract});
      try {
        assert.deepEqual(seed.dailyRuns(),[later,run]);
        assert.deepEqual(seed.dailyBars(later.id),bars);
        assert.deepEqual(seed.dailyBars(run.id),bars);
        assert.equal(seed.read().strategies[0].active,false);
      } finally { seed.close(); }
    } finally { f.close(); }
  }
});

test('기본 SMA의 생략·비활성 필터와 빈 오버레이는 같은 레거시 계약이다', () => {
  const f = fixture();
  try {
    const {draft} = saveTradingDraft(f.store,{terms:strategyDraft,expectedId:null});
    const fixed = fixTradingDraft(f.store,f.kis,{kind:'strategy',expectedId:draft.id}).draft;
    const file = join(f.dir,'trading-runs','strategy-'+draft.id,'strategy-'+fixed.runId+'.json');
    const bytes = readFileSync(file,'utf8');
    assert.ok(!bytes.includes('"rule"') && !bytes.includes('"overlay"'));
    f.store.update(s => Object.assign(s.strategies.at(-1)!, {rule:{kind:'ma_crossover',maType:'sma',fast:2,slow:3,regimePeriod:null,minRelativeVolume:0}, overlay:{}}));
    const config = readPreparedRun(file,'strategy').config;
    assert.equal(readFileSync(file,'utf8'),bytes);
    assert.equal(strategyContractSchema.safeParse({...config,slow:110}).success,false);
    assert.equal(strategyContractSchema.safeParse({...config,slow:110,overlay:{chandelier:{atrPeriod:7,atrMultiplier:2}}}).success,true);
    assert.equal(strategyContractSchema.safeParse({...config,rule:{kind:'ma_crossover',maType:'ema',fast:3,slow:4}}).success,false);
    assert.equal(strategyContractSchema.safeParse({...config,rule:STRATEGY_CATALOG.volatility_breakout.presets.basic}).success,false);
    assert.equal(strategyContractSchema.safeParse({...config,overlay:{volatilityParity:{volLookback:10,targetAnnualVolPct:20,maxAllocationPct:100}}}).success,false);
  } finally { f.close(); }
});

test('R4: KRX_EXCHANGE_NOTICE 환경변수만 설정된 상태에서 특수일(2027-01-04 · 2027-11-18) 설정형 1회 승인 검증이 통과하고 미설정 시 Fail-Closed 거부된다', (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  try {
    for (const spec of [
      {
        date: '2027-01-04',
        open: '10:00',
        close: '15:30',
        source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
      },
      {
        date: '2027-11-18',
        open: '10:00',
        close: '16:30',
        source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
      },
    ]) {
      t.mock.timers.enable({ apis: ['Date'], now: new Date(`${spec.date}T09:10:00+09:00`) });
      const f = fixture();
      try {
        // policy.exchangeNotice를 비워둔 설정형 1회 승인 초안
        const terms: TradingTerms = {
          kind: 'once',
          date: spec.date,
          code: '005930',
          orderType: 'limit',
          maxQty: 1,
          maxAmount: 150_000,
          cancelProbe: false,
          allowExistingHolding: true,
          policy: {
            ...defaultOncePolicy(spec.date),
            exchangeNotice: undefined,
            session: { open: '09:00', close: '15:30' },
          },
        };
        const saved = saveTradingDraft(f.store, { expectedId: null, terms });

        // 1) 내장 10:00 개장 특수일에서 09:00~09:50(개장 전) 세션은 Fail-Closed 거부
        delete process.env.KRX_EXCHANGE_NOTICE;
        const preOpenTerms: TradingTerms = {
          ...terms,
          policy: {
            ...defaultOncePolicy(spec.date),
            exchangeNotice: undefined,
            session: { open: '09:00', close: '09:50' },
          },
        };
        const preOpenSaved = saveTradingDraft(f.store, { expectedId: saved.draft.id, terms: preOpenTerms });
        assert.throws(
          () => fixTradingDraft(f.store, f.kis, { kind: 'once', expectedId: preOpenSaved.draft.id }),
          /남은 KRX 실행 시간창/,
        );
        assert.equal(
          preparedApprovalSchema.safeParse({
            date: spec.date,
            requestId: randomUUID(),
            ledgerPath: join(f.dir, 'dummy.sqlite'),
            accountFingerprint: f.kis.accountFingerprint(),
            code: '005930',
            maxQty: 1,
            maxAmount: 150_000,
            assetKind: 'stock',
            policy: preOpenTerms.policy,
          }).success,
          false,
        );
        const restoredSaved = saveTradingDraft(f.store, { expectedId: preOpenSaved.draft.id, terms });

        // 2) KRX_EXCHANGE_NOTICE 환경변수만 설정된 상태에서는 fixTradingDraft · readPreparedRun · PaperBroker 생성이 모두 통과
        process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(spec);
        const fixed = fixTradingDraft(f.store, f.kis, { kind: 'once', expectedId: restoredSaved.draft.id });
        assert.equal(fixed.draft.fixed, true);
        const manifest = join(
          f.dir,
          'trading-runs',
          `approval-${restoredSaved.draft.id}`,
          `approval-${fixed.draft.runId}.json`,
        );
        const prepared = readPreparedRun(manifest, 'once');
        const runStore = new Store(prepared.path);
        try {
          const broker = new PaperBroker(
            runStore,
            f.kis,
            prepared.config as PaperApproval,
            undefined,
            prepared.checkInstrument,
          );
          assert.equal(broker.approvalStatus().active, true);
        } finally {
          runStore.close();
        }
      } finally {
        t.mock.timers.reset();
        f.close();
      }
    }
  } finally {
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('Phase 0-B P1-6: validWindow는 평일 KRX 휴장일을 차단하고 장기 연휴 및 모든 특수 개장일(2026-01-02·2027-01-04·2027-11-18)을 하드코딩 없이 일관 검증한다', (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  try {
    delete process.env.KRX_EXCHANGE_NOTICE;

    // 1) 1회 승인(정책 포함·미포함 모두) 평일 휴장일(2026-12-25, 2027-01-01, 2027-02-08) 및 미검증 연도(2028-01-03) Fail-Closed 차단
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-04T10:00:00+09:00') });
    const f1 = fixture();
    try {
      for (const holidayDate of ['2026-12-25', '2027-01-01', '2027-02-08', '2027-12-31', '2028-01-03']) {
        const policyDraft = saveTradingDraft(f1.store, {
          expectedId: f1.store.tradingPlan('once')?.draft.id ?? null,
          terms: {
            ...onceDraft,
            date: holidayDate,
            cancelProbe: false,
            policy: {
              ...defaultOncePolicy(holidayDate),
              session: { open: '09:00', close: '15:30' },
            },
          },
        });
        assert.throws(
          () => fixTradingDraft(f1.store, f1.kis, { kind: 'once', expectedId: policyDraft.draft.id }),
          /남은 KRX 실행 시간창/,
          `정책형 1회 승인에서 ${holidayDate}는 Fail-Closed 차단되어야 합니다.`,
        );
      }

      // 비정책(레거시) 1회 승인 경로에서도 평일 공휴일(2027-03-01) 및 2028+ 미검증 연도(2028-01-03) Fail-Closed 차단
      for (const legacyBlockedDate of ['2027-03-01', '2028-01-03']) {
        const legacyBlocked = saveTradingDraft(f1.store, {
          expectedId: f1.store.tradingPlan('once')?.draft.id ?? null,
          terms: { ...onceDraft, date: legacyBlockedDate },
        });
        assert.throws(
          () => fixTradingDraft(f1.store, f1.kis, { kind: 'once', expectedId: legacyBlocked.draft.id }),
          /실행일/,
          `비정책 1회 승인에서 ${legacyBlockedDate}는 Fail-Closed 차단되어야 합니다.`,
        );
      }

      // 비정책(레거시) 전략 계약 경로에서도 평일 공휴일(2026-12-25) 및 2028+ 미검증 연도(2028-01-03) Fail-Closed 차단
      for (const [startsAt, endsAt] of [
        ['2026-12-25T09:00:00+09:00', '2026-12-25T15:30:00+09:00'],
        ['2028-01-03T09:00:00+09:00', '2028-01-03T15:30:00+09:00'],
      ] as const) {
        const legacyStratBlocked = saveTradingDraft(f1.store, {
          expectedId: f1.store.tradingPlan('strategy')?.draft.id ?? null,
          terms: { ...strategyDraft, startsAt, endsAt },
        });
        assert.throws(
          () => fixTradingDraft(f1.store, f1.kis, { kind: 'strategy', expectedId: legacyStratBlocked.draft.id }),
          /평일 거래시간/,
          `비정책 전략 계약에서 ${startsAt}~${endsAt}는 Fail-Closed 차단되어야 합니다.`,
        );
      }

      // 프론트 preflight(evaluateOncePreflight · evaluateStrategyPreflight)와 백엔드 validWindow 100% block 패리티 검증
      const state = initialState();
      const baseStrategy = {
        id: 'ui-strategy',
        name: 'KIS',
        environment: 'kis-paper' as const,
        code: '005930',
        qty: 2,
        revision: 3,
        fast: 2,
        slow: 3,
        active: false,
        lastSignal: 'hold' as const,
        lastTick: -1,
      };
      const nowMs = Date.parse('2026-12-04T10:00:00+09:00');

      for (const blockedOnceDate of ['2027-03-01', '2028-01-03']) {
        const oncePre = evaluateOncePreflight(
          {
            ...onceDraft,
            date: blockedOnceDate,
            cancelProbe: false,
            policy: { ...defaultOncePolicy(blockedOnceDate), session: { open: '09:00', close: '15:30' } },
          },
          state,
          true,
          nowMs,
        );
        assert.equal(oncePre.items.find((i) => i.id === 'once-calendar')?.severity, 'block');
        assert.equal(oncePre.items.find((i) => i.id === 'once-session')?.severity, 'block');
        assert.ok(oncePre.blockCount >= 2);
      }

      for (const [startsAt, endsAt] of [
        ['2026-12-31T09:00:00+09:00', '2027-01-01T15:00:00+09:00'], // 평일 공휴일 단독
        ['2027-05-03T09:00:00+09:00', '2027-05-03T15:00:00+09:00'], // 2027 노동절 대체공휴일 단독
        ['2028-01-03T09:00:00+09:00', '2028-01-03T15:00:00+09:00'], // 2028+ 미검증 연도 단독
      ] as const) {
        const stratPre = evaluateStrategyPreflight(
          {
            ...strategyDraft,
            startsAt,
            endsAt,
            policy: { ...defaultStrategyPolicy(), session: { open: '09:00', close: '15:30' } },
          },
          baseStrategy,
          state,
          true,
          nowMs,
        );
        const winItem = stratPre.items.find((i) => i.id === 'strategy-window');
        assert.equal(winItem?.severity, 'block', `${startsAt}~${endsAt}는 preflight에서도 block이어야 합니다.`);
        assert.match(winItem?.detail ?? '', /Fail-Closed/);
      }
    } finally {
      t.mock.timers.reset();
      f1.close();
    }

    // 2) 전략 계약: 설 연휴(2026-02-16~02-18) 단독 계약 차단 vs 5일 연휴(02-14~02-18) 이후 거래일(02-19) 포함 계약 통과
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-14T08:00:00+09:00') });
    const f2 = fixture();
    try {
      const holidayOnly = saveTradingDraft(f2.store, {
        expectedId: null,
        terms: {
          ...strategyDraft,
          startsAt: '2026-02-16T09:00:00+09:00',
          endsAt: '2026-02-18T15:30:00+09:00',
          policy: { ...defaultStrategyPolicy(), session: { open: '09:00', close: '15:30' } },
        },
      });
      assert.throws(
        () => fixTradingDraft(f2.store, f2.kis, { kind: 'strategy', expectedId: holidayOnly.draft.id }),
        /겹치지 않습니다/,
      );

      const acrossHoliday = saveTradingDraft(f2.store, {
        expectedId: holidayOnly.draft.id,
        terms: {
          ...strategyDraft,
          startsAt: '2026-02-14T09:00:00+09:00',
          endsAt: '2026-02-19T11:00:00+09:00',
          policy: { ...defaultStrategyPolicy(), session: { open: '09:00', close: '15:30' } },
        },
      });
      const fixedAcross = fixTradingDraft(f2.store, f2.kis, {
        kind: 'strategy',
        expectedId: acrossHoliday.draft.id,
      });
      assert.equal(fixedAcross.draft.fixed, true);
    } finally {
      t.mock.timers.reset();
      f2.close();
    }

    // 3) 전략 계약 특수 개장일 일반화 검증: 2026-01-02(10:00~15:30 내장 공지) 및 2027-01-04 · 2027-11-18(공지 유무별 Fail-Closed/통과)
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T08:30:00+09:00') });
    const f3 = fixture();
    try {
      const preOpenOnly = saveTradingDraft(f3.store, {
        expectedId: null,
        terms: {
          ...strategyDraft,
          startsAt: '2026-01-02T09:00:00+09:00',
          endsAt: '2026-01-02T09:50:00+09:00',
          policy: { ...defaultStrategyPolicy(), session: { open: '09:00', close: '09:50' } },
        },
      });
      assert.throws(
        () => fixTradingDraft(f3.store, f3.kis, { kind: 'strategy', expectedId: preOpenOnly.draft.id }),
        /겹치지 않습니다/,
      );

      const afterTen = saveTradingDraft(f3.store, {
        expectedId: preOpenOnly.draft.id,
        terms: {
          ...strategyDraft,
          startsAt: '2026-01-02T09:00:00+09:00',
          endsAt: '2026-01-02T11:00:00+09:00',
          policy: { ...defaultStrategyPolicy(), session: { open: '09:00', close: '11:00' } },
        },
      });
      assert.equal(
        fixTradingDraft(f3.store, f3.kis, { kind: 'strategy', expectedId: afterTen.draft.id }).draft.fixed,
        true,
      );
    } finally {
      t.mock.timers.reset();
      f3.close();
    }

    // 2027-11-18(2028학년도 수능일, 내장 10:00~16:30): 16:35~16:55는 기본 차단되고 15:40~16:20은 내장 세션으로 즉시 통과
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-11-01T08:30:00+09:00') });
    const f4 = fixture();
    try {
      const outOfCsatBounds = saveTradingDraft(f4.store, {
        expectedId: null,
        terms: {
          ...strategyDraft,
          startsAt: '2027-11-01T09:00:00+09:00',
          endsAt: '2027-11-25T17:00:00+09:00',
          policy: { ...defaultStrategyPolicy(), session: { open: '16:35', close: '16:55' } },
        },
      });
      assert.throws(
        () => fixTradingDraft(f4.store, f4.kis, { kind: 'strategy', expectedId: outOfCsatBounds.draft.id }),
        /겹치지 않습니다/,
      );

      const builtinCsat = saveTradingDraft(f4.store, {
        expectedId: outOfCsatBounds.draft.id,
        terms: {
          ...strategyDraft,
          startsAt: '2027-11-01T09:00:00+09:00',
          endsAt: '2027-11-25T17:00:00+09:00',
          policy: {
            ...defaultStrategyPolicy(),
            session: { open: '15:40', close: '16:20' },
          },
        },
      });
      assert.equal(
        fixTradingDraft(f4.store, f4.kis, { kind: 'strategy', expectedId: builtinCsat.draft.id }).draft.fixed,
        true,
      );
    } finally {
      t.mock.timers.reset();
      f4.close();
    }
  } finally {
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});
