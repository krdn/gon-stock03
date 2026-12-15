/**
 * Alpha AB v1 사전 등록형 모의 전진 검증 Slice 3 — 단위·통합·회귀 테스트 스위트.
 *
 * 절대 운영 안전 불변식:
 * - 실제 KIS OpenAPI 네트워크 호출 0건 (100% 인메모리 Mock Transport)
 * - 실제 `/tmp/gon-stock03-kis.lock` 획득 0건 (`mkdtemp` 내부 격리 임시 잠금 파일만 사용)
 * - `systemctl --user` 호스트 실행 0건 (정적 INI 파싱 검증)
 * - 상시 운영(`4303`/`4304`), 격리 포트(`4323`/`4324`), 라이브 원장(`~/.local/share/gon-stock03/data`) 접근 0건
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PAPER_KIS_REST_ORIGIN } from '../server/kis.ts';
import { krxHistoricalTradingDates, krxTradingDates } from '../shared/krx-calendar.ts';
import {
  computeCorporateActionEventsSha256,
  type CorporateActionEventRecord,
} from '../shared/quant/corporate-actions.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';
import {
  bootstrapForwardPaperRun,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  createForwardPaperRollingBackup,
  readForwardWitnessReceipts,
  verifyForwardPaperChain,
  verifyWitnessReceiptsAgainstChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FROZEN_2022_TOP40_STOCK_CODES,
  FROZEN_FULL_1X_110_ETF_CODES,
  FROZEN_PENSION_SPOT_1X_98_ETF_CODES,
  ForwardPaperError,
  type AlphaForwardPaperConfigInput,
  type ForwardSymbolBarBundle,
  type SettlementSealedPayload,
} from '../shared/research/alpha-forward-paper-types.ts';
import {
  ForwardLedgerWriterBusyError,
  runForwardPaperCli,
} from '../scripts/alpha-forward-paper-cli.ts';
import { createReadOnlyCollectorTransport } from '../scripts/collect-alpha-2024-2026-cache.ts';
import { prepareIsolatedDevEnvironment } from '../scripts/dev.ts';
import {
  acquireExclusiveKisFlock,
  acquireNonBlockingLedgerWriterFlockSync,
  assertAllowedGithubWitnessEndpoint,
  createWitnessTransport,
  parseAlphaForwardPaperDailyCliArgs,
  resolveForwardGitCommitSha,
  runAlphaForwardPaperDailyBatch,
  type KisCredentials,
  type WitnessTransport,
} from '../scripts/run-alpha-forward-paper-daily.ts';
import {
  clearAlphaForwardPaperViewCache,
  getAlphaForwardPaperViewCacheStats,
  readAlphaForwardPaperDashboardView,
} from '../shared/research/alpha-forward-paper-view.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const TEST_FAKE_CREDS: KisCredentials = Object.freeze({
  key: 'TEST_MOCK_APP_KEY_DO_NOT_LEAK_9911',
  secret: 'TEST_MOCK_APP_SECRET_DO_NOT_LEAK_8822',
  account: '50123456',
  product: '01',
});

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function snapshotTreeDigest(rootDir: string): string {
  if (!existsSync(rootDir)) return 'ABSENT';
  const entries: string[] = [];
  const walk = (cur: string, relPrefix: string) => {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full, rel);
      } else {
        const sha = createHash('sha256').update(readFileSync(full)).digest('hex');
        entries.push(`F:${rel}:${st.size}:${sha}`);
      }
    }
  };
  walk(rootDir, '');
  return entries.join('\n');
}

interface SyntheticSeriesConfig {
  readonly basePrice: number;
  readonly dailyDrift: number;
  readonly splitOnYmd?: {
    readonly exYmd: string;
    readonly ratioDen: number;
    readonly haltedOnExYmd?: boolean;
  };
}

/**
 * 결정론적 KIS VTS 일봉(`FID_ORG_ADJ_PRC="1"` 원시 / `"0"` 수정) 및 OAuth 토큰을 응답하는 오프라인 Mock Transport 생성기.
 * - `asOfSplitActive === true`일 때만 `FID_ORG_ADJ_PRC="0"` 과거 일봉을 분할 비율로 소급 재조정하여
 *   실제 KIS 서버의 분할 권리락일 수정주가 재계산 동작을 1:1 재현한다.
 */
function createDeterministicMockKisBaseTransport(params: {
  readonly tradingDatesYmd: readonly string[];
  readonly symbolConfigs: Readonly<Record<string, SyntheticSeriesConfig>>;
  readonly defaultBasePrice?: number;
  readonly isSplitRetroactiveActive?: (code: string) => boolean;
}): {
  readonly baseTransport: typeof fetch;
  readonly requestsLog: Array<{
    readonly method: string;
    readonly pathname: string;
    readonly code: string | null;
    readonly adjFlag: string | null;
    readonly from: string | null;
    readonly to: string | null;
  }>;
} {
  const requestsLog: Array<{
    readonly method: string;
    readonly pathname: string;
    readonly code: string | null;
    readonly adjFlag: string | null;
    readonly from: string | null;
    readonly to: string | null;
  }> = [];

  const baseTransport: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsed = new URL(rawUrl);

    if (method === 'POST' && parsed.pathname === '/oauth2/tokenP') {
      requestsLog.push({
        method,
        pathname: parsed.pathname,
        code: null,
        adjFlag: null,
        from: null,
        to: null,
      });
      return new Response(
        JSON.stringify({
          access_token: 'mock_vts_access_token_offline',
          token_type: 'Bearer',
          expires_in: 86400,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (
      method === 'GET' &&
      parsed.pathname === '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice'
    ) {
      const code = parsed.searchParams.get('FID_INPUT_ISCD') ?? '';
      const from = parsed.searchParams.get('FID_INPUT_DATE_1') ?? '';
      const to = parsed.searchParams.get('FID_INPUT_DATE_2') ?? '';
      const adjFlag = parsed.searchParams.get('FID_ORG_ADJ_PRC') ?? '';
      requestsLog.push({
        method,
        pathname: parsed.pathname,
        code,
        adjFlag,
        from,
        to,
      });

      const cfg: SyntheticSeriesConfig = params.symbolConfigs[code] ?? {
        basePrice: params.defaultBasePrice ?? 20_000 + (Number(code.slice(-3)) || 100) * 10,
        dailyDrift: 0.0012,
      };
      const splitActive =
        Boolean(cfg.splitOnYmd) &&
        (params.isSplitRetroactiveActive ? params.isSplitRetroactiveActive(code) : true);

      const windowDates = params.tradingDatesYmd.filter((d) => d >= from && d <= to);
      const output2 = windowDates
        .slice(-100)
        .reverse()
        .map((d) => {
          const idx = params.tradingDatesYmd.indexOf(d);
          const wave = idx % 2 === 0 ? 1.008 : 0.994;
          const unsplitClose = Math.max(
            1000,
            Math.round((cfg.basePrice * (1 + cfg.dailyDrift * idx) * wave) / 100) * 100,
          );
          const isPostOrOnSplit =
            cfg.splitOnYmd !== undefined && d >= cfg.splitOnYmd.exYmd;
          const isHaltedSplitDay =
            cfg.splitOnYmd !== undefined &&
            cfg.splitOnYmd.haltedOnExYmd === true &&
            d === cfg.splitOnYmd.exYmd;

          const ratioDen = cfg.splitOnYmd?.ratioDen ?? 1;
          let closePrice: number;
          if (adjFlag === '0') {
            // 수정주가(adjusted): splitActive 시 분할 이전 과거 봉도 1/ratioDen로 소급 스케일링
            closePrice =
              splitActive || isPostOrOnSplit
                ? Math.max(100, Math.round(unsplitClose / ratioDen))
                : unsplitClose;
          } else {
            // 원시주가(raw): 분할 전에는 원가격, 분할 권리락일 이후에만 1/ratioDen
            closePrice = isPostOrOnSplit
              ? Math.max(100, Math.round(unsplitClose / ratioDen))
              : unsplitClose;
          }

          if (isHaltedSplitDay) {
            return {
              stck_bsop_date: d,
              stck_oprc: '0',
              stck_hgpr: '0',
              stck_lwpr: '0',
              stck_clpr: String(closePrice),
              acml_vol: '0',
              acml_tr_pbmn: '0',
            };
          }

          const openPrice = closePrice;
          const highPrice = Math.round(closePrice * 1.01);
          const lowPrice = Math.max(1, Math.round(closePrice * 0.99));
          const tradingValueWon = 30_000_000_000; // 300억 원 (유동성 게이트 >= 20억 충족)
          const volume = Math.max(1000, Math.round(tradingValueWon / closePrice));

          return {
            stck_bsop_date: d,
            stck_oprc: String(openPrice),
            stck_hgpr: String(highPrice),
            stck_lwpr: String(lowPrice),
            stck_clpr: String(closePrice),
            acml_vol: String(volume),
            acml_tr_pbmn: String(tradingValueWon),
          };
        });

      return new Response(JSON.stringify({ rt_cd: '0', output2 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response('NOT_FOUND', { status: 404 });
  };

  return { baseTransport, requestsLog };
}

const MINI_TEST_CONFIG: AlphaForwardPaperConfigInput = Object.freeze({
  stock2022Top40Codes: ['005930', '000660'],
  etfFull1x110Codes: ['069500', '360750'],
  pensionEligibleSpot98Codes: ['069500', '360750'],
  bm1Code: '069500',
  bm2Code: '360750',
  sleeveATopN: 2,
  sleeveBTopN: 2,
  exploratoryTopN: 2,
});

function parseSystemdUnitSections(rawText: string): Record<string, Record<string, string[]>> {
  const sections: Record<string, Record<string, string[]>> = {};
  let current = 'GLOBAL';
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1).trim();
      sections[current] ??= {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    sections[current] ??= {};
    sections[current]![key] ??= [];
    sections[current]![key]!.push(val);
  }
  return sections;
}

// ============================================================================
// 1. M1 & m5 시각·달력 Fail-Closed 가드 및 멱등 보조 슬롯 테스트
// ============================================================================

test('1. [M1 · m5] 시각·달력 Fail-Closed 가드: 주말·공휴일 무호출 스킵, 18:15 이전(16:20·수능일 16:35) 차단, 미검증 특수일·2028년 차단 및 기완료 후 19:30/07:10 IDEMPOTENT_NOOP 검증', async () => {
  await withTempDir('afp-slice3-m1-', async (tmp) => {
    const ledgerDir = join(tmp, 'paper-forward');
    const lockFile = join(tmp, 'kis.lock');
    const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: all2026Dates,
      symbolConfigs: {
        '005930': { basePrice: 70_000, dailyDrift: 0.002 },
        '000660': { basePrice: 180_000, dailyDrift: 0.0025 },
        '069500': { basePrice: 38_000, dailyDrift: 0.0015 },
        '360750': { basePrice: 19_000, dailyDrift: 0.0018 },
      },
    });

    let lockCalls = 0;
    const baseDeps = {
      resolveKisCredentials: async () => TEST_FAKE_CREDS,
      baseKisTransport: mockKis.baseTransport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => '9a2322b2a7221c4936a0d72e7b455d2e0c9a7ab0',
      acquireKisLock: async (p: { readonly lockPath: string; readonly timeoutMs: number }) => {
        lockCalls += 1;
        return await acquireExclusiveKisFlock(p);
      },
    };

    // (1-a) 주말(토·일요일) 및 공휴일(2026-12-25 성탄절, 2026-01-02 직전 거래일 없음) 실행 시 KIS 호출 0건, 잠금 0건, exitCode 0
    for (const nonTradingNow of [
      '2026-12-12T18:15:00+09:00', // 토요일
      '2026-12-13T18:15:00+09:00', // 일요일
      '2026-12-25T18:15:00+09:00', // 성탄절 평일 휴장일
      '2026-01-02T07:10:00+09:00', // 2026년 첫 개장일 아침(직전 2026 거래일 없음)
    ]) {
      const res = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: lockFile,
        },
        {
          ...baseDeps,
          nowKstFn: () => nonTradingNow,
        },
      );
      assert.equal(res.code, 'SKIPPED_NON_TRADING_DAY');
      assert.equal(res.exitCode, 0);
      assert.equal(res.kisTotalHttpCalls, 0);
      assert.equal(res.lockAcquisitionCount, 0);
      assert.equal(existsSync(ledgerDir), false);
    }

    // (1-b) 당일 18:15 KST 이전 실행 차단 (일반일 16:20, 수능일 2026-11-19 16:35, 18:14)
    for (const preCloseNow of [
      '2026-12-10T16:20:00+09:00', // 일반일 정규장 종료 후 시간외 단일가 진행 중
      '2026-11-19T16:35:00+09:00', // 수능일(16:30 폐장) + 5분 (< 18:15 및 < 마감+10분)
      '2026-11-19T18:14:00+09:00', // 18:15 1분 전
    ]) {
      const res = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: lockFile,
        },
        {
          ...baseDeps,
          nowKstFn: () => preCloseNow,
        },
      );
      assert.equal(res.code, 'PRE_CLOSE_SETTLEMENT_FORBIDDEN');
      assert.equal(res.exitCode, 1);
      assert.equal(res.kisTotalHttpCalls, 0);
      assert.equal(res.lockAcquisitionCount, 0);
      assert.equal(existsSync(ledgerDir), false);
    }

    // (1-c) 2027 특수 세션일(2027-11-18 수능일 16:35 PRE_CLOSE 차단, 18:20 통과) 및 2028-01-03 UNVERIFIED_KRX_SESSION_HOURS 검증
    const csatPreCloseRes = await runAlphaForwardPaperDailyBatch(
      { mode: 'run', ledgerDir, kisLockFile: lockFile },
      { ...baseDeps, nowKstFn: () => '2027-11-18T16:35:00+09:00' },
    );
    assert.equal(csatPreCloseRes.code, 'PRE_CLOSE_SETTLEMENT_FORBIDDEN');
    for (const confirmedSpecialNow of ['2027-01-04T18:20:00+09:00', '2027-11-18T18:20:00+09:00']) {
      const specialRes = await runAlphaForwardPaperDailyBatch(
        { mode: 'run', ledgerDir, kisLockFile: lockFile },
        { ...baseDeps, nowKstFn: () => confirmedSpecialNow },
      );
      assert.notEqual(specialRes.code, 'UNVERIFIED_KRX_SESSION_HOURS');
      assert.equal(specialRes.kisTotalHttpCalls, 0);
    }
    for (const unverifiedNow of ['2028-01-03T18:20:00+09:00']) {
      const res = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: lockFile,
        },
        {
          ...baseDeps,
          nowKstFn: () => unverifiedNow,
        },
      );
      assert.equal(res.code, 'UNVERIFIED_KRX_SESSION_HOURS');
      assert.equal(res.exitCode, 1);
      assert.equal(res.kisTotalHttpCalls, 0);
      assert.equal(res.lockAcquisitionCount, 0);
      assert.equal(existsSync(ledgerDir), false);
    }
    assert.equal(mockKis.requestsLog.length, 0);
    assert.equal(lockCalls, 0);

    // (1-d) T_0(2026-12-09 18:15) 부트스트랩 및 T_1(2026-12-10 18:15) 정상 정산 후,
    //       19:30 / 21:00 / 익일 07:10 보조 슬롯 재실행 시 KIS 호출 0건 · 잠금 0건 IDEMPOTENT_NOOP 증명
    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-09',
        ledgerDir,
        kisLockFile: lockFile,
        configInput: MINI_TEST_CONFIG,
        witnessMode: 'local-only',
      },
      {
        ...baseDeps,
        nowKstFn: () => '2026-12-09T18:15:00+09:00',
      },
    );
    assert.equal(bootRes.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.equal(bootRes.exitCode, 0);
    assert.equal(bootRes.lockAcquisitionCount, 1);
    assert.equal(bootRes.witnessStatus, 'local_only');

    const runRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
      },
      {
        ...baseDeps,
        nowKstFn: () => '2026-12-10T18:15:00+09:00',
      },
    );
    assert.equal(runRes.code, 'SETTLED_AND_SEALED');
    assert.equal(runRes.exitCode, 0);
    assert.equal(runRes.lockAcquisitionCount, 1);
    assert.equal(runRes.witnessStatus, 'local_only');
    assert.ok(runRes.kisTotalHttpCalls > 0);

    const callsBeforeRetrySlots = mockKis.requestsLog.length;
    const locksBeforeRetrySlots = lockCalls;

    for (const auxSlotIso of [
      '2026-12-10T19:30:00+09:00',
      '2026-12-10T21:00:00+09:00',
      '2026-12-11T07:10:00+09:00',
    ]) {
      const noopRes = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: lockFile,
          witnessMode: 'local-only',
        },
        {
          ...baseDeps,
          nowKstFn: () => auxSlotIso,
        },
      );
      assert.equal(noopRes.code, 'IDEMPOTENT_NOOP');
      assert.equal(noopRes.exitCode, 0);
      assert.equal(noopRes.kisTotalHttpCalls, 0);
      assert.equal(noopRes.lockAcquisitionCount, 0);
    }

    assert.equal(mockKis.requestsLog.length, callsBeforeRetrySlots);
    assert.equal(lockCalls, locksBeforeRetrySlots);
  });
});

// ============================================================================
// 2. M2 커널 flock 동일 inode / 타임아웃 원장 무오염 및 systemd 템플릿 정적 검증
// ============================================================================

test('2. [M2] 실제 자식 프로세스 flock 경합 시 동일 inode 공유, 타임아웃 시 원장 무오염(KIS_LOCK_TIMEOUT_RETRY_LATER), 수집 직후 즉시 잠금 해제 및 systemd 템플릿 정적 검증', async () => {
  await withTempDir('afp-slice3-m2-', async (tmp) => {
    const ledgerDir = join(tmp, 'paper-forward');
    const tempLockPath = join(tmp, 'isolated-kis.lock');
    const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: all2026Dates,
      symbolConfigs: {},
    });

    // T_0 먼저 부트스트랩
    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-09',
        ledgerDir,
        kisLockFile: tempLockPath,
        configInput: MINI_TEST_CONFIG,
      },
      {
        nowKstFn: () => '2026-12-09T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(bootRes.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.ok(bootRes.lastLockedInode !== null);

    // (2-a) 별도 자식 프로세스가 동일 tempLockPath에 대해 실제 커널 flock(LOCK_EX)을 점유하고 자신의 (dev, ino)를 보고
    const childScript = `
      const { openSync, fstatSync, constants } = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const fd = openSync(process.argv[1], constants.O_CREAT | constants.O_RDONLY, 0o600);
      const st = fstatSync(fd);
      const r = spawnSync('/usr/bin/flock', ['-x', '-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
      if (r.status !== 0) process.exit(2);
      process.stdout.write(JSON.stringify({ dev: Number(st.dev), ino: Number(st.ino) }) + '\\n');
      process.stdin.resume();
      process.stdin.on('data', () => process.exit(0));
    `;
    const holderChild = spawn(process.execPath, ['-e', childScript, tempLockPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const childInode = await new Promise<{ dev: number; ino: number }>((resolveReady, rejectReady) => {
      let buf = '';
      holderChild.stdout.setEncoding('utf8');
      holderChild.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          resolveReady(JSON.parse(buf.slice(0, nl)) as { dev: number; ino: number });
        }
      });
      holderChild.once('error', rejectReady);
      holderChild.once('exit', (code) => {
        if (!buf.includes('\n')) {
          rejectReady(new Error(`자식 잠금 프로세스 조기 종료(code=${String(code)})`));
        }
      });
    });

    try {
      // 동일 경로의 커널 inode(dev, ino) 100% 일치 증명
      assert.equal(childInode.dev, bootRes.lastLockedInode!.dev);
      assert.equal(childInode.ino, bootRes.lastLockedInode!.ino);

      const snapshotBeforeTimeout = snapshotTreeDigest(ledgerDir);
      const kisCallsBeforeTimeout = mockKis.requestsLog.length;

      // 타 프로세스 점유 중 타임아웃 시 KIS 호출 0건 + 원장 무오염 KIS_LOCK_TIMEOUT_RETRY_LATER 반환
      const blockedRes = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: tempLockPath,
          lockTimeoutMs: 180,
        },
        {
          nowKstFn: () => '2026-12-10T18:15:00+09:00',
          resolveKisCredentials: async () => TEST_FAKE_CREDS,
          baseKisTransport: mockKis.baseTransport,
          kisSpacingMs: 0,
          minWarmupBars: 140,
          fullLookbackCalendarDays: 260,
        },
      );
      assert.equal(blockedRes.code, 'KIS_LOCK_TIMEOUT_RETRY_LATER');
      assert.equal(blockedRes.exitCode, 1);
      assert.equal(blockedRes.kisTotalHttpCalls, 0);
      assert.equal(mockKis.requestsLog.length, kisCallsBeforeTimeout);
      assert.equal(snapshotTreeDigest(ledgerDir), snapshotBeforeTimeout);
    } finally {
      holderChild.stdin.write('release\n');
      await new Promise<void>((r) => holderChild.once('exit', () => r()));
    }

    // (2-b) 자식 잠금 해제 후 차기 슬롯(19:30)에서 정상 정산되며, 증인 전송 구간 진입 시점에는 이미 flock이 해제되어 있음을 증명
    let lockWasAlreadyFreeDuringWitness = false;
    const witnessProbeTransport: WitnessTransport = {
      mode: 'custom',
      async publish(payload) {
        const probeHandle = await acquireExclusiveKisFlock({
          lockPath: tempLockPath,
          timeoutMs: 80,
        });
        try {
          assert.equal(probeHandle.ino, childInode.ino);
          lockWasAlreadyFreeDuringWitness = true;
        } finally {
          await probeHandle.release();
        }
        return {
          witnessReceiptId: `probe-${payload.stepIndex}`,
          publishedAtIso: '2026-12-10T19:30:02+09:00',
          targetUrl: 'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
        };
      },
    };

    const recoveredRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: tempLockPath,
        lockTimeoutMs: 1000,
      },
      {
        nowKstFn: () => '2026-12-10T19:30:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: witnessProbeTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(recoveredRes.code, 'SETTLED_AND_SEALED');
    assert.equal(recoveredRes.lastLockedInode?.ino, childInode.ino);
    assert.equal(
      lockWasAlreadyFreeDuringWitness,
      true,
      '시세 수집 직후(증인 게시 전)에 flock이 즉시 해제되어야 합니다.',
    );
  });

  // (2-c) deploy/systemd/gon-stock03-alpha-forward-paper.{service,timer} 정적 파싱 검증
  const servicePath = join(
    REPO_ROOT,
    'deploy',
    'systemd',
    'gon-stock03-alpha-forward-paper.service',
  );
  const timerPath = join(
    REPO_ROOT,
    'deploy',
    'systemd',
    'gon-stock03-alpha-forward-paper.timer',
  );
  const planDocPath = join(
    REPO_ROOT,
    'docs',
    'plans',
    '2026-12-10-alpha-demo-forward-paper-test.md',
  );

  const serviceRaw = readFileSync(servicePath, 'utf8');
  const timerRaw = readFileSync(timerPath, 'utf8');
  const planDocRaw = readFileSync(planDocPath, 'utf8');

  const svc = parseSystemdUnitSections(serviceRaw);
  const tmr = parseSystemdUnitSections(timerRaw);

  assert.deepEqual(svc.Service?.Type, ['oneshot']);
  assert.deepEqual(svc.Service?.PrivateTmp, ['no']);
  assert.deepEqual(svc.Service?.NoNewPrivileges, ['yes']);
  assert.deepEqual(svc.Service?.UMask, ['0077']);
  assert.equal(svc.Service?.User, undefined);
  assert.equal(svc.Service?.Group, undefined);

  const inaccessible = svc.Service?.InaccessiblePaths ?? [];
  assert.ok(
    inaccessible.includes('-%h/.local/share/gon-stock03/data'),
    'InaccessiblePaths에 라이브 원장(%h/.local/share/gon-stock03/data) 차단이 포함되어야 합니다.',
  );
  assert.ok(
    inaccessible.includes('-%h/srv/gon-stock03/active/data'),
    'InaccessiblePaths에 릴리스 데이터 경로(%h/srv/gon-stock03/active/data) 차단이 포함되어야 합니다.',
  );

  for (const forbiddenToken of ['0.0.0.0', '4303', '4304', 'PrivateTmp=yes', 'User=root']) {
    assert.equal(
      serviceRaw.includes(forbiddenToken),
      false,
      `service 유닛에 금지 토큰('${forbiddenToken}')이 포함되어서는 안 됩니다.`,
    );
  }

  const onCalendars = tmr.Timer?.OnCalendar ?? [];
  assert.deepEqual(onCalendars, [
    'Mon..Fri *-*-* 18:15:00 Asia/Seoul',
    'Mon..Fri *-*-* 19:30:00 Asia/Seoul',
    'Mon..Fri *-*-* 21:00:00 Asia/Seoul',
    'Tue..Sat *-*-* 07:10:00 Asia/Seoul',
  ]);
  assert.deepEqual(tmr.Timer?.Persistent, ['true']);
  assert.deepEqual(tmr.Timer?.Unit, ['gon-stock03-alpha-forward-paper.service']);
  assert.ok(planDocRaw.includes('gon-stock03-alpha-forward-paper.timer'));
  assert.ok(planDocRaw.includes('systemctl --user disable --now gon-stock03-alpha-forward-paper.timer'));
});

// ============================================================================
// 3. 이중 시세(150종 raw+adjusted) · 분할 260봉 재동기화 · 기업행위 병합 · 60일 백업 종단간 테스트
// ============================================================================

test('3. [B3 · m3 · n1] createReadOnlyCollectorTransport 주문 차단, 150종 이중 시세(FID_ORG_ADJ_PRC=1/0), 분할 260봉 재동기화, corporate_action_events+aux-events 병합 및 60일 백업 로테이션 검증', async () => {
  // (3-a) createReadOnlyCollectorTransport 방화벽: 주문·취소·잔고·실전 포트 호출 즉시 Fail-Closed 차단
  const firewall = createReadOnlyCollectorTransport(async () => new Response('{}', { status: 200 }));
  for (const forbiddenReq of [
    {
      url: `${PAPER_KIS_REST_ORIGIN}/uapi/domestic-stock/v1/trading/order-cash`,
      method: 'POST',
    },
    {
      url: `${PAPER_KIS_REST_ORIGIN}/uapi/domestic-stock/v1/trading/order-rvsecncl`,
      method: 'POST',
    },
    {
      url: `${PAPER_KIS_REST_ORIGIN}/uapi/domestic-stock/v1/trading/inquire-balance`,
      method: 'GET',
    },
    {
      url: 'https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
      method: 'GET',
    },
  ]) {
    await assert.rejects(
      () => firewall.transport(forbiddenReq.url, { method: forbiddenReq.method }),
      /READ_ONLY_FIREWALL_BLOCKED/,
    );
  }

  // (3-b) 동결 유니버스 150종(보통주 40종 + ETF 110종) 부트스트랩 + 연금 화이트리스트(n1) 검증
  await withTempDir('afp-slice3-150sym-', async (tmp) => {
    const ledgerDir = join(tmp, 'paper-forward-150');
    const lockFile = join(tmp, 'kis-150.lock');
    const tradingDates = krxHistoricalTradingDates('2025-10-01', '2026-12-10');

    let splitRetroactiveActive = false;
    const mock150 = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {
        '005930': {
          basePrice: 100_000,
          dailyDrift: 0.003,
          splitOnYmd: { exYmd: '20261210', ratioDen: 50 },
        },
      },
      isSplitRetroactiveActive: (code) => code === '005930' && splitRetroactiveActive,
    });

    // 파생형 ETF(261240)가 섞인 잘못된 연금 화이트리스트는 부트스트랩 전 즉시 거부
    const badWlPath = join(tmp, 'bad-pension-wl.json');
    writeFileSync(badWlPath, JSON.stringify(['069500', '261240']), 'utf8');
    const badBoot = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-08',
        ledgerDir,
        kisLockFile: lockFile,
        pensionWhitelistFile: badWlPath,
      },
      {
        nowKstFn: () => '2026-12-08T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mock150.baseTransport,
        kisSpacingMs: 0,
      },
    );
    assert.equal(badBoot.code, 'INVALID_PENSION_WHITELIST');
    assert.equal(badBoot.kisTotalHttpCalls, 0);

    // 유효 연금 화이트리스트(실물 98종 부분집합)로 150종 전수 부트스트랩 (T_0 = 2026-12-08)
    const validWlCodes = FROZEN_PENSION_SPOT_1X_98_ETF_CODES.slice(0, 20);
    const goodWlPath = join(tmp, 'good-pension-wl.json');
    writeFileSync(goodWlPath, JSON.stringify({ codes: validWlCodes }), 'utf8');

    const boot150 = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-08',
        ledgerDir,
        kisLockFile: lockFile,
        pensionWhitelistFile: goodWlPath,
      },
      {
        nowKstFn: () => '2026-12-08T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mock150.baseTransport,
        kisSpacingMs: 0,
        kisLockChunkYieldMs: 0,
        minWarmupBars: 260,
        fullLookbackCalendarDays: 420,
      },
    );
    assert.equal(boot150.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.equal(boot150.lockAcquisitionCount, 15); // S3-m3: 150종목 / 10종목 청크 = 15회 분할 잠금·즉시 해제

    // 정확히 150종(40 보통주 + 110 ETF) 모두에 대해 FID_ORG_ADJ_PRC="1"(raw) 및 "0"(adjusted)이 조회되었는지 확인
    const expected150Set = new Set([
      ...FROZEN_2022_TOP40_STOCK_CODES,
      ...FROZEN_FULL_1X_110_ETF_CODES,
    ]);
    assert.equal(expected150Set.size, 150);

    const rawQueriedCodes = new Set(
      mock150.requestsLog.filter((r) => r.adjFlag === '1' && r.code).map((r) => r.code!),
    );
    const adjQueriedCodes = new Set(
      mock150.requestsLog.filter((r) => r.adjFlag === '0' && r.code).map((r) => r.code!),
    );
    assert.equal(rawQueriedCodes.size, 150);
    assert.equal(adjQueriedCodes.size, 150);

    // T_1(2026-12-09): 시가 매수 진입일 (증분 수집 -> 분할 전이므로 resync 0종)
    const runT1 = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
      },
      {
        nowKstFn: () => '2026-12-09T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mock150.baseTransport,
        kisSpacingMs: 0,
        kisLockChunkYieldMs: 0,
        minWarmupBars: 260,
        fullLookbackCalendarDays: 420,
      },
    );
    assert.equal(runT1.code, 'SETTLED_AND_SEALED');
    assert.deepEqual(runT1.resyncedCodes, []);

    // T_2(2026-12-10): 005930 1:50 액면분할 권리락일(KIS 수정주가 과거 봉 소급 변동 발생!)
    // + 읽기 전용 corporate_action_events SQLite(verified 버전 + draft 버전 혼재 시 verified만 추출 검증!)
    // + paper-forward/aux-events.jsonl(069500 ETF 분배금) 병합 공급
    splitRetroactiveActive = true;

    const caDbPath = join(tmp, 'readonly-corporate-actions.sqlite');
    const caDb = new DatabaseSync(caDbPath);
    caDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE corporate_action_ledger_versions (
        version INTEGER PRIMARY KEY,
        events_sha256 TEXT NOT NULL,
        rule_version TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        status TEXT NOT NULL,
        cross_check_report_json TEXT,
        verified_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE corporate_action_events (
        event_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        event_type TEXT NOT NULL,
        announce_date TEXT NOT NULL,
        ex_date TEXT NOT NULL,
        ratio_num INTEGER NOT NULL,
        ratio_den INTEGER NOT NULL,
        ex_base_price REAL,
        prev_close_ref REAL,
        cash_amount REAL,
        source_kind TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_doc_sha256 TEXT NOT NULL,
        rule_version TEXT NOT NULL,
        supersedes_event_id TEXT,
        ledger_version INTEGER NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `);
    const verifiedSplitEvent: CorporateActionEventRecord = {
      eventId: 'ca-split-005930-20261210',
      code: '005930',
      eventType: 'split',
      announceDate: '2026-12-01',
      exDate: '2026-12-10',
      ratioNum: 1,
      ratioDen: 50,
      exBasePrice: null,
      prevCloseRef: null,
      cashAmount: null,
      sourceKind: 'kind',
      sourceUrl: 'https://kind.krx.co.kr/disclosure/202612100001',
      sourceDocSha256: 'a'.repeat(64),
      ruleVersion: 'krx-ca-v1',
      supersedesEventId: null,
      ledgerVersion: 1,
      recordedAt: '2026-12-09T18:00:00.000Z',
    };
    const v1Sha = computeCorporateActionEventsSha256([verifiedSplitEvent], {
      enforceAnnounceLeExDate: true,
    }).sha256;
    caDb
      .prepare(
        `INSERT INTO corporate_action_ledger_versions VALUES (1, ?, 'krx-ca-v1', '{}', 'verified', NULL, '2026-12-09T18:00:00Z', '2026-12-09T18:00:00Z')`,
      )
      .run(v1Sha);
    caDb
      .prepare(
        `INSERT INTO corporate_action_events VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, 1, ?)`,
      )
      .run(
        verifiedSplitEvent.eventId,
        verifiedSplitEvent.code,
        verifiedSplitEvent.eventType,
        verifiedSplitEvent.announceDate,
        verifiedSplitEvent.exDate,
        verifiedSplitEvent.ratioNum,
        verifiedSplitEvent.ratioDen,
        verifiedSplitEvent.sourceKind,
        verifiedSplitEvent.sourceUrl,
        verifiedSplitEvent.sourceDocSha256,
        verifiedSplitEvent.ruleVersion,
        verifiedSplitEvent.recordedAt ?? '2026-12-09T18:00:00.000Z',
      );
    // 버전 2는 draft(미검증)로 추가해 리더가 버전 1(verified)만 정확히 채택하는지 검증
    caDb
      .prepare(
        `INSERT INTO corporate_action_ledger_versions VALUES (2, ?, 'krx-ca-v1', '{}', 'draft', NULL, NULL, '2026-12-10T10:00:00Z')`,
      )
      .run('b'.repeat(64));
    caDb
      .prepare(
        `INSERT INTO corporate_action_events VALUES ('ca-draft-ignore', '000660', 'split', '2026-12-05', '2026-12-10', 1, 10, NULL, NULL, NULL, 'manual', 'https://kind.krx.co.kr/draft', ?, 'krx-ca-v1', NULL, 2, '2026-12-10T10:00:00Z')`,
      )
      .run('c'.repeat(64));
    caDb.close();

    // paper-forward/aux-events.jsonl에 069500 ETF 분배금 추가
    writeFileSync(
      join(ledgerDir, 'aux-events.jsonl'),
      `${JSON.stringify({
        eventId: 'aux-dist-069500-20261210',
        code: '069500',
        eventType: 'etf_distribution',
        announceDate: '2026-12-05',
        exDate: '2026-12-10',
        payDate: '2026-12-15',
        cashAmount: 500,
        verified: true,
        sourceKind: 'ksd',
        sourceUrl: 'https://www.seibro.or.kr/dist/069500',
        sourceDocSha256: 'd'.repeat(64),
        ruleVersion: 'krx-ca-v1',
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const runT2 = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
        corporateActionsSqlitePath: caDbPath,
      },
      {
        nowKstFn: () => '2026-12-10T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mock150.baseTransport,
        kisSpacingMs: 0,
        kisLockChunkYieldMs: 0,
        minWarmupBars: 260,
        fullLookbackCalendarDays: 420,
      },
    );
    assert.equal(runT2.code, 'SETTLED_AND_SEALED');
    assert.deepEqual(
      runT2.resyncedCodes,
      ['005930'],
      '분할로 과거 수정주가가 재조정된 005930만 정확히 260봉 전체 재동기화되어야 합니다.',
    );

    // 재동기화된 005930 캐시가 260봉 이상이며 과거 수정주가가 분할 반영 스케일로 일관화되었는지 확인
    const resyncedCache = JSON.parse(
      readFileSync(join(ledgerDir, 'dual-bars', '005930.json'), 'utf8'),
    ) as { rawBars: ResearchDailyBar[]; adjustedBars: ResearchDailyBar[] };
    assert.ok(resyncedCache.adjustedBars.length >= 260);
    assert.ok(resyncedCache.rawBars.length >= 260);
    const firstRaw = resyncedCache.rawBars[0]!;
    const firstAdj = resyncedCache.adjustedBars[0]!;
    assert.equal(Math.round(firstRaw.close / firstAdj.close), 50);

    // 체인 검증: CORP_ACTION_APPLIED(005930) + DIVIDEND_ACCRUED(069500) + bar-snapshots.jsonl 기록 확인
    const verifiedChain = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedChain.valid, true);
    assert.ok(
      verifiedChain.records.some(
        (r) =>
          r.recordType === 'CORP_ACTION_APPLIED' &&
          (r.payload as { eventId: string }).eventId === 'ca-split-005930-20261210',
      ),
    );
    assert.ok(
      verifiedChain.records.some(
        (r) =>
          r.recordType === 'DIVIDEND_ACCRUED' &&
          (r.payload as { eventId: string }).eventId === 'aux-dist-069500-20261210',
      ),
    );
    const snapshotLines = readFileSync(
      join(ledgerDir, 'alpha-ab-v1-bar-snapshots.jsonl'),
      'utf8',
    )
      .trim()
      .split('\n');
    assert.equal(snapshotLines.length, 3); // T_0, T_1, T_2

    // (3-c) 60거래일 전용 롤링 백업 로테이션 검증 (65일치 생성 시 최신 60개만 남고 최고령 5개 정리)
    let lastBackupRes = runT2.backup!;
    for (let i = 1; i <= 65; i++) {
      const m = Math.floor((i - 1) / 28) + 1;
      const d = ((i - 1) % 28) + 1;
      const snapDate = `2027-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      lastBackupRes = createForwardPaperRollingBackup({
        ledgerDir,
        snapshotDate: snapDate,
        createdAtIso: `${snapDate}T18:20:00+09:00`,
        retentionCount: 60,
      });
    }
    const backupDirs = readdirSync(join(ledgerDir, 'backups')).sort();
    assert.equal(backupDirs.length, 60, '최근 60개 스냅샷만 롤링 보존되어야 합니다.');
    assert.equal(backupDirs.includes('2026-12-08'), false);
    assert.equal(backupDirs.includes('2026-12-09'), false);
    assert.equal(backupDirs.includes('2026-12-10'), false);
    assert.equal(backupDirs.includes('2027-01-05'), false);
    assert.equal(backupDirs[0], '2027-01-06'); // 총 68개(12월 3개 + 2027년 65개) 중 최고령 8개 정리 후 60개 보존
    assert.equal(lastBackupRes.manifest.files.length >= 4, true);
    for (const fileEntry of lastBackupRes.manifest.files) {
      const actualSha = createHash('sha256')
        .update(readFileSync(join(lastBackupRes.snapshotDir, fileEntry.fileName)))
        .digest('hex');
      assert.equal(actualSha, fileEntry.sha256);
    }
  });
});

// ============================================================================
// 4. M3 / n3 외부 타임스탬프 증인 단일 엔드포인트 · 재시도 복구 · 3회 연속 누락 보류 테스트
// ============================================================================

test('4. [M3 · n3] 외부 증인 단일 엔드포인트·무비밀 페이로드 검증, verifyWitnessReceiptsAgainstChain 통과, 18:15 장애 후 19:30 재시도 복구 및 3회 연속 마감 초과 시 paused_witness_outage 전환 검증', async () => {
  // (4-a) 단일 엔드포인트 HTTPS 화이트리스트 검증
  assert.ok(
    assertAllowedGithubWitnessEndpoint(
      'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
      'github-issue-comment',
    ),
  );
  assert.ok(
    assertAllowedGithubWitnessEndpoint(
      'https://api.github.com/gists/0123456789abcdef0123',
      'github-gist',
    ),
  );
  for (const forbiddenUrl of [
    'http://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
    'https://evil.example.com/repos/krdn/gon-stock03/issues/517/comments',
    `${PAPER_KIS_REST_ORIGIN}/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice`,
    'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments?leak=1',
    'https://user:pass@api.github.com/repos/krdn/gon-stock03/issues/517/comments',
  ]) {
    assert.throws(
      () => assertAllowedGithubWitnessEndpoint(forbiddenUrl, 'github-issue-comment'),
      /WITNESS_ENDPOINT_/,
    );
  }

  await withTempDir('afp-slice3-m3-', async (tmp) => {
    const ledgerDir = join(tmp, 'paper-forward-witness');
    const lockFile = join(tmp, 'kis-witness.lock');
    const tradingDates = krxTradingDates('2026-01-02', '2026-12-30');
    const evalSeq = ['2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];

    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {},
    });

    const postedBodies: string[] = [];
    let witnessShouldFail = false;
    const mockGithubToken = 'ghp_TEST_WITNESS_SECRET_TOKEN_7744';

    const mockWitnessFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      assert.equal(
        urlStr,
        'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
      );
      const bodyStr = String(init?.body ?? '');
      // 민감정보(계좌번호·KIS 키/시크릿·GitHub 토큰)가 본문에 단 1글자도 포함되지 않음을 검증
      for (const secret of [
        TEST_FAKE_CREDS.key,
        TEST_FAKE_CREDS.secret,
        TEST_FAKE_CREDS.account,
        mockGithubToken,
      ]) {
        assert.equal(bodyStr.includes(secret), false);
      }
      if (witnessShouldFail) {
        return new Response(`GitHub Upstream Outage (${mockGithubToken})`, {
          status: 503,
        });
      }
      postedBodies.push(bodyStr);
      return new Response(
        JSON.stringify({
          id: 9000 + postedBodies.length,
          html_url: `https://github.com/krdn/gon-stock03/issues/517#issuecomment-${9000 + postedBodies.length}`,
          created_at: '2026-12-03T09:16:00Z',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    const deps = {
      resolveKisCredentials: async () => TEST_FAKE_CREDS,
      baseKisTransport: mockKis.baseTransport,
      baseWitnessFetch: mockWitnessFetch,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => '9a2322b2a7221c4936a0d72e7b455d2e0c9a7ab0',
    };

    const commonOpts = {
      ledgerDir,
      kisLockFile: lockFile,
      witnessMode: 'github-issue-comment' as const,
      witnessUrl: 'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
      witnessToken: mockGithubToken,
    };

    // (4-b) T_0(2026-12-03) 부트스트랩 + 외부 증인 즉시 게시 성공
    const boot = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'bootstrap',
        t0Date: evalSeq[0],
        configInput: MINI_TEST_CONFIG,
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[0]}T18:15:00+09:00`,
      },
    );
    assert.equal(boot.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.equal(boot.witnessStatus, 'external_anchored');
    assert.equal(postedBodies.length, 1);

    // 게시된 JSON 다이제스트가 정확히 허용된 8개 키만 포함하는지 검증
    const firstJsonMatch = /```json\n([\s\S]+)\n```/.exec(
      (JSON.parse(postedBodies[0]!) as { body: string }).body,
    );
    assert.ok(firstJsonMatch);
    const parsedPostedDigest = JSON.parse(firstJsonMatch[1]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsedPostedDigest).sort(), [
      'configFreezeSha256',
      'execDate',
      'gitCommitSha',
      'inputBarsSnapshotSha256',
      'nextIntentRecordSha256',
      'runId',
      'settlementRecordSha256',
      'stepIndex',
    ]);

    // (4-c) T_1(2026-12-04 18:15): 1차 외부 증인 HTTP 503 장애 -> 로컬 원장 보존(retry_deferred)
    //       -> 당일 19:30 보조 슬롯 재시도 시 KIS 호출 0건 · 잠금 0건으로 WITNESS_RETRY_ANCHORED 복구!
    witnessShouldFail = true;
    const t1Initial = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[1]}T18:15:00+09:00`,
      },
    );
    assert.equal(t1Initial.code, 'SETTLED_AND_SEALED');
    assert.equal(t1Initial.witnessStatus, 'retry_deferred');
    assert.equal(t1Initial.exitCode, 0);

    witnessShouldFail = false;
    const t1Retry1930 = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[1]}T19:30:00+09:00`,
      },
    );
    assert.equal(t1Retry1930.code, 'WITNESS_RETRY_ANCHORED');
    assert.equal(t1Retry1930.kisTotalHttpCalls, 0);
    assert.equal(t1Retry1930.lockAcquisitionCount, 0);
    assert.equal(t1Retry1930.witnessStatus, 'external_anchored');
    assert.equal(t1Retry1930.consecutiveWitnessMissing, 0);

    // witness-receipts.jsonl -> verifyWitnessReceiptsAgainstChain 통과 증명
    const receiptsAfterT1 = readForwardWitnessReceipts(ledgerDir);
    assert.equal(receiptsAfterT1.length, 2);
    const chainAfterT1 = verifyForwardPaperChain(ledgerDir);
    assert.equal(chainAfterT1.valid, true);
    const witnessAudit = verifyWitnessReceiptsAgainstChain({
      records: chainAfterT1.records,
      externalReceipts: receiptsAfterT1,
      corruptTailFiles: chainAfterT1.corruptTailFiles,
    });
    assert.equal(witnessAudit.valid, true);

    // 꼬리 INTENT 삭제 공격 시 verifyWitnessReceiptsAgainstChain가 즉시 탐지하는지 검증
    const truncatedRecordsProbe = chainAfterT1.records.filter(
      (r) => r.seq < receiptsAfterT1[1]!.intentSeq,
    );
    const tamperAudit = verifyWitnessReceiptsAgainstChain({
      records: truncatedRecordsProbe,
      externalReceipts: receiptsAfterT1,
    });
    assert.equal(tamperAudit.valid, false);
    assert.equal(tamperAudit.missingFromChainReceipts.length, 1);

    // (4-d) 3거래일 연속 외부 증인 장애(마감 T+1 08:30 초과) -> 1~2회 WITNESS_MISSING 유지 후 3회째 paused_witness_outage 전환
    witnessShouldFail = true;

    // 1회차 장애일(2026-12-07 18:15 봉인 -> 2026-12-08 08:30 마감 초과)
    const failDay1 = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[2]}T18:15:00+09:00`,
      },
    );
    assert.equal(failDay1.code, 'SETTLED_AND_SEALED');
    assert.equal(failDay1.witnessStatus, 'retry_deferred');

    // 2회차 장애일(2026-12-08 18:15): 직전일 마감 초과로 consecutive=1 기록 후 당일 정산 정상 진행
    const failDay2 = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[3]}T18:15:00+09:00`,
      },
    );
    assert.equal(failDay2.code, 'SETTLED_AND_SEALED');
    assert.equal(failDay2.consecutiveWitnessMissing, 1);
    assert.equal(failDay2.lifecycleStatus, 'active');

    // 3회차 장애일(2026-12-09 18:15): 직전일 마감 초과로 consecutive=2 기록 후 당일 정산 정상 진행
    const failDay3 = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[4]}T18:15:00+09:00`,
      },
    );
    assert.equal(failDay3.code, 'SETTLED_AND_SEALED');
    assert.equal(failDay3.consecutiveWitnessMissing, 2);
    assert.equal(failDay3.lifecycleStatus, 'active');

    // 다음 날(2026-12-10 18:15): 3번째 마감 초과 확정 -> consecutive=3 -> PAUSED_WITNESS_OUTAGE 전환(KIS 호출 0건!)
    const pausedDay4 = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'run',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[5]}T18:15:00+09:00`,
      },
    );
    assert.equal(pausedDay4.code, 'PAUSED_WITNESS_OUTAGE');
    assert.equal(pausedDay4.exitCode, 1);
    assert.equal(pausedDay4.consecutiveWitnessMissing, 3);
    assert.equal(pausedDay4.lifecycleStatus, 'paused_witness_outage');
    assert.equal(pausedDay4.kisTotalHttpCalls, 0);
    assert.equal(pausedDay4.lockAcquisitionCount, 0);

    // (4-e) 증인 채널 복구 후 명시적 --retry-witness 실행 시 미앵커 다이제스트 게시(lateReanchored=true)로 paused_witness_outage가 active로 정상 해제됨을 증명
    witnessShouldFail = false;
    const unpauseRes = await runAlphaForwardPaperDailyBatch(
      {
        ...commonOpts,
        mode: 'retry-witness',
      },
      {
        ...deps,
        nowKstFn: () => `${evalSeq[5]}T18:30:00+09:00`,
      },
    );
    assert.equal(unpauseRes.code, 'WITNESS_RETRY_ANCHORED');
    assert.equal(unpauseRes.witnessStatus, 'external_late_reanchored');
    assert.equal(unpauseRes.kisTotalHttpCalls, 0);
    assert.equal(unpauseRes.lockAcquisitionCount, 0);
    assert.equal(unpauseRes.consecutiveWitnessMissing, 0);
    assert.equal(unpauseRes.lifecycleStatus, 'active');
  });

  // createWitnessTransport 토큰 누락 에러 방어 확인
  assert.throws(
    () =>
      createWitnessTransport({
        mode: 'github-issue-comment',
        targetUrl: 'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
        authToken: '',
      }),
    /WITNESS_TOKEN_MISSING/,
  );
});

// ============================================================================
// 5. Slice 2 Nit [r2-n1] 회귀 테스트: 정기 리밸런싱일 + 분할 거래정지 exDate 중첩 시 재개 당일 시가 즉시 매도 체결
// ============================================================================

test('5. [r2-n1 회귀] 정기 리밸런싱 신호일(d5, stepIndex=5)과 1:50 액면분할 거래정지(volume=0, exDate=d5) 중첩 후 재개일(d6) 시가 매도 진입 시 하한가 오판 이월 없이 d6 시가에 즉시 전량 체결된다', async () => {
  const all2026 = krxTradingDates('2026-01-02', '2026-10-30');
  const warmup = all2026.slice(0, 140);
  const evalYmds = all2026.slice(140, 148); // d0..d7 (d5 = stepIndex 5 정기 리밸런싱일, d6 = 재개 체결일)
  const d0Iso = toIsoCalendarDate(evalYmds[0]!);
  const d5Ymd = evalYmds[5]!;
  const d5Iso = toIsoCalendarDate(d5Ymd);
  const d6Iso = toIsoCalendarDate(evalYmds[6]!);
  const usedDates = [...warmup, ...evalYmds];

  const buildSplitHaltRebalanceBundles = (
    maxYmd: string,
    splitResumedOnD6: boolean,
  ): Map<string, ForwardSymbolBarBundle> => {
    const d6Ymd = evalYmds[6]!;
    const out = new Map<string, ForwardSymbolBarBundle>();
    const defs: ReadonlyArray<{
      code: string;
      name: string;
      kind: 'stock' | 'etf';
      priceFn: (idx: number, ymd: string) => { rawClose: number; adjClose: number; halted: boolean };
    }> = [
      {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        priceFn: (idx, ymd) => {
          // d0에서는 최강 상승 추세로 Top 1 단독 편입 -> d5(정기 리밸런싱일)에 KRX 구주권 제출 매매거래정지(volume=0, exDate=d5)가 겹쳐
          // d5 주문서가 거래정지 종목(005930)을 목표 비중에서 제외(000660으로 교체) 봉인한 뒤, d6에 1:50 신주 변경상장으로 시가 거래 재개!
          const wave = idx % 2 === 0 ? 1.012 : 0.991;
          const preSplitPrice = Math.round(((50_000 + idx * 450) * wave) / 100) * 100;
          const isResumedPostSplit = splitResumedOnD6 && ymd >= d6Ymd;
          const rawClose = isResumedPostSplit
            ? Math.max(100, Math.round(preSplitPrice / 50))
            : preSplitPrice;
          const adjClose = splitResumedOnD6
            ? Math.max(100, Math.round(preSplitPrice / 50))
            : preSplitPrice;
          return {
            rawClose,
            adjClose,
            halted: ymd === d5Ymd,
          };
        },
      },
      {
        code: '000660',
        name: 'SK하이닉스',
        kind: 'stock',
        priceFn: (idx) => {
          const wave = idx % 2 === 0 ? 1.009 : 0.993;
          const p = Math.round((100_000 + idx * 420) * wave / 100) * 100;
          return { rawClose: p, adjClose: p, halted: false };
        },
      },
      {
        code: '069500',
        name: 'KODEX 200',
        kind: 'etf',
        priceFn: (idx) => {
          const wave = idx % 2 === 0 ? 1.006 : 0.996;
          const p = Math.round((32_000 + idx * 130) * wave / 10) * 10; // KOSPI bull gate 항상 true
          return { rawClose: p, adjClose: p, halted: false };
        },
      },
      {
        code: '360750',
        name: 'TIGER 미국S&P500',
        kind: 'etf',
        priceFn: (idx) => {
          const wave = idx % 2 === 0 ? 1.006 : 0.996;
          const p = Math.round((18_000 + idx * 90) * wave / 10) * 10;
          return { rawClose: p, adjClose: p, halted: false };
        },
      },
    ];

    for (const def of defs) {
      const rawBars: ResearchDailyBar[] = [];
      const adjustedBars: ResearchDailyBar[] = [];
      for (let i = 0; i < usedDates.length; i++) {
        const ymd = usedDates[i]!;
        if (ymd > maxYmd) break;
        const { rawClose, adjClose, halted } = def.priceFn(i, ymd);
        if (halted) {
          rawBars.push({
            date: ymd,
            open: 0,
            high: 0,
            low: 0,
            close: rawClose,
            volume: 0,
            tradingValue: 0,
          });
          adjustedBars.push({
            date: ymd,
            open: 0,
            high: 0,
            low: 0,
            close: adjClose,
            volume: 0,
            tradingValue: 0,
          });
        } else {
          const tv = 50_000_000_000;
          rawBars.push({
            date: ymd,
            open: rawClose,
            high: Math.round(rawClose * 1.01),
            low: Math.round(rawClose * 0.99),
            close: rawClose,
            volume: Math.max(1000, Math.round(tv / rawClose)),
            tradingValue: tv,
          });
          adjustedBars.push({
            date: ymd,
            open: adjClose,
            high: Math.round(adjClose * 1.01),
            low: Math.round(adjClose * 0.99),
            close: adjClose,
            volume: Math.max(1000, Math.round(tv / adjClose)),
            tradingValue: tv,
          });
        }
      }
      out.set(def.code, {
        code: def.code,
        name: def.name,
        instrumentKind: def.kind,
        rawBars,
        adjustedBars,
      });
    }
    return out;
  };

  const splitEventOnD5: CorporateActionEventRecord = {
    eventId: 'ca-r2n1-split-005930',
    code: '005930',
    eventType: 'split',
    announceDate: d0Iso,
    exDate: d5Iso,
    ratioNum: 1,
    ratioDen: 50,
    exBasePrice: null,
    prevCloseRef: null,
    cashAmount: null,
    sourceKind: 'kind',
    sourceUrl: 'https://kind.krx.co.kr/disclosure/r2n1',
    sourceDocSha256: 'e'.repeat(64),
    ruleVersion: 'krx-ca-v1',
    supersedesEventId: null,
    ledgerVersion: 1,
    recordedAt: `${d5Iso}T18:00:00.000Z`,
  };

  // 시나리오 A(d6 재개일에 exDate=d5 분할 이벤트 사후 등록 -> deferredHaltedEligibleEventIds) &
  // 시나리오 B(d5 정지 당일에 미리 등록) 모두 d6 재개 당일 시가에 1일 이월 없이 전량 매도 체결되어야 함!
  for (const curateOnD5Already of [false, true]) {
    await withTempDir(`afp-r2n1-${curateOnD5Already ? 'early' : 'deferred'}-`, async (tmp) => {
      const ledgerDir = join(tmp, 'ledger');
      const cfgTop1: AlphaForwardPaperConfigInput = {
        ...MINI_TEST_CONFIG,
        sleeveATopN: 1, // d0: 005930 단독 보유 -> d5: 000660으로 교체(005930 전량 청산 주문서 봉인!)
        exploratoryTopN: 1,
      };

      bootstrapForwardPaperRun({
        ledgerDir,
        runId: 'r2-n1-regression',
        startedDate: d0Iso,
        recordedAtIso: `${d0Iso}T18:15:00+09:00`,
        configInput: cfgTop1,
        initialSymbolsByCode: buildSplitHaltRebalanceBundles(evalYmds[0]!, false),
      });

      // d1..d5 진행
      for (let step = 1; step <= 5; step++) {
        const ymd = evalYmds[step]!;
        const iso = toIsoCalendarDate(ymd);
        const ca =
          curateOnD5Already && step >= 5 ? { verifiedEvents: [splitEventOnD5] } : undefined;
        const res = stepForwardPaperDay({
          ledgerDir,
          evalDate: iso,
          recordedAtIso: `${iso}T18:15:00+09:00`,
          symbolsByCode: buildSplitHaltRebalanceBundles(ymd, false),
          corporateActions: ca,
        });
        assert.equal(res.status, 'SETTLED_AND_SEALED');
        if (step === 5) {
          assert.equal(res.intentRecord?.payload.isRebalanceDay, true);
          // d5 주문서가 005930을 목표 비중에서 제외(청산)하고 000660만 목표 비중 1.0으로 봉인했는지 확인
          assert.equal(res.intentRecord?.payload.targets.sleeveA?.['005930'], undefined);
          assert.equal(res.intentRecord?.payload.targets.sleeveA?.['000660'], 1);
        }
      }

      // d6(분할 재개일): LIMIT_LOCKED_SELL_DEFERRED 지연 0건으로 d6 시가에 즉시 분할 반영 좌수 전량 매도 체결!
      const d6Res = stepForwardPaperDay({
        ledgerDir,
        evalDate: d6Iso,
        recordedAtIso: `${d6Iso}T18:15:00+09:00`,
        symbolsByCode: buildSplitHaltRebalanceBundles(evalYmds[6]!, true),
        corporateActions: { verifiedEvents: [splitEventOnD5] },
      });
      assert.equal(d6Res.status, 'SETTLED_AND_SEALED');
      const d6Settle = d6Res.settlementRecord!.payload as SettlementSealedPayload;

      const d6SamsungSells10bp = d6Settle.trades.filter(
        (t) =>
          t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' &&
          t.slippageBps === 10 &&
          t.code === '005930' &&
          t.side === 'sell',
      );
      assert.equal(
        d6SamsungSells10bp.length,
        1,
        `d6 재개 당일 시가에 005930 매도 체결 레코드가 생성되어야 합니다(curateOnD5=${String(curateOnD5Already)}).`,
      );
      assert.equal(
        d6SamsungSells10bp[0]!.deferReason,
        null,
        '하한가 오판 이월(LIMIT_LOCKED_SELL_DEFERRED)이 발생해서는 안 됩니다.',
      );
      assert.ok(
        d6SamsungSells10bp[0]!.qty > 20_000,
        `분할 반영된 좌수(×50) 전량이 체결되어야 합니다(qty=${d6SamsungSells10bp[0]!.qty}).`,
      );
      assert.equal(
        d6Settle.portfolios10bp.sleeve_a_b5a_top4_fixed2022.positions['005930'],
        undefined,
        'd6 정산 직후 005930 잔여 보유 수량이 0(완전 청산)이어야 합니다.',
      );
    });
  }
});

// ============================================================================
// 6. R2 수리 회귀 [S3-MJ1 · S3-m1 · S3-m2 · S3-m3]
// ============================================================================

test('6. [R2: S3-MJ1 · S3-m1 · S3-m2 · S3-m3] --now-kst CLI 즉시 거부, 평일 공휴일 다음 날 07:10 직전 KRX 거래일 복구, 시세 수집 중 08:00/08:30 마감 경과 실시간 재측정(MISSED_SEAL_HOLD 전환) 및 청크 단위 flock 양보 검증', async () => {
  // (6-a) [S3-MJ1] 운영 CLI --now-kst 플래그 완전 제거 검증
  assert.throws(
    () => parseAlphaForwardPaperDailyCliArgs(['--run', '--now-kst', '2026-12-10T18:20:00+09:00']),
    /알 수 없는 CLI 인자입니다: --now-kst/,
  );
  assert.throws(
    () => parseAlphaForwardPaperDailyCliArgs(['--bootstrap', '--t0', '2026-12-09', '--now-kst']),
    /알 수 없는 CLI 인자입니다: --now-kst/,
  );

  // (6-b) [S3-m1] 평일 공휴일(2026-05-05 화요일 어린이날) 다음 날 수요일(2026-05-06) 07:10 보조 슬롯 실행 시
  //       단순 전일(05-05 휴장일) 스킵이 아니라 직전 KRX 개장 거래일(2026-05-04 월요일) 미정산 복구 및 미게시 증인 재전송 수행!
  await withTempDir('afp-r2-s3m1-', async (tmp) => {
    const ledgerDir = join(tmp, 'ledger');
    const lockFile = join(tmp, 'kis.lock');
    const tradingDates = krxHistoricalTradingDates('2025-07-01', '2026-05-20');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {},
    });

    // T_0 = 2026-04-30(목) 부트스트랩 (다음 거래일 = 2026-05-04 월요일, 05-01 근로자의날 휴장)
    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-04-30',
        ledgerDir,
        kisLockFile: lockFile,
        configInput: MINI_TEST_CONFIG,
      },
      {
        nowKstFn: () => '2026-04-30T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(bootRes.code, 'BOOTSTRAPPED_AND_SEALED');

    // 2026-05-04(월) 저녁 장애 및 2026-05-05(화 어린이날 휴장) 경과 후,
    // 2026-05-06(수) 07:10 아침 슬롯에서 직전 거래일(2026-05-04) 정산 복구 + 1차 증인 장애 후 07:20 재전송 복구 검증!
    let failWitnessOnce = true;
    const customWitness: WitnessTransport = {
      mode: 'custom',
      async publish(payload) {
        if (failWitnessOnce) {
          failWitnessOnce = false;
          throw new Error('TEMPORARY_WITNESS_502');
        }
        return {
          witnessReceiptId: `ext-post-holiday-${payload.stepIndex}`,
          publishedAtIso: '2026-05-06T07:20:03+09:00',
          targetUrl: 'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
        };
      },
    };

    const wed0710Recover = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
      },
      {
        nowKstFn: () => '2026-05-06T07:10:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: customWitness,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(wed0710Recover.code, 'SETTLED_AND_SEALED');
    assert.equal(wed0710Recover.evalDate, '2026-05-04');
    assert.equal(wed0710Recover.witnessStatus, 'retry_deferred');

    // 같은 수요일 08:10(08:00..08:30 증인 전용 창)에도 직전 거래일(2026-05-04) 미게시 증인 다이제스트를 KIS 호출 0건으로 복구!
    const wed0810WitnessRetry = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
      },
      {
        nowKstFn: () => '2026-05-06T08:10:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: customWitness,
        kisSpacingMs: 0,
      },
    );
    assert.equal(wed0810WitnessRetry.code, 'WITNESS_RETRY_ANCHORED');
    assert.equal(wed0810WitnessRetry.evalDate, '2026-05-04');
    assert.equal(wed0810WitnessRetry.kisTotalHttpCalls, 0);
    assert.equal(wed0810WitnessRetry.witnessStatus, 'external_anchored');
  });

  // (6-c) [S3-m2 · S3-m3] 시세 수집 도중 08:00 KST 마감 경과 시 사후 주문서 봉인 생략(SETTLED_SEAL_SKIPPED_DEADLINE -> 익일 MISSED_SEAL_HOLD),
  //       08:30 KST 증인 마감 실시간 재측정, 및 청크 간 외부 프로세스의 동일 kis.lock 즉시 획득 증명
  await withTempDir('afp-r2-s3m2-m3-', async (tmp) => {
    const ledgerDir = join(tmp, 'ledger');
    const lockFile = join(tmp, 'kis-chunk.lock');
    const tradingDates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {},
    });

    // T_0 = 2026-12-08 18:15 부트스트랩
    await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-08',
        ledgerDir,
        kisLockFile: lockFile,
        configInput: MINI_TEST_CONFIG,
      },
      {
        nowKstFn: () => '2026-12-08T18:15:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );

    // T_1(2026-12-09) 저녁 미실행 후 2026-12-10 07:58 KST에 아침 복구 진입 ->
    // 4종목을 2종목씩 2청크(kisLockChunkSize=2)로 나누고, 청크 0 완료 직후(양보 구간):
    //   ① 외부 호출자가 동일 lockFile 커널 flock을 대기 없이 즉시 획득·해제할 수 있음을 검증(S3-m3)
    //   ② 시계가 08:04 KST(>= 08:00 봉인 마감)로 진행됨을 시뮬레이션(S3-m2)
    let simulatedClockIso = '2026-12-10T07:58:00+09:00';
    let interChunkProbeInode: number | null = null;

    const lateMorningRecover = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
      },
      {
        nowKstFn: () => simulatedClockIso,
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        kisLockChunkSize: 2, // 4종목 / 2 = 2청크
        kisLockChunkYieldMs: 0,
        onBetweenKisLockChunks: async (chunkIdx) => {
          if (chunkIdx === 0) {
            // 청크 0의 flock이 이미 해제된 상태이므로 외부 작업(prod:ctl 등)이 즉시 동일 잠금을 획득 가능해야 함!
            const externalHandle = await acquireExclusiveKisFlock({
              lockPath: lockFile,
              timeoutMs: 80,
            });
            interChunkProbeInode = externalHandle.ino;
            await externalHandle.release();
            // 수집 도중 08:00 KST 마감 경과 시뮬레이션
            simulatedClockIso = '2026-12-10T08:04:00+09:00';
          }
        },
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );

    assert.equal(lateMorningRecover.code, 'SETTLED_SEAL_SKIPPED_DEADLINE');
    assert.equal(lateMorningRecover.ok, true);
    assert.equal(lateMorningRecover.evalDate, '2026-12-09');
    assert.equal(lateMorningRecover.sealDeadlineExceeded, true);
    assert.equal(lateMorningRecover.recordedAtKstIso, '2026-12-10T08:04:00+09:00');
    assert.equal(lateMorningRecover.lockAcquisitionCount, 2);
    assert.equal(interChunkProbeInode, lateMorningRecover.lastLockedInode?.ino);

    // 체인에 2026-12-09 SETTLEMENT_SEALED는 실제 완료 시각(08:04:00)으로 기록되고, 2026-12-10 대상 사후 INTENT_SEALED는 위조되지 않아야 함!
    const chainAfterMorning = verifyForwardPaperChain(ledgerDir);
    assert.equal(chainAfterMorning.valid, true);
    const dec09Settle = chainAfterMorning.records.find(
      (r) =>
        r.recordType === 'SETTLEMENT_SEALED' &&
        (r.payload as SettlementSealedPayload).execDate === '2026-12-09',
    );
    assert.ok(dec09Settle);
    assert.equal(dec09Settle.recordedAtIso, '2026-12-10T08:04:00+09:00');
    assert.equal(
      chainAfterMorning.records.some(
        (r) =>
          r.recordType === 'INTENT_SEALED' &&
          (r.payload as { signalDate: string }).signalDate === '2026-12-09',
      ),
      false,
      '08:00 KST 경과 후에는 사후 INTENT_SEALED가 생성되어서는 안 됩니다.',
    );

    // 이어서 2026-12-10 18:15 KST 본 정산 시 사후 봉인이 없었으므로 MISSED_SEAL_HOLD(missedSealCount=1)로 투명 정산됨을 증명!
    // 또한 정산·봉인 기록 직후 증인 게시 시점에 익일 08:31 KST가 되어 있으면 실시간 시계 재검증으로 missing_expired 기록됨을 함께 확인
    const chainFilePath = join(ledgerDir, 'alpha-ab-v1-chain.jsonl');
    const dec10Evening = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
      },
      {
        nowKstFn: () => {
          const rawChain = existsSync(chainFilePath)
            ? readFileSync(chainFilePath, 'utf8')
            : '';
          return rawChain.includes('"execDate":"2026-12-10"')
            ? '2026-12-11T08:31:00+09:00'
            : '2026-12-10T18:15:00+09:00';
        },
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: {
          mode: 'custom',
          async publish() {
            throw new Error('08:30 마감 초과 시 외부 증인 publish가 호출되어서는 안 됩니다.');
          },
        },
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(dec10Evening.code, 'SETTLED_AND_SEALED');
    assert.equal(dec10Evening.witnessStatus, 'missing_expired');
    assert.equal(dec10Evening.consecutiveWitnessMissing, 1);

    const chainAfterDec10 = verifyForwardPaperChain(ledgerDir);
    assert.equal(chainAfterDec10.valid, true);
    assert.equal(chainAfterDec10.state?.missedSealCount, 1);
    assert.ok(
      chainAfterDec10.records.some((r) => r.recordType === 'MISSED_SEAL_HOLD'),
      '08:00 봉인 생략 다음 거래일에는 MISSED_SEAL_HOLD가 기록되어야 합니다.',
    );
  });
});

// ============================================================================
// 7. R2 수리 회귀 [S3-m4 · S3-m5 · S3-n1]
// ============================================================================

test('7. [R2: S3-m4 · S3-m5 · S3-n1] local-only 증인 vs 외부 증인·지연 재고정(lateReanchored) 뷰 구분, paper-forward/.writer.lock 동시 기록 차단(LEDGER_WRITER_BUSY) 및 무-.git 배포본 gitCommitSha 해석 검증', async () => {
  // (7-a) [S3-n1] .git 없는 배포 디렉터리에서 GON_GIT_COMMIT_SHA -> release-manifest.json -> .release-meta.json -> git -> unknown 우선순위 검증
  await withTempDir('afp-r2-s3n1-', async (tmp) => {
    const releaseDir = join(tmp, 'active-release');
    mkdirSync(releaseDir, { recursive: true });

    const envSha = '1111111111111111111111111111111111111111';
    const manifestSha = '2222222222222222222222222222222222222222';
    const prodCtlMetaSha = '3333333333333333333333333333333333333333';
    const gitFallbackSha = '4444444444444444444444444444444444444444';

    // 아무것도 없고 git도 실패하면 'unknown'
    assert.equal(
      resolveForwardGitCommitSha({
        env: {},
        releaseDirs: [releaseDir],
        runGitRevParse: () => null,
      }),
      'unknown',
    );

    // git 폴백
    assert.equal(
      resolveForwardGitCommitSha({
        env: {},
        releaseDirs: [releaseDir],
        runGitRevParse: () => gitFallbackSha.toUpperCase(),
      }),
      gitFallbackSha,
    );

    // prod-ctl.ts 호환 .release-meta.json 우선
    writeFileSync(
      join(releaseDir, '.release-meta.json'),
      JSON.stringify({ sha: prodCtlMetaSha }),
      'utf8',
    );
    assert.equal(
      resolveForwardGitCommitSha({
        env: {},
        releaseDirs: [releaseDir],
        runGitRevParse: () => gitFallbackSha,
      }),
      prodCtlMetaSha,
    );

    // release-manifest.json 우선
    writeFileSync(
      join(releaseDir, 'release-manifest.json'),
      JSON.stringify({ gitCommitSha: manifestSha }),
      'utf8',
    );
    assert.equal(
      resolveForwardGitCommitSha({
        env: {},
        releaseDirs: [releaseDir],
        runGitRevParse: () => gitFallbackSha,
      }),
      manifestSha,
    );

    // GON_GIT_COMMIT_SHA 환경변수 최우선
    assert.equal(
      resolveForwardGitCommitSha({
        env: { GON_GIT_COMMIT_SHA: envSha },
        releaseDirs: [releaseDir],
        runGitRevParse: () => gitFallbackSha,
      }),
      envSha,
    );
  });

  // (7-b) [S3-m4 & S3-m5] local-only vs 외부 증인 / lateReanchored 상태·대시보드 뷰 구분 및 .writer.lock 동시 기록 차단
  await withTempDir('afp-r2-s3m4-m5-', async (tmp) => {
    clearAlphaForwardPaperViewCache();
    const ledgerDir = join(tmp, 'paper-forward');
    const lockFile = join(tmp, 'kis.lock');
    const tradingDates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {},
    });

    // 1) local-only 부트스트랩 시 뷰에서 '로컬 전용 기록(외부 증인 미연결)'로 구분 표시되어야 함
    const localBoot = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-03',
        ledgerDir,
        kisLockFile: lockFile,
        configInput: MINI_TEST_CONFIG,
        witnessMode: 'local-only',
      },
      {
        nowKstFn: () => '2026-12-03T18:15:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );
    assert.equal(localBoot.witnessStatus, 'local_only');

    const localView = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(localView.initialized, true);
    assert.equal(localView.progress.latestWitnessStatus, 'local_only');
    assert.equal(
      localView.progress.latestWitnessStatusLabel,
      '로컬 전용 기록(외부 증인 미연결)',
    );
    assert.equal(localView.progress.latestWitnessLateReanchored, false);
    const localWitnessTimeline = localView.recentTimeline.find(
      (item) => item.recordType === 'WITNESS_ANCHORED',
    );
    assert.ok(localWitnessTimeline?.summary.includes('로컬 전용 기록(외부 증인 미연결'));

    // 2) [S3-m5] 별도 자식 프로세스가 paper-forward/.writer.lock에 배타 flock을 보유한 동안
    //    --run / --retry-witness / CLI recover-tail 실행 시 모두 KIS 호출 0건 · 원장 무변경 LEDGER_WRITER_BUSY로 안전 차단됨을 증명!
    const writerLockFile = join(ledgerDir, '.writer.lock');
    const writerHolderScript = `
      const { openSync, constants } = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const fd = openSync(process.argv[1], constants.O_CREAT | constants.O_RDONLY, 0o600);
      const r = spawnSync('/usr/bin/flock', ['-x', '-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
      if (r.status !== 0) process.exit(2);
      process.stdout.write('WRITER_LOCKED\\n');
      process.stdin.resume();
      process.stdin.on('data', () => process.exit(0));
    `;
    const writerChild = spawn(process.execPath, ['-e', writerHolderScript, writerLockFile], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      writerChild.stdout.setEncoding('utf8');
      writerChild.stdout.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.includes('WRITER_LOCKED')) resolveReady();
      });
      writerChild.once('error', rejectReady);
    });

    const digestWhileLocked = snapshotTreeDigest(ledgerDir);
    const kisCallsBeforeBusy = mockKis.requestsLog.length;
    try {
      const busyRun = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          kisLockFile: lockFile,
          witnessMode: 'local-only',
        },
        {
          nowKstFn: () => '2026-12-04T18:15:00+09:00',
          resolveKisCredentials: async () => TEST_FAKE_CREDS,
          baseKisTransport: mockKis.baseTransport,
          kisSpacingMs: 0,
        },
      );
      assert.equal(busyRun.code, 'LEDGER_WRITER_BUSY');
      assert.equal(busyRun.exitCode, 1);
      assert.equal(busyRun.kisTotalHttpCalls, 0);

      const busyWitness = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'retry-witness',
          ledgerDir,
          kisLockFile: lockFile,
          witnessMode: 'local-only',
        },
        {
          nowKstFn: () => '2026-12-04T19:30:00+09:00',
          resolveKisCredentials: async () => TEST_FAKE_CREDS,
          baseKisTransport: mockKis.baseTransport,
          kisSpacingMs: 0,
        },
      );
      assert.equal(busyWitness.code, 'LEDGER_WRITER_BUSY');
      assert.equal(busyWitness.exitCode, 1);

      assert.throws(
        () => runForwardPaperCli(['recover-tail', '--ledger-dir', ledgerDir, '--json'], () => {}),
        (err: unknown) =>
          err instanceof ForwardLedgerWriterBusyError && err.code === 'LEDGER_WRITER_BUSY',
      );
      assert.throws(
        () => acquireNonBlockingLedgerWriterFlockSync(ledgerDir),
        (err: unknown) => err instanceof ForwardLedgerWriterBusyError,
      );

      assert.equal(mockKis.requestsLog.length, kisCallsBeforeBusy);
      assert.equal(snapshotTreeDigest(ledgerDir), digestWhileLocked);
    } finally {
      writerChild.stdin.write('release\n');
      await new Promise<void>((r) => writerChild.once('exit', () => r()));
    }

    // 3) [S3-m4 심화] 외부 증인 3연속 마감 초과로 paused_witness_outage가 된 뒤:
    //    - local-only --retry-witness로는 절대 보류가 해제되지 않아야 함!
    //    - 실제 외부 증인(custom/GitHub)으로 마감 후 --retry-witness 성공 시에만 해제되며 lateReanchored=true가 영수증·원장·뷰에 투명 표기되어야 함!
    const failingExternalWitness: WitnessTransport = {
      mode: 'custom',
      async publish() {
        throw new Error('EXT_DOWN');
      },
    };
    for (const dayIso of ['2026-12-04', '2026-12-07', '2026-12-08']) {
      await runAlphaForwardPaperDailyBatch(
        { mode: 'run', ledgerDir, kisLockFile: lockFile },
        {
          nowKstFn: () => `${dayIso}T18:15:00+09:00`,
          resolveKisCredentials: async () => TEST_FAKE_CREDS,
          baseKisTransport: mockKis.baseTransport,
          witnessTransport: failingExternalWitness,
          kisSpacingMs: 0,
          minWarmupBars: 140,
          fullLookbackCalendarDays: 260,
        },
      );
    }
    const pausedRes = await runAlphaForwardPaperDailyBatch(
      { mode: 'run', ledgerDir, kisLockFile: lockFile },
      {
        nowKstFn: () => '2026-12-09T18:15:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: failingExternalWitness,
        kisSpacingMs: 0,
      },
    );
    assert.equal(pausedRes.code, 'PAUSED_WITNESS_OUTAGE');
    assert.equal(pausedRes.lifecycleStatus, 'paused_witness_outage');

    // local-only로 우회 해제 시도 -> 거부(PAUSED_WITNESS_OUTAGE 유지)
    const localBypassAttempt = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'retry-witness',
        ledgerDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
      },
      {
        nowKstFn: () => '2026-12-09T18:20:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
      },
    );
    assert.equal(localBypassAttempt.code, 'PAUSED_WITNESS_OUTAGE');
    assert.equal(localBypassAttempt.lifecycleStatus, 'paused_witness_outage');

    // 실제 외부 증인 게시 성공(마감 2026-12-09 08:30 이후인 18:25 재고정 -> lateReanchored: true)
    const lateExternalUnpause = await runAlphaForwardPaperDailyBatch(
      { mode: 'retry-witness', ledgerDir, kisLockFile: lockFile },
      {
        nowKstFn: () => '2026-12-09T18:25:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        witnessTransport: {
          mode: 'custom',
          async publish(payload) {
            return {
              witnessReceiptId: `gh-late-${payload.stepIndex}`,
              publishedAtIso: '2026-12-09T18:25:01+09:00',
              targetUrl: 'https://api.github.com/repos/krdn/gon-stock03/issues/517/comments',
            };
          },
        },
      },
    );
    assert.equal(lateExternalUnpause.code, 'WITNESS_RETRY_ANCHORED');
    assert.equal(lateExternalUnpause.witnessStatus, 'external_late_reanchored');
    assert.equal(lateExternalUnpause.lifecycleStatus, 'active');

    const receipts = readForwardWitnessReceipts(ledgerDir);
    const lastReceipt = receipts[receipts.length - 1]!;
    assert.equal(lastReceipt.witnessKind, 'external');
    assert.equal(lastReceipt.lateReanchored, true);

    const lateView = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(lateView.initialized, true);
    assert.equal(lateView.progress.latestWitnessStatus, 'external_late_reanchored');
    assert.equal(lateView.progress.latestWitnessLateReanchored, true);
    assert.equal(
      lateView.progress.latestWitnessStatusLabel,
      '외부 증인 지연 재고정(마감 초과)',
    );
    const lateTimeline = lateView.recentTimeline.find(
      (item) => item.recordType === 'WITNESS_ANCHORED',
    );
    assert.ok(lateTimeline?.summary.includes('마감 후 지연 재고정'));
  });
});

// ============================================================================
// 8. R2 수리 회귀 [S2-m1 · S2-n1]
// ============================================================================

test('8. [R2: S2-m1 · S2-n1] scripts/dev.ts 격리 개발 서버 GON_ALPHA_FORWARD_PAPER_DIR 기본 격리 주입·보호 경로 차단 및 readAlphaForwardPaperDashboardView (dev, ino, size, mtimeMs) 캐시 히트/무효화 검증', async () => {
  await withTempDir('afp-r2-s2m1-n1-', async (tmp) => {
    // (8-a) [S2-m1] dev:isolated 환경에서 GON_ALPHA_FORWARD_PAPER_DIR 미지정 시 <cwd>/.local/isolated-runtime/paper-forward 기본 주입
    const fakeHome = join(tmp, 'fake-home');
    mkdirSync(join(fakeHome, '.local', 'share', 'gon-stock03', 'data'), { recursive: true });

    const defaultPlan = prepareIsolatedDevEnvironment({
      env: { HOME: fakeHome },
      cwd: tmp,
      ensureDirectories: false,
    });
    assert.equal(
      defaultPlan.serverEnv.GON_ALPHA_FORWARD_PAPER_DIR,
      join(tmp, '.local', 'isolated-runtime', 'paper-forward'),
    );

    // 안전한 커스텀 격리 경로 명시 시 보존
    const customDir = join(tmp, 'custom-paper-forward');
    const customPlan = prepareIsolatedDevEnvironment({
      env: { HOME: fakeHome, GON_ALPHA_FORWARD_PAPER_DIR: customDir },
      cwd: tmp,
      ensureDirectories: false,
    });
    assert.equal(customPlan.serverEnv.GON_ALPHA_FORWARD_PAPER_DIR, customDir);

    // 보호된 라이브 운영 원장 하위 경로 지정 시 즉시 차단
    assert.throws(
      () =>
        prepareIsolatedDevEnvironment({
          env: {
            HOME: fakeHome,
            GON_ALPHA_FORWARD_PAPER_DIR: join(
              fakeHome,
              '.local',
              'share',
              'gon-stock03',
              'data',
              'paper-forward',
            ),
          },
          cwd: tmp,
          ensureDirectories: false,
        }),
      /보호된 운영 데이터·백업 경로.*GON_ALPHA_FORWARD_PAPER_DIR/,
    );

    // (8-b) [S2-n1] readAlphaForwardPaperDashboardView (dev, ino, size, mtimeMs) 경량 메모이제이션 히트 및 원장 변경 시 즉시 캐시 무효화 검증
    clearAlphaForwardPaperViewCache();
    const ledgerDir = join(tmp, 'cached-view-ledger');
    const lockFile = join(tmp, 'kis.lock');
    const tradingDates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: tradingDates,
      symbolConfigs: {},
    });

    await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-08',
        ledgerDir,
        kisLockFile: lockFile,
        configInput: MINI_TEST_CONFIG,
        witnessMode: 'local-only',
      },
      {
        nowKstFn: () => '2026-12-08T18:15:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );

    clearAlphaForwardPaperViewCache();
    const firstRead = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(firstRead.initialized, true);
    const statsAfterFirst = getAlphaForwardPaperViewCacheStats();
    assert.equal(statsAfterFirst.misses, 1);
    assert.equal(statsAfterFirst.hits, 0);
    assert.equal(firstRead.progress.settledTradingDays, 0);

    // 파일 불변 상태에서 반복 GET 폴링 시 동일 참조 캐시 히트
    const secondRead = readAlphaForwardPaperDashboardView(ledgerDir);
    const thirdRead = readAlphaForwardPaperDashboardView(ledgerDir);
    const statsAfterPolling = getAlphaForwardPaperViewCacheStats();
    assert.equal(statsAfterPolling.misses, 1);
    assert.equal(statsAfterPolling.hits, 2);
    assert.equal(secondRead, firstRead);
    assert.equal(thirdRead, firstRead);

    // T_1 정산으로 chain.jsonl 및 bar-snapshots.jsonl 갱신 시 즉시 캐시 미스(무효화) 및 최신 상태 반영
    await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
      },
      {
        nowKstFn: () => '2026-12-09T18:15:00+09:00',
        resolveKisCredentials: async () => TEST_FAKE_CREDS,
        baseKisTransport: mockKis.baseTransport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
      },
    );

    const readAfterStep = readAlphaForwardPaperDashboardView(ledgerDir);
    assert.equal(readAfterStep.initialized, true);
    const statsAfterStep = getAlphaForwardPaperViewCacheStats();
    assert.equal(statsAfterStep.misses, 2);
    assert.equal(statsAfterStep.hits, 2);
    assert.equal(readAfterStep.progress.settledTradingDays, 1);
    assert.notEqual(readAfterStep, firstRead);
  });
});

test('Slice 3 잔여 Nit 보강 (#435): R2-n1 dev:isolated 호스트 paper-forward 거부 및 R2-n2 정산 직후 증인 미기록 크래시 복구', async () => {
  const { FIXED_PROTECTED_LIVE_DIRS, resolveFixedProtectedLiveDirs } = await import('../server/backup.ts');
  const { assertNormalDevNotTargetingExternalProdDirs } = await import('../scripts/dev.ts');
  const { findUnanchoredLatestIntentDigest } = await import('../scripts/run-alpha-forward-paper-daily.ts');

  assert.ok(FIXED_PROTECTED_LIVE_DIRS.includes('/home/gon/.local/share/gon-stock03/paper-forward'));
  await withTempDir('r2-n1-isolated-', async (rootDir) => {
    const fakeHome = join(rootDir, 'fake-home');
    const hostPaperForward = join(fakeHome, '.local', 'share', 'gon-stock03', 'paper-forward');
    const xdgDataHome = join(rootDir, 'xdg-share');
    const xdgPaperForward = join(xdgDataHome, 'gon-stock03', 'paper-forward');
    const symlinkToHostFp = join(rootDir, 'symlink-paper-forward');
    mkdirSync(hostPaperForward, { recursive: true, mode: 0o700 });
    mkdirSync(xdgPaperForward, { recursive: true, mode: 0o700 });
    symlinkSync(hostPaperForward, symlinkToHostFp);

    const resolved = resolveFixedProtectedLiveDirs({ env: { HOME: fakeHome, XDG_DATA_HOME: xdgDataHome } });
    assert.ok(resolved.includes(hostPaperForward) && resolved.includes(xdgPaperForward));

    for (const forbiddenFp of [
      hostPaperForward, join(hostPaperForward, 'sub'), '~/.local/share/gon-stock03/paper-forward',
      '/home/gon/.local/share/gon-stock03/paper-forward', xdgPaperForward, symlinkToHostFp,
      join(fakeHome, '.local', 'share', 'gon-stock03'),
    ]) {
      assert.throws(
        () => prepareIsolatedDevEnvironment({ env: { HOME: fakeHome, XDG_DATA_HOME: xdgDataHome, GON_ALPHA_FORWARD_PAPER_DIR: forbiddenFp }, cwd: rootDir, ensureDirectories: false }),
        /격리 개발 모드에서는 보호된 운영 데이터·백업 경로/,
      );
    }
    assert.throws(
      () => assertNormalDevNotTargetingExternalProdDirs({ env: { HOME: fakeHome, STOCK_DATA_DIR: '~/.local/share/gon-stock03/paper-forward' }, cwd: rootDir }),
      /보호된 운영 데이터·백업 경로/,
    );
    const safeFp = join(rootDir, 'custom-isolated-fp');
    assert.equal(prepareIsolatedDevEnvironment({ env: { HOME: fakeHome, GON_ALPHA_FORWARD_PAPER_DIR: safeFp }, cwd: rootDir, ensureDirectories: false }).serverEnv.GON_ALPHA_FORWARD_PAPER_DIR, safeFp);
  });

  await withTempDir('r2-n2-crash-', async (rootDir) => {
    const ledgerDir = join(rootDir, 'paper-forward');
    const lockFile = join(rootDir, 'kis.lock');
    const mockKis = createDeterministicMockKisBaseTransport({
      tradingDatesYmd: krxHistoricalTradingDates('20240102', '20261215'),
      symbolConfigs: {},
    });
    const baseRunDeps = {
      resolveKisCredentials: async () => TEST_FAKE_CREDS,
      baseKisTransport: mockKis.baseTransport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
    };

    const boot = await runAlphaForwardPaperDailyBatch(
      { mode: 'bootstrap', t0Date: '2026-12-07', ledgerDir, kisLockFile: lockFile, configInput: MINI_TEST_CONFIG, witnessMode: 'local-only' },
      { ...baseRunDeps, nowKstFn: () => '2026-12-07T18:15:00+09:00' },
    );
    assert.equal(boot.code, 'BOOTSTRAPPED_AND_SEALED');

    // T_1 정산·봉인 직후 증인 기록 직전 크래시 + 익일 08:04(봉인 마감 초과) 정산으로 targetExecDate가 settledExecDates에 편입된 희소 창 재현
    await runAlphaForwardPaperDailyBatch(
      { mode: 'run', ledgerDir, kisLockFile: lockFile, witnessMode: 'disabled' },
      { ...baseRunDeps, nowKstFn: () => '2026-12-08T18:15:00+09:00' },
    );
    let morningClock = '2026-12-10T07:58:00+09:00';
    const morningSettleOnly = await runAlphaForwardPaperDailyBatch(
      { mode: 'run', ledgerDir, kisLockFile: lockFile, witnessMode: 'disabled' },
      {
        ...baseRunDeps,
        nowKstFn: () => morningClock,
        kisLockChunkSize: 2,
        onBetweenKisLockChunks: async (idx) => {
          if (idx === 0) morningClock = '2026-12-10T08:04:00+09:00';
        },
      },
    );
    assert.equal(morningSettleOnly.code, 'SETTLED_SEAL_SKIPPED_DEADLINE');

    const verifiedBefore = verifyForwardPaperChain(ledgerDir);
    assert.equal(verifiedBefore.state?.settledExecDates.has('2026-12-09'), true);
    const recovered = findUnanchoredLatestIntentDigest({
      records: verifiedBefore.records,
      state: verifiedBefore.state!,
      fallbackGitCommitSha: '9a2322b2a7221c4936a0d72e7b455d2e0c9a7ab0',
      savedPending: null,
      forbiddenSecrets: [],
      desiredWitnessKind: 'local_only',
      allowReanchorMissing: false,
    });
    assert.ok(recovered !== null && recovered.intentRecord.payload.targetExecDate === '2026-12-09');

    const recoveredRun = await runAlphaForwardPaperDailyBatch(
      { mode: 'run', ledgerDir, kisLockFile: lockFile, witnessMode: 'local-only' },
      { ...baseRunDeps, nowKstFn: () => '2026-12-10T08:10:00+09:00' },
    );
    assert.equal(recoveredRun.code, 'WITNESS_RETRY_ANCHORED');
    assert.equal(recoveredRun.kisTotalHttpCalls, 0);
    assert.equal(
      verifyForwardPaperChain(ledgerDir).state?.witnessByIntentSeq.get(recovered.intentRecord.seq)?.status,
      'local_only',
    );
  });
});
