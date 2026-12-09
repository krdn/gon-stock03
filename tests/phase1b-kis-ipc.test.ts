import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  KisClient,
  KisFailure,
  KisNotSent,
  MAX_RATE_LIMIT_COOLDOWN_MS,
} from '../server/kis.ts';
import {
  computeKisIpcNamespace,
  computeKisTokenHash,
  DEFAULT_KIS_IPC_BUSY_RETRY_MS,
  DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS,
  KIS_IPC_PUBLISH_ID_PATTERN,
  KIS_IPC_TOKEN_COOLDOWN_MS,
  KisIpcCoordinator,
  KisIpcLockHeldTimeoutError,
  KisIpcLowPriorityRejectedError,
  KisIpcUnavailableError,
  POLICY_MAX_EXTRA_SPACING_MS,
  POLICY_MAX_TOKEN_LOCK_LEASE_MS,
  readHostBootId,
  readHostMonotonicMs,
  resolveKisIpcConfig,
} from '../server/kis-ipc.ts';
import { defaultIsProcessAlive, resolveHostStateDir } from '../server/account-lease.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker } from '../server/paper.ts';
import { Store } from '../server/store.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const CANARY_CREDS = {
  key: 'AK_CANARY_998877_APPKEY_SECRET',
  secret: 'AS_CANARY_112233_APPSECRET_VAL',
  account: '50998877',
  product: '01',
} as const;

const SAMPLE_QUOTE_RESPONSE = {
  rt_cd: '0',
  msg_cd: 'MCA00000',
  msg1: '정상처리 되었습니다.',
  output: {
    stck_prpr: '71200',
    prdy_ctrt: '1.42',
    stck_mxpr: '92500',
    stck_llam: '49900',
    aspr_unit: '100',
    temp_stop_yn: 'N',
    acml_vol: '1234567',
    bstp_kor_isnm: '전기전자',
    sltr_yn: 'N',
    stck_shrn_iscd: '005930',
  },
};

const SAMPLE_BARS_RESPONSE = {
  rt_cd: '0',
  output2: [
    { stck_bsop_date: '20261203', stck_clpr: '70500' },
    { stck_bsop_date: '20261204', stck_clpr: '71200' },
  ],
};

function createIsolatedIpcDir(prefix = 'kis-ipc-test-'): {
  rootDir: string;
  ipcDir: string;
  cleanup: () => void;
} {
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(rootDir, 0o700);
  const ipcDir = join(rootDir, 'kis-ipc');
  return {
    rootDir,
    ipcDir,
    cleanup: () => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

async function startLocalMockKisServer(
  handler: (req: IncomingMessage, bodyText: string, res: ServerResponse) => Promise<void> | void,
): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyText = Buffer.concat(chunks).toString('utf8');
    await handler(req, bodyText, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

async function withCapturedConsole<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.error = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

test('1. 2개 OS child process 동시 기동: 빈 캐시에서 동시 quote 호출 시 mock /oauth2/tokenP는 정확히 1회만 호출되고 양 프로세스 모두 정상 응답 후 종료한다', async () => {
  const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-two-proc-');
  let tokenPCalls = 0;
  let quoteCalls = 0;
  const observedAuthHeaders: string[] = [];

  const mockServer = await startLocalMockKisServer(async (req, _body, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/oauth2/tokenP') {
      tokenPCalls += 1;
      // 두 자식 프로세스가 동시에 토큰 락 경합에 진입하도록 짧은 지연 부여
      await new Promise((r) => setTimeout(r, 90));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: `shared-ipc-tok-${tokenPCalls}`, expires_in: 3600 }));
      return;
    }
    if (url.pathname === '/uapi/domestic-stock/v1/quotations/inquire-price') {
      quoteCalls += 1;
      observedAuthHeaders.push(String(req.headers.authorization ?? ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
      return;
    }
    res.writeHead(404).end();
  });

  const workerScriptPath = join(rootDir, 'child-worker.mts');
  writeFileSync(
    workerScriptPath,
    `
import { KisClient } from ${JSON.stringify(join(REPO_ROOT, 'server', 'kis.ts'))};

async function waitForReleaseSignal(): Promise<void> {
  await new Promise<void>((resolveGo) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolveGo());
    process.stdin.once('end', () => resolveGo());
  });
}

async function run() {
  const baseOrigin = process.env.MOCK_KIS_ORIGIN!;
  // 2-vCPU 공유 CI 러너에서 양쪽 child의 tsx 트랜스파일·초기 SQLite WAL/DDL 경합에 따른
  // 비결정적 부트스트랩 지연을 배제하기 위해, 클라이언트 생성 완료(READY) 배리어 동기화 및
  // 테스트 하네스 한정 busyRetryBudgetMs(1,200ms)를 부여한다(프로덕션 기본값 600ms 불변).
  const client = new KisClient(
    {
      key: process.env.KIS_APP_KEY!,
      secret: process.env.KIS_APP_SECRET!,
      account: process.env.KIS_CANO!,
      product: process.env.KIS_ACNT_PRDT_CD!,
    },
    fetch,
    40,
    baseOrigin,
    undefined,
    { ipc: { busyRetryBudgetMs: 1_200 } },
  );
  try {
    process.stdout.write('READY\\n');
    await waitForReleaseSignal();
    const q = await client.quote('005930', true);
    process.stdout.write(JSON.stringify({ ok: true, price: q.price, code: q.code }) + '\\n');
  } finally {
    client.close();
  }
}

run().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\\n');
  process.exitCode = 1;
});
`,
    { mode: 0o600 },
  );

  const children: ReturnType<typeof spawn>[] = [];
  const spawnQuoteWorker = () => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      GON_STOCK_KIS_IPC_DIR: ipcDir,
      MOCK_KIS_ORIGIN: mockServer.origin,
      KIS_APP_KEY: CANARY_CREDS.key,
      KIS_APP_SECRET: CANARY_CREDS.secret,
      KIS_CANO: CANARY_CREDS.account,
      KIS_ACNT_PRDT_CD: CANARY_CREDS.product,
    };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.PLAYWRIGHT_TEST;

    const child = spawn(process.execPath, ['--import', 'tsx', workerScriptPath], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);

    let stdout = '';
    let stderr = '';
    let readySettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const readyTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(`child READY 대기 타임아웃(stdout=${stdout}, stderr=${stderr})`));
      }
    }, 10_000);

    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveChild, rejectChild) => {
        child.stdout?.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
          if (!readySettled && stdout.split(/\r?\n/).includes('READY')) {
            readySettled = true;
            clearTimeout(readyTimer);
            resolveReady();
          }
        });
        child.stderr?.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.once('error', (err) => {
          clearTimeout(readyTimer);
          if (!readySettled) {
            readySettled = true;
            rejectReady(err);
          }
          rejectChild(err);
        });
        child.once('close', (code) => {
          clearTimeout(readyTimer);
          if (!readySettled) {
            readySettled = true;
            rejectReady(
              new Error(`child가 READY 신호 전 조기 종료됨(code=${String(code)}, stderr=${stderr.trim()})`),
            );
          }
          const jsonLine =
            stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line.startsWith('{')) ?? stdout.trim();
          resolveChild({ code, stdout: jsonLine, stderr: stderr.trim() });
        });
      },
    );

    return {
      ready,
      release: () => {
        child.stdin?.end('GO\n');
      },
      done,
    };
  };

  try {
    const workerA = spawnQuoteWorker();
    const workerB = spawnQuoteWorker();
    await Promise.all([workerA.ready, workerB.ready]);
    workerA.release();
    workerB.release();
    const [resA, resB] = await Promise.all([workerA.done, workerB.done]);
    assert.equal(resA.code, 0, `child A 비정상 종료: ${resA.stderr}`);
    assert.equal(resB.code, 0, `child B 비정상 종료: ${resB.stderr}`);
    assert.deepEqual(JSON.parse(resA.stdout), { ok: true, price: 71200, code: '005930' });
    assert.deepEqual(JSON.parse(resB.stdout), { ok: true, price: 71200, code: '005930' });
    assert.equal(tokenPCalls, 1, `2-프로세스 동시 기동 시 /oauth2/tokenP는 정확히 1회만 호출되어야 합니다(실측: ${tokenPCalls})`);
    assert.equal(quoteCalls, 2);
    assert.deepEqual(observedAuthHeaders, [
      'Bearer shared-ipc-tok-1',
      'Bearer shared-ipc-tok-1',
    ]);
  } finally {
    for (const c of children) {
      if (c.exitCode === null && !c.killed) {
        c.kill('SIGKILL');
      }
    }
    await mockServer.close();
    cleanup();
  }
});

test('2. 권한·원자성·단조 시각 정합: 디렉터리 0700, 토큰 파일 0600, SQLite DB 0600, 임시 파일 잔류 0개, 26시간 TTL 상한 및 벽시계 점프 내성을 만족한다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-perms-');
  let wallMs = 1_700_000_000_000;
  let monoA = 10_000;
  let monoB = 50_000;
  let tokenCalls = 0;

  const clientA = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenCalls += 1;
        // 비정상 과대 TTL(999,999초 > 26시간) 반환 시 26시간 상한 클램프 검증
        return Response.json({ access_token: 'tok-atomic-1', expires_in: 999_999 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    { ipcDir, monotonicNow: () => monoA, ipc: { wallNow: () => wallMs } },
  );

  const clientB = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenCalls += 1;
        return Response.json({ access_token: 'unexpected-tok-2', expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    { ipcDir, monotonicNow: () => monoB, ipc: { wallNow: () => wallMs } },
  );

  try {
    await clientA.quote('005930', true);
    assert.equal(tokenCalls, 1);

    const dirStat = lstatSync(ipcDir);
    assert.equal(dirStat.mode & 0o777, 0o700, 'IPC 디렉터리 권한은 정확히 0700이어야 합니다.');

    const entries = readdirSync(ipcDir);
    assert.equal(
      entries.filter((name) => name.endsWith('.tmp')).length,
      0,
      `쓰기 후 임시 파일(.tmp) 잔류가 없어야 합니다: ${entries.join(', ')}`,
    );

    const ns = computeKisIpcNamespace('paper', 'https://openapivts.koreainvestment.com:29443', CANARY_CREDS.key);
    const v1Files = readdirSync(ipcDir).filter((name) =>
      new RegExp(`^token-${ns}-v1-[0-9a-f]{16}\\.json$`).test(name),
    );
    assert.equal(v1Files.length, 1, `고유 publishId가 부여된 v1 토큰 파일이 정확히 1개여야 합니다: ${entries.join(', ')}`);
    const tokenFile = join(ipcDir, v1Files[0]!);
    const dbFile = join(ipcDir, 'kis-ipc.sqlite');
    assert.equal(lstatSync(tokenFile).mode & 0o777, 0o600, '토큰 캐시 파일 권한은 0600이어야 합니다.');
    assert.equal(lstatSync(dbFile).mode & 0o777, 0o600, 'SQLite DB 본체 권한은 0600이어야 합니다.');
    for (const sidecar of [`${dbFile}-wal`, `${dbFile}-shm`]) {
      if (existsSync(sidecar)) {
        assert.equal(lstatSync(sidecar).mode & 0o777, 0o600, `사이드카(${sidecar}) 권한은 0600이어야 합니다.`);
      }
    }

    // Client B가 공유 토큰 파일을 읽어 로컬 단조 시각으로 고정(0 HTTP)
    const acqB1 = await clientB.ensureToken();
    assert.equal(acqB1.source, 'cache');
    assert.equal(acqB1.httpCost, 0);
    assert.equal(acqB1.token, 'tok-atomic-1');

    // 벽시계가 +72시간 미래로 점프해도 단조 시각(monoB)이 그대로면 내부 토큰은 만료되지 않아야 함
    wallMs += 72 * 3_600_000;
    const acqB2 = await clientB.ensureToken();
    assert.equal(acqB2.source, 'cache');
    assert.equal(acqB2.httpCost, 0);
    assert.equal(tokenCalls, 1);

    // 반대로 단조 시각이 26시간 상한 이상 경과하면 정확히 만료 판정되어야 함(과대 999,999초 클램프 검증)
    monoB += 26 * 3_600_000 + 1;
    assert.equal(clientB.connection().authentication.phase, 'expired');
  } finally {
    clientA.close();
    clientB.close();
    cleanup();
  }
});

test('3. 보안 거부 & 폴백: 디렉터리·토큰 파일·DB 본체·-wal·-shm symlink 거부, 0644/0660 권한 초과 거부, 손상 JSON 거부 및 민감값 노출 0 검증', async () => {
  const canaryToken = 'TOK_CANARY_CORRUPT_probe_778899';

  // 3-a) 토큰 캐시 파일: symlink / 0644 / 0660 / 손상 JSON -> 기존 파일 삭제 없이 인메모리 폴백 + 민감값 무노출
  for (const modeCase of ['symlink', 'mode_0644', 'mode_0660', 'corrupt_json'] as const) {
    const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir(`kis-ipc-sec-tok-${modeCase}-`);
    mkdirSync(ipcDir, { mode: 0o700 });
    chmodSync(ipcDir, 0o700);
    const ns = computeKisIpcNamespace('paper', 'https://openapivts.koreainvestment.com:29443', CANARY_CREDS.key);
    const seed = new KisIpcCoordinator({
      ipcDir,
      baseOrigin: 'https://openapivts.koreainvestment.com:29443',
      appKey: CANARY_CREDS.key,
    });
    assert.equal(seed.writeSharedTokenCache(canaryToken, 3600), true);
    const tokenPath = seed.committedTokenFilePath()!;
    assert.ok(tokenPath);
    seed.close();
    rmSync(tokenPath, { force: true });

    const externalTarget = join(rootDir, 'victim-token.json');
    writeFileSync(
      externalTarget,
      JSON.stringify({
        version: 1,
        namespace: ns,
        token: canaryToken,
        tokenHash: computeKisTokenHash(canaryToken),
        issuedAtMs: Date.now(),
        expiresAtMs: Date.now() + 3_600_000,
      }),
      { mode: 0o600 },
    );

    if (modeCase === 'symlink') {
      symlinkSync(externalTarget, tokenPath);
    } else if (modeCase === 'mode_0644') {
      writeFileSync(tokenPath, readFileSync(externalTarget), { mode: 0o644 });
      chmodSync(tokenPath, 0o644);
    } else if (modeCase === 'mode_0660') {
      writeFileSync(tokenPath, readFileSync(externalTarget), { mode: 0o660 });
      chmodSync(tokenPath, 0o660);
    } else {
      writeFileSync(tokenPath, `{"token":"${canaryToken}", broken_json`, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);
    }

    let issuedCount = 0;
    const client = new KisClient(
      CANARY_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          issuedCount += 1;
          return Response.json({ access_token: 'fallback-mem-tok', expires_in: 3600 });
        }
        return Response.json(SAMPLE_QUOTE_RESPONSE);
      },
      0,
      undefined,
      undefined,
      { ipcDir },
    );

    try {
      const { result, logs } = await withCapturedConsole(() => client.quote('005930', true));
      assert.equal(result.price, 71200);
      assert.equal(issuedCount, 1, `[${modeCase}] 위반 토큰 캐시는 거부하고 인메모리 발급으로 폴백해야 합니다.`);
      assert.equal(existsSync(lstatSync(tokenPath) ? tokenPath : tokenPath), true);
      if (modeCase === 'symlink') {
        assert.equal(lstatSync(tokenPath).isSymbolicLink(), true, '기존 심볼릭 링크를 무단 삭제·교체하면 안 됩니다.');
      }
      assert.ok(logs.length >= 1, `[${modeCase}] 안전 경고 로그가 남아야 합니다.`);
      for (const line of logs) {
        assert.equal(line.includes(canaryToken), false);
        assert.equal(line.includes(CANARY_CREDS.key), false);
        assert.equal(line.includes(CANARY_CREDS.secret), false);
      }
    } finally {
      client.close();
      cleanup();
    }
  }

  // 3-b) 디렉터리·DB 본체·-wal·-shm symlink 및 DB 0644/0660 권한 초과 시 P2/P3는 Fail-Closed(KisNotSent), P0는 로컬 폴백 성공
  for (const dbViolation of [
    'dir_symlink',
    'dir_0755',
    'db_symlink',
    'wal_symlink',
    'shm_symlink',
    'db_0644',
    'db_0660',
  ] as const) {
    const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir(`kis-ipc-sec-db-${dbViolation}-`);
    const victimFile = join(rootDir, 'victim.dat');
    writeFileSync(victimFile, 'secret-victim', { mode: 0o600 });

    let targetIpcDir = ipcDir;
    if (dbViolation === 'dir_symlink') {
      const realSub = join(rootDir, 'real-dir');
      mkdirSync(realSub, { mode: 0o700 });
      targetIpcDir = join(rootDir, 'sym-ipc-dir');
      symlinkSync(realSub, targetIpcDir);
    } else {
      mkdirSync(ipcDir, { mode: 0o700 });
      chmodSync(ipcDir, 0o700);
      const dbPath = join(ipcDir, 'kis-ipc.sqlite');
      if (dbViolation === 'dir_0755') {
        chmodSync(ipcDir, 0o755);
      } else if (dbViolation === 'db_symlink') {
        symlinkSync(victimFile, dbPath);
      } else if (dbViolation === 'wal_symlink') {
        symlinkSync(victimFile, `${dbPath}-wal`);
      } else if (dbViolation === 'shm_symlink') {
        symlinkSync(victimFile, `${dbPath}-shm`);
      } else if (dbViolation === 'db_0644') {
        const seed = new DatabaseSync(dbPath);
        seed.close();
        chmodSync(dbPath, 0o644);
      } else if (dbViolation === 'db_0660') {
        const seed = new DatabaseSync(dbPath);
        seed.close();
        chmodSync(dbPath, 0o660);
      }
    }

    const client = new KisClient(
      CANARY_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          return Response.json({ access_token: 'p0-emergency-tok', expires_in: 3600 });
        }
        if (String(url).includes('/order-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: { ODNO: '9001', KRX_FWDG_ORD_ORGNO: '00950' } });
        }
        return Response.json(SAMPLE_QUOTE_RESPONSE);
      },
      0,
      undefined,
      undefined,
      { ipcDir: targetIpcDir },
    );

    try {
      const { logs } = await withCapturedConsole(async () => {
        await assert.rejects(
          client.quote('005930', true),
          KisNotSent,
          `[${dbViolation}] 보안 위반 시 P2 조회는 KisNotSent로 Fail-Closed 차단되어야 합니다.`,
        );
        await client.cancelAll('1001', '00950', () => {}, { priority: 'P0' });
      });

      for (const line of logs) {
        assert.equal(line.includes(CANARY_CREDS.key), false);
        assert.equal(line.includes(CANARY_CREDS.secret), false);
        assert.equal(line.includes('p0-emergency-tok'), false);
      }
    } finally {
      client.close();
      cleanup();
    }
  }
});

test('4. 민감정보 무노출: appKey·appSecret·access_token·계좌번호 원문이 파일명·SQLite 바이트·오류·로그에 0회 포함된다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-redaction-');
  const canaryAccessToken = 'ACCESS_TOKEN_CANARY_ULTRA_SECRET_887766';
  const forbiddenLiterals = [
    CANARY_CREDS.key,
    CANARY_CREDS.secret,
    CANARY_CREDS.account,
    canaryAccessToken,
  ];

  let step = 0;
  const client = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: canaryAccessToken, expires_in: 3600 });
      }
      step += 1;
      if (step === 1) {
        return Response.json(
          {
            rt_cd: '1',
            msg_cd: 'EGW00201',
            msg1: `초당 거래건수 초과 key=${CANARY_CREDS.key} secret=${CANARY_CREDS.secret} token=${canaryAccessToken}`,
          },
          { status: 500 },
        );
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipcDir, retryBackoffMinMs: 0, retryBackoffMaxMs: 0, rateLimitCooldownMs: 100 },
  );

  try {
    const { logs } = await withCapturedConsole(async () => {
      const q = await client.quote('005930', true);
      assert.equal(q.price, 71200);
    });

    const files = readdirSync(ipcDir);
    assert.ok(files.length >= 2);
    for (const fileName of files) {
      for (const secret of forbiddenLiterals) {
        assert.equal(
          fileName.includes(secret),
          false,
          `디렉터리 파일명(${fileName})에 민감정보가 포함되면 안 됩니다.`,
        );
      }
    }

    for (const sqliteFile of ['kis-ipc.sqlite', 'kis-ipc.sqlite-wal', 'kis-ipc.sqlite-shm']) {
      const full = join(ipcDir, sqliteFile);
      if (!existsSync(full)) continue;
      const rawBytes = readFileSync(full).toString('latin1');
      const utf8Text = readFileSync(full).toString('utf8');
      for (const secret of forbiddenLiterals) {
        assert.equal(
          rawBytes.includes(secret) || utf8Text.includes(secret),
          false,
          `SQLite 파일(${sqliteFile}) 바이트에 민감정보가 포함되면 안 됩니다.`,
        );
      }
    }

    // 토큰 JSON 파일에도 appKey·appSecret·계좌번호는 절대 없어야 함
    const tokenJsonFile = files.find((f) => f.startsWith('token-') && f.endsWith('.json'))!;
    const tokenJsonText = readFileSync(join(ipcDir, tokenJsonFile), 'utf8');
    assert.equal(tokenJsonText.includes(CANARY_CREDS.key), false);
    assert.equal(tokenJsonText.includes(CANARY_CREDS.secret), false);
    assert.equal(tokenJsonText.includes(CANARY_CREDS.account), false);

    for (const line of logs) {
      for (const secret of forbiddenLiterals) {
        assert.equal(line.includes(secret), false, `로그에 민감정보가 노출되었습니다: ${line}`);
      }
    }
  } finally {
    client.close();
    cleanup();
  }
});
test('5. 무효 토큰 CAS: 구 토큰 T1 무효화 요청 시 타 프로세스가 이미 커밋한 T2는 보존·재사용하고, T1 그대로면 정상 무효화 후 T3를 재발급한다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-cas-');
  let wallMs = 1_700_100_000_000;
  let monoMs = 1_000;
  let tokenIssuedSeq = 0;

  const makeClient = (onQuote: (bearer: string) => Response) =>
    new KisClient(
      CANARY_CREDS,
      async (url, init) => {
        if (String(url).endsWith('/tokenP')) {
          tokenIssuedSeq += 1;
          return Response.json({ access_token: `T${tokenIssuedSeq}`, expires_in: 3600 });
        }
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        return onQuote(auth);
      },
      0,
      undefined,
      () => wallMs,
      { ipcDir, monotonicNow: () => monoMs, ipc: { wallNow: () => wallMs } },
    );

  const clientA = makeClient((auth) => {
    if (auth === 'Bearer T1') {
      return new Response('', { status: 401 });
    }
    return Response.json(SAMPLE_QUOTE_RESPONSE);
  });
  const clientB = makeClient(() => Response.json(SAMPLE_QUOTE_RESPONSE));

  try {
    // 1) Client A가 T1 발급
    const initA = await clientA.ensureToken();
    assert.equal(initA.token, 'T1');
    assert.equal(tokenIssuedSeq, 1);

    // 61초 경과 후 타 프로세스(Client B)가 새 토큰 T2를 공유 캐시에 이미 커밋한 상황 연출
    wallMs += 61_000;
    monoMs += 61_000;
    const coordPeer = new KisIpcCoordinator({
      ipcDir,
      baseOrigin: 'https://openapivts.koreainvestment.com:29443',
      appKey: CANARY_CREDS.key,
      wallNow: () => wallMs,
      monotonicNow: () => monoMs,
    });
    tokenIssuedSeq = 2;
    assert.equal(coordPeer.writeSharedTokenCache('T2', 3600, wallMs), true);
    coordPeer.close();

    // 2) Client A는 여전히 메모리에 T1을 들고 quote 호출 -> 401 수신 -> CAS 무효화 시도
    //    디스크에는 이미 T2(해시 불일치)가 있으므로 T2를 삭제하지 않고 tokenP 추가 호출(0회) 없이 T2로 재조회 성공해야 함!
    const qWithT2 = await clientA.quote('005930', true);
    assert.equal(qWithT2.price, 71200);
    assert.equal(tokenIssuedSeq, 2, '타 프로세스가 커밋한 T2가 있으면 추가 tokenP 발급이 0회여야 합니다.');

    const checkB = await clientB.ensureToken();
    assert.equal(checkB.token, 'T2');

    // 3) 이번에는 디스크에 T2 그대로 있는 상태에서 T2가 401 만료되면 정상 CAS 무효화 후 T3를 재발급해야 함
    wallMs += 61_000;
    monoMs += 61_000;
    const clientC = makeClient((auth) => {
      if (auth === 'Bearer T2') {
        return new Response('', { status: 401 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    });
    try {
      await clientC.ensureToken(); // T2 캐시 적중
      const qAfterReissue = await clientC.quote('005930', true);
      assert.equal(qAfterReissue.price, 71200);
      assert.equal(tokenIssuedSeq, 3, '디스크 토큰 해시가 일치하면 정상 무효화 후 T3가 재발급되어야 합니다.');
      assert.equal((await clientB.quote('005930', true)).price, 71200);
    } finally {
      clientC.close();
    }
  } finally {
    clientA.close();
    clientB.close();
    cleanup();
  }
});

test('6. stale 토큰 락 회수 & 호출자 AbortSignal 격리: 만료 TTL 락 및 사망 PID 락을 즉시 회수하고 P3 개별 취소는 P0 공유 발급을 중단시키지 않는다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-stale-lock-');
  let wallMs = 1_700_200_000_000;
  let monoMs = 5_000;
  let tokenPosts = 0;

  // defaultIsProcessAlive 기본 계약 확인(현재 PID = true, 존재하지 않는 음수/0 = false)
  assert.equal(defaultIsProcessAlive(process.pid), true);
  assert.equal(defaultIsProcessAlive(-1), false);

  const ns = computeKisIpcNamespace('paper', 'https://openapivts.koreainvestment.com:29443', CANARY_CREDS.key);

  // 시드 준비용 코디네이터
  const seedCoord = new KisIpcCoordinator({
    ipcDir,
    baseOrigin: 'https://openapivts.koreainvestment.com:29443',
    appKey: CANARY_CREDS.key,
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });
  await seedCoord.admitPacingRequest('P0', 0).then((t) => t.release());
  seedCoord.close();

  // 6-a) 만료된 임대 TTL(lease_expires_at_ms <= now) 락 삽입 -> 살아있는 PID여도 즉시 회수
  const rawDb = new DatabaseSync(join(ipcDir, 'kis-ipc.sqlite'));
  rawDb
    .prepare(
      `INSERT OR REPLACE INTO kis_ipc_token_locks
         (namespace, owner_id, pid, process_start_time, lease_expires_at_ms, last_issue_attempt_at_ms, cooldown_until_ms, updated_at_ms)
       VALUES (?, 'stale-expired-owner', ?, NULL, ?, 0, 0, ?)`,
    )
    .run(ns, process.pid, wallMs - 1, wallMs - 5_000);
  rawDb.close();

  const aliveSet = new Set<number>([process.pid]);
  const client1 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenPosts += 1;
        return Response.json({ access_token: `recovered-tok-${tokenPosts}`, expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      ipc: { wallNow: () => wallMs, isProcessAlive: (pid) => aliveSet.has(pid) },
    },
  );

  try {
    const r1 = await client1.ensureToken();
    assert.equal(r1.token, 'recovered-tok-1');
    assert.equal(tokenPosts, 1);
  } finally {
    client1.close();
  }

  // 6-b) 임대 TTL이 미래(+15초)라도 사망한 PID(deadPid = 999_999)가 점유한 락은 즉시 회수
  wallMs += 61_000;
  monoMs += 61_000;
  for (const name of readdirSync(ipcDir)) {
    if (name.startsWith(`token-${ns}-v`)) {
      rmSync(join(ipcDir, name), { force: true });
    }
  }
  const rawDb2 = new DatabaseSync(join(ipcDir, 'kis-ipc.sqlite'));
  rawDb2
    .prepare(
      `UPDATE kis_ipc_token_locks
          SET owner_id = 'dead-pid-owner',
              pid = 999999,
              boot_id = ?,
              lease_expires_mono_ms = ?,
              lease_expires_at_ms = ?,
              published_token_version = 0,
              published_token_id = NULL,
              published_token_hash = NULL,
              token_version = 0,
              token_hash = NULL,
              cooldown_until_ms = 0
        WHERE namespace = ?`,
    )
    .run(readHostBootId(), monoMs + 15_000, wallMs + 15_000, ns);
  rawDb2.close();

  let holdTokenGate!: () => void;
  const tokenGate = new Promise<void>((r) => {
    holdTokenGate = r;
  });

  const client2 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenPosts += 1;
        await tokenGate;
        return Response.json({ access_token: `recovered-tok-${tokenPosts}`, expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      ipc: { wallNow: () => wallMs, isProcessAlive: (pid) => aliveSet.has(pid) },
    },
  );

  try {
    // 6-c) P3 호출자의 AbortSignal 취소 격리: P3가 중단되어도 동시 대기 중인 P0는 발급 토큰을 정상 수령해야 함
    const p3Abort = new AbortController();
    const p3Promise = client2.ensureToken({ signal: p3Abort.signal, priority: 'P3' });
    const p0Promise = client2.ensureToken({ priority: 'P0' });
    await new Promise((r) => setTimeout(r, 15));
    p3Abort.abort(new Error('p3-cancelled'));

    await assert.rejects(p3Promise, /p3-cancelled/);
    holdTokenGate();
    const p0Res = await p0Promise;
    assert.equal(p0Res.token, 'recovered-tok-2');
    assert.equal(tokenPosts, 2);
  } finally {
    client2.close();
    cleanup();
  }
});

test('7. EGW00133 공유 쿨다운: 프로세스 A가 EGW00133을 기록하면 프로세스 B는 1분 내 2차 tokenP 전송이 0회로 차단된다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-133-');
  let wallMs = 1_700_300_000_000;
  let monoMs = 1_000;
  let tokenPCallsA = 0;
  let tokenPCallsB = 0;

  const clientA = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenPCallsA += 1;
        return Response.json(
          {
            error_code: 'EGW00133',
            error_description: '1분당 1회 발급 제한입니다.',
          },
          { status: 403 },
        );
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    { ipcDir, monotonicNow: () => monoMs, ipc: { wallNow: () => wallMs } },
  );

  const clientB = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        tokenPCallsB += 1;
        return Response.json({ access_token: 'after-cooldown-tok', expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    { ipcDir, monotonicNow: () => monoMs, ipc: { wallNow: () => wallMs } },
  );

  try {
    await assert.rejects(clientA.quote('005930', true), (err: unknown) => {
      return err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00133';
    });
    assert.equal(tokenPCallsA, 1);

    // 30초 경과(1분 미만): 프로세스 B가 조회 시도 시 HTTP /oauth2/tokenP 호출 0회로 즉시 차단되어야 함
    wallMs += 30_000;
    monoMs += 30_000;
    await assert.rejects(clientB.quote('005930', true), (err: unknown) => {
      return err instanceof KisFailure && err.kind === 'rate-limit';
    });
    assert.equal(tokenPCallsB, 0, '1분 공유 쿨다운 내 프로세스 B의 /oauth2/tokenP 호출은 0회여야 합니다.');

    // 추가 31초 경과(총 61초 > 60초): 이제 프로세스 B가 정상 발급·조회 성공
    wallMs += 31_000;
    monoMs += 31_000;
    const okQuote = await clientB.quote('005930', true);
    assert.equal(okQuote.price, 71200);
    assert.equal(tokenPCallsB, 1);
  } finally {
    clientA.close();
    clientB.close();
    cleanup();
  }
});

test('8. EGW00201 공유 쿨다운 + P0 예약 슬롯 격리: 타 프로세스 P3 폭주 중 초과 P3는 KisNotSent로 즉시 거절되고 본 서버 P0 보호매도·취소가 선점 실행된다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-201-p0-');

  // 8-a) EGW00201 공유 동적 쿨다운 단계 증가·상한(2500ms)·성공 시 절반 감쇠 검증
  let wallMs = 1_700_400_000_000;
  let monoMs = 1_000;
  let fail201 = true;

  // POST(submit)는 자동 재시도를 하지 않으므로 고정 가상 시계에서도 대기 루프 없이 즉시 EGW00201 단계 증가를 검증할 수 있다.
  const rateClientA = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-201', expires_in: 3600 });
      }
      if (fail201) {
        return Response.json({ rt_cd: '1', msg_cd: 'EGW00201', msg1: '초당 거래건수 초과' });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      rateLimitCooldownMs: 1_400,
      ipc: { wallNow: () => wallMs },
    },
  );

  const rateClientB = new KisClient(
    CANARY_CREDS,
    async () => Response.json(SAMPLE_QUOTE_RESPONSE),
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      rateLimitCooldownMs: 1_400,
      ipc: { wallNow: () => wallMs },
    },
  );

  try {
    // 1차 EGW00201(1400ms) -> 슬롯 경과 후 2차 EGW00201(2800ms -> 상한 2500ms 클램프)
    await assert.rejects(
      rateClientA.submit({
        requestId: '00000000-0000-4000-8000-000000000801',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70000,
      }),
    );
    assert.equal(rateClientA.currentDynamicCooldownMs(), 1_400);

    wallMs += 3_000;
    monoMs += 3_000;
    await assert.rejects(
      rateClientA.submit({
        requestId: '00000000-0000-4000-8000-000000000802',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70000,
      }),
    );
    assert.equal(rateClientA.currentDynamicCooldownMs(), MAX_RATE_LIMIT_COOLDOWN_MS);

    // 정상 응답 수신 시 프로세스 B에서도 상한(2500ms) 관측 후 절반(1250ms)으로 점진 감쇠됨 확인
    fail201 = false;
    wallMs += 3_000;
    monoMs += 3_000;
    await rateClientB.quote('005930', true);
    assert.equal(rateClientB.currentDynamicCooldownMs(), Math.floor(MAX_RATE_LIMIT_COOLDOWN_MS / 2));
  } finally {
    rateClientA.close();
    rateClientB.close();
    cleanup();
  }

  // 8-b) 타 프로세스(Client B) P3 폭주 중 본 서버(Client A) P0 긴급 보호매도·취소 우선 실행 + 초과 P3 KisNotSent 거절
  const burstEnv = createIsolatedIpcDir('kis-ipc-p0-isolation-');
  const executionOrder: string[] = [];

  const serverClientA = new KisClient(
    CANARY_CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        return Response.json({ access_token: 'shared-burst-tok', expires_in: 3600 });
      }
      if (u.includes('/order-rvsecncl')) {
        executionOrder.push('P0_CANCEL');
        return Response.json({ rt_cd: '0', output: { ODNO: '8001', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      if (u.includes('/order-cash')) {
        executionOrder.push('P0_SELL');
        return Response.json({ rt_cd: '0', output: { ODNO: '8002', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    65,
    undefined,
    undefined,
    {
      ipcDir: burstEnv.ipcDir,
      ipc: { maxLowPrioritySlots: 2, maxLowPriorityLookaheadMs: 250 },
    },
  );

  const batchClientB = new KisClient(
    CANARY_CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        return Response.json({ access_token: 'shared-burst-tok', expires_in: 3600 });
      }
      executionOrder.push('P3_BARS');
      return Response.json(SAMPLE_BARS_RESPONSE);
    },
    65,
    undefined,
    undefined,
    {
      ipcDir: burstEnv.ipcDir,
      ipc: { maxLowPrioritySlots: 2, maxLowPriorityLookaheadMs: 250 },
    },
  );

  try {
    // 사전 토큰 발급으로 순수 데이터 슬롯 경쟁 측정
    await serverClientA.ensureToken();
    await batchClientB.ensureToken();

    // 타 프로세스(batchClientB)에서 P3 일봉 10건을 동시에 폭주 발사(즉시 거부 프라미스의 unhandledRejection 방지를 위해 생성 즉시 allSettled 부착)
    const p3SettledPromise = Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        batchClientB.bars(String(100000 + idx).slice(0, 6), { fresh: true }),
      ),
    );

    // 첫 P3 1건만 시작된 직후(15ms) 본 서버에서 긴급 P0 전량취소 + P0 보호매도 투입
    await new Promise((r) => setTimeout(r, 15));
    const p0Cancel = serverClientA.cancelAll('7001', '00950', () => {}, { priority: 'P0' });
    const p0Sell = serverClientA.submit(
      {
        requestId: '00000000-0000-4000-8000-000000000001',
        code: '005930',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      undefined,
      { priority: 'P0' },
    );

    const [p3Settled] = await Promise.all([
      p3SettledPromise,
      p0Cancel,
      p0Sell,
    ]);

    const rejectedP3 = p3Settled.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected' && r.reason instanceof KisNotSent,
    );
    assert.ok(
      rejectedP3.length >= 7,
      `초과 P3 요청들은 KisNotSent로 즉시 거절되어야 합니다(거절 건수: ${rejectedP3.length}/10)`,
    );

    const p0CancelIdx = executionOrder.indexOf('P0_CANCEL');
    const p0SellIdx = executionOrder.indexOf('P0_SELL');
    const lastP3Idx = executionOrder.lastIndexOf('P3_BARS');
    assert.ok(p0CancelIdx >= 0 && p0SellIdx >= 0, 'P0 긴급 취소 및 보호매도가 모두 성공해야 합니다.');
    if (executionOrder.filter((x) => x === 'P3_BARS').length >= 2) {
      assert.ok(
        p0CancelIdx < lastP3Idx && p0SellIdx < lastP3Idx,
        `P0 요청이 대기 중인 후순위 P3보다 먼저 실행되어야 합니다(실행 순서: ${executionOrder.join(' -> ')})`,
      );
    }
  } finally {
    serverClientA.close();
    batchClientB.close();
    burstEnv.cleanup();
  }
});

test('9. 손상 / SQLITE_BUSY Fail-Closed + P0 제한적 로컬 폴백: P2/P3(및 P1)는 KisNotSent로 거부되고 P0는 로컬 pacing을 엄수하며 통과한다', async () => {
  // 9-a) SQLITE_CORRUPT 시나리오
  const corruptEnv = createIsolatedIpcDir('kis-ipc-corrupt-');
  mkdirSync(corruptEnv.ipcDir, { mode: 0o700 });
  chmodSync(corruptEnv.ipcDir, 0o700);
  const corruptDbPath = join(corruptEnv.ipcDir, 'kis-ipc.sqlite');
  writeFileSync(corruptDbPath, 'NOT A VALID SQLITE FILE CORRUPTED BYTES!!!!', { mode: 0o600 });
  chmodSync(corruptDbPath, 0o600);

  const p0SendTimestamps: number[] = [];
  const corruptClient = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'corrupt-p0-tok', expires_in: 3600 });
      }
      p0SendTimestamps.push(performance.now());
      return Response.json({ rt_cd: '0', output: { ODNO: '9100', KRX_FWDG_ORD_ORGNO: '00950' } });
    },
    70,
    undefined,
    undefined,
    { ipcDir: corruptEnv.ipcDir, ipc: { busyRetryBudgetMs: 60 } },
  );

  try {
    await withCapturedConsole(async () => {
      await assert.rejects(corruptClient.quote('005930', true), KisNotSent, 'DB 손상 시 P2는 KisNotSent여야 합니다.');
      await assert.rejects(corruptClient.bars('005930', { fresh: true }), KisNotSent, 'DB 손상 시 P3는 KisNotSent여야 합니다.');
      await assert.rejects(
        corruptClient.submit({
          requestId: '00000000-0000-4000-8000-000000000011',
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70000,
        }),
        KisNotSent,
        'DB 손상 시 P1 신규 매수도 보수적으로 KisNotSent 차단되어야 합니다.',
      );

      // P0 긴급 취소 2건 연속 실행 -> 둘 다 통과하되 로컬 pacing(>= 65ms)을 엄수하여 무제한 폭주 방지!
      await Promise.all([
        corruptClient.cancelAll('9001', '00950', () => {}, { priority: 'P0' }),
        corruptClient.cancelAll('9002', '00950', () => {}, { priority: 'P0' }),
      ]);
    });

    assert.equal(p0SendTimestamps.length, 2);
    const localGapMs = p0SendTimestamps[1]! - p0SendTimestamps[0]!;
    assert.ok(
      localGapMs >= 60,
      `P0 로컬 폴백 시에도 인메모리 직렬 큐 간격(70ms)을 지켜야 합니다(실측: ${localGapMs.toFixed(1)}ms)`,
    );
  } finally {
    corruptClient.close();
    corruptEnv.cleanup();
  }

  // 9-b) SQLITE_BUSY 장기 잠금 시나리오
  const busyEnv = createIsolatedIpcDir('kis-ipc-busy-');
  const seed = new KisIpcCoordinator({
    ipcDir: busyEnv.ipcDir,
    baseOrigin: 'https://openapivts.koreainvestment.com:29443',
    appKey: CANARY_CREDS.key,
  });
  await seed.admitPacingRequest('P0', 0).then((t) => t.release());
  seed.close();

  const lockerDb = new DatabaseSync(join(busyEnv.ipcDir, 'kis-ipc.sqlite'));
  lockerDb.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');

  const busyClient = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'busy-p0-tok', expires_in: 3600 });
      }
      return Response.json({ rt_cd: '0', output: { ODNO: '9200', KRX_FWDG_ORD_ORGNO: '00950' } });
    },
    50,
    undefined,
    undefined,
    { ipcDir: busyEnv.ipcDir, ipc: { busyRetryBudgetMs: 65 } },
  );

  try {
    await withCapturedConsole(async () => {
      await assert.rejects(busyClient.quote('005930', true), KisNotSent, 'SQLITE_BUSY 타임아웃 시 P2는 KisNotSent여야 합니다.');
      await assert.rejects(busyClient.bars('005930', { fresh: true }), KisNotSent, 'SQLITE_BUSY 타임아웃 시 P3는 KisNotSent여야 합니다.');
      await busyClient.cancelAll('9201', '00950', () => {}, { priority: 'P0' });
    });
  } finally {
    lockerDb.exec('ROLLBACK;');
    lockerDb.close();
    busyClient.close();
    busyEnv.cleanup();
  }
});

test('10. 이벤트 루프 무블로킹 & close() 정리 & /proc/locks POSIX 잠금 보존을 검증한다', async () => {
  const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-nonblock-locks-');

  // 초기 스키마 및 토큰 생성
  const bootstrap = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'nonblock-tok', expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipcDir },
  );
  await bootstrap.quote('005930', true);
  bootstrap.close();

  const dbPath = join(ipcDir, 'kis-ipc.sqlite');

  // 10-a) 별도 OS 자식 프로세스가 250ms 동안 BEGIN IMMEDIATE 잠금을 잡는 동안,
  //       본 프로세스의 10ms heartbeat 타이머가 동기 블로킹 없이 계속 실행되는지 검증
  const lockHolderScript = join(rootDir, 'hold-lock.mjs');
  writeFileSync(
    lockHolderScript,
    `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.TARGET_DB);
db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
process.stdout.write('LOCKED\\n');
setTimeout(() => {
  db.exec('COMMIT;');
  db.close();
  process.exit(0);
}, 250);
`,
    { mode: 0o600 },
  );

  const holder = spawn(process.execPath, [lockHolderScript], {
    env: { ...process.env, TARGET_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise<void>((resolveLocked, rejectLocked) => {
      holder.once('error', rejectLocked);
      holder.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('LOCKED')) resolveLocked();
      });
    });

    const client = new KisClient(
      CANARY_CREDS,
      async () => Response.json(SAMPLE_QUOTE_RESPONSE),
      0,
      undefined,
      undefined,
      { ipcDir, ipc: { busyRetryBudgetMs: 800 } },
    );

    const tickTimes: number[] = [];
    let lastTick = performance.now();
    let maxTickGapMs = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      maxTickGapMs = Math.max(maxTickGapMs, now - lastTick);
      lastTick = now;
      tickTimes.push(now);
    }, 10);

    try {
      const q = await client.quote('005930', true);
      assert.equal(q.price, 71200);
    } finally {
      clearInterval(heartbeat);
      client.close();
    }

    assert.ok(
      tickTimes.length >= 10,
      `250ms 배타 잠금 대기 중 10ms heartbeat가 충분히 실행되어야 합니다(실행 횟수: ${tickTimes.length})`,
    );
    assert.ok(
      maxTickGapMs < 120,
      `메인 이벤트 루프 장기 동기 블로킹이 없어야 합니다(최대 틱 간격: ${maxTickGapMs.toFixed(1)}ms)`,
    );

    if (holder.exitCode === null) {
      await new Promise<void>((r) => holder.once('close', () => r()));
    }

    // 10-b) 동일 프로세스 내 기존 연결이 BEGIN IMMEDIATE 보유 중 새 코디네이터가 접근해도 /proc/locks 잠금이 100% 보존됨 검증
    if (process.platform === 'linux' && existsSync('/proc/locks')) {
      const conn1 = new DatabaseSync(dbPath);
      conn1.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
      try {
        const readPidLocks = () =>
          readFileSync('/proc/locks', 'utf8')
            .split('\n')
            .filter((line) => line.includes(` ${process.pid} `));

        const mainIno = String(lstatSync(dbPath).ino);
        const shmIno = String(lstatSync(`${dbPath}-shm`).ino);
        const beforeLocks = readPidLocks().filter(
          (l) => l.includes(`:${mainIno} `) || l.includes(`:${shmIno} `),
        );
        assert.ok(beforeLocks.length >= 2, `사전 POSIX 잠금이 /proc/locks에 존재해야 합니다: ${beforeLocks.join('; ')}`);

        const peerSameProc = new KisClient(
          CANARY_CREDS,
          async () => Response.json(SAMPLE_QUOTE_RESPONSE),
          0,
          undefined,
          undefined,
          { ipcDir, ipc: { busyRetryBudgetMs: 45 } },
        );
        try {
          await withCapturedConsole(() =>
            assert.rejects(peerSameProc.quote('005930', true), KisNotSent),
          );

          // peerSameProc 접근·재시도 실패 직후에도 conn1의 /proc/locks WRITE/READ 잠금이 그대로 유지되어야 함!
          const duringLocks = readPidLocks().filter(
            (l) => l.includes(`:${mainIno} `) || l.includes(`:${shmIno} `),
          );
          assert.ok(
            duringLocks.some((l) => l.includes('WRITE') && l.includes(`:${shmIno} `)),
            `동일 프로세스 타 인스턴스 접근 중에도 -shm WRITE 잠금이 보존되어야 합니다: ${duringLocks.join('; ')}`,
          );
          assert.ok(
            duringLocks.some((l) => l.includes('READ') && l.includes(`:${mainIno} `)),
            `동일 프로세스 타 인스턴스 접근 중에도 본체 READ 잠금이 보존되어야 합니다: ${duringLocks.join('; ')}`,
          );
        } finally {
          conn1.exec('COMMIT;');
          conn1.close();
          peerSameProc.close();
        }
      } catch (err) {
        try {
          if (conn1.isTransaction) conn1.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
        try {
          conn1.close();
        } catch {
          /* ignore */
        }
        throw err;
      }
    }

    // 10-c) close() 호출 시 보유 토큰 락 반납·대기 타이머 취소·열린 FD 잔류 0·반환 후 쓰기/콜백 0 검증
    let postCloseWarnings = 0;
    const lifecycleCoord = new KisIpcCoordinator({
      ipcDir,
      baseOrigin: 'https://openapivts.koreainvestment.com:29443',
      appKey: CANARY_CREDS.key,
      onWarning: () => {
        postCloseWarnings += 1;
      },
    });
    const ticket = await lifecycleCoord.admitPacingRequest('P1', 50);
    postCloseWarnings = 0;
    lifecycleCoord.close();
    await ticket.release(); // close() 이후 호출되어도 쓰기·예외 0

    assert.equal(postCloseWarnings, 0);
    await assert.rejects(lifecycleCoord.admitPacingRequest('P1', 50), /종료된 KIS IPC/);

    if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
      const openTargets = readdirSync('/proc/self/fd').flatMap((fdName) => {
        try {
          return [readlinkSync(`/proc/self/fd/${fdName}`)];
        } catch {
          return [];
        }
      });
      const leakedIpcFds = openTargets.filter((target) => target.startsWith(ipcDir));
      assert.deepEqual(
        leakedIpcFds,
        [],
        `close() 반환 후 IPC 디렉터리 하위 열린 FD 잔류가 0개여야 합니다: ${leakedIpcFds.join(', ')}`,
      );
    }
  } finally {
    if (holder.exitCode === null && !holder.killed) {
      holder.kill('SIGKILL');
    }
    cleanup();
  }
});

test('11. PR #355 R4 Minor: 기한 만료로 실제 /oauth2/tokenP transport가 0회였을 때 onHttpCommitted는 호출되지 않으며 실제 송신 개시 시에만 통지된다', async () => {
  let mono = 1_000;
  let transportCalls = 0;
  let committedNotifications = 0;
  let nextShouldFail500 = false;

  const client = new KisClient(
    CANARY_CREDS,
    async (url) => {
      transportCalls += 1;
      if (String(url).endsWith('/tokenP')) {
        if (nextShouldFail500) {
          return new Response('upstream error', { status: 500 });
        }
        return Response.json({ access_token: 'r4-minor-tok', expires_in: 3600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipc: false, monotonicNow: () => mono },
  );

  // 1) 조회 가능 시간 창이 이미 만료된 상태(remaining <= 0)
  client.limitRequestsFor(50);
  mono += 60;

  await assert.rejects(
    client.ensureToken({
      remainingHttpBudget: 4,
      onHttpCommitted: () => {
        committedNotifications += 1;
      },
    }),
    KisNotSent,
  );
  assert.equal(transportCalls, 0, '기한 만료 시 실제 /oauth2/tokenP transport는 0회여야 합니다.');
  assert.equal(
    committedNotifications,
    0,
    '실제 /oauth2/tokenP transport 개시 전 차단 시 onHttpCommitted가 호출되면 안 됩니다.',
  );

  // 2) 새 클라이언트에서 기한이 유효할 때 실제 /oauth2/tokenP가 송신된 뒤 HTTP 500 실패하면 onHttpCommitted(1)이 정확히 1회 통지되어야 함
  nextShouldFail500 = true;
  const liveClient = new KisClient(
    CANARY_CREDS,
    async (url) => {
      transportCalls += 1;
      if (String(url).endsWith('/tokenP')) {
        return new Response('upstream 500', { status: 500 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipc: false, monotonicNow: () => mono },
  );

  await withCapturedConsole(async () => {
    await assert.rejects(
      liveClient.ensureToken({
        remainingHttpBudget: 4,
        onHttpCommitted: (cost, source) => {
          assert.equal(cost, 1);
          assert.equal(source, 'issued');
          committedNotifications += 1;
        },
      }),
      KisFailure,
    );
  });
  assert.equal(transportCalls, 1);
  assert.equal(committedNotifications, 1, '실제 transport 개시 후 실패 시에는 비용 1이 정확히 1회 통지되어야 합니다.');
  liveClient.close();
  client.close();
});

test('12. 호스트 전역 stateDir 정합·테스트 러너 무오염·보유 토큰 락 close() 즉시 반납·쓰기 불가 디렉터리 P0 폴백·EPERM 생존 판정을 검증한다', async () => {
  // 1) account-lease.ts의 resolveHostStateDir와 동일한 호스트 경로 수렴 + 테스트 러너 격리 확인
  const fakeProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    XDG_STATE_HOME: '/tmp/gon-ipc-state-home-check',
  };
  assert.equal(
    resolveKisIpcConfig({ env: fakeProdEnv, argv: ['node', 'server/index.ts'], execArgv: [] }).ipcDir,
    join(resolveHostStateDir(fakeProdEnv), 'kis-ipc'),
  );
  assert.deepEqual(
    resolveKisIpcConfig({ env: { NODE_ENV: 'test' }, argv: ['node', '--test'], execArgv: [] }),
    { enabled: false, ipcDir: '' },
  );
  assert.equal(
    resolveKisIpcConfig({
      env: { NODE_ENV: 'test', GON_STOCK_KIS_IPC_DIR: '/tmp/explicit-ipc-override' },
      argv: ['node', '--test'],
      execArgv: [],
    }).enabled,
    true,
  );

  // 비루트 Linux에서 PID 1(init/systemd) kill(1, 0) -> EPERM은 생존(true)으로 판정되어야 함
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() !== 0 && existsSync('/proc/1')) {
    assert.equal(defaultIsProcessAlive(1), true, 'EPERM 응답 PID는 생존 프로세스로 취급해야 합니다.');
  }

  // 2) 보유 중인 토큰 발급 배타 락이 있을 때 close() 호출 시 즉시 반납되어 타 인스턴스가 지연 없이 획득함 검증
  const lockEnv = createIsolatedIpcDir('kis-ipc-close-release-');
  const coordHolder = new KisIpcCoordinator({
    ipcDir: lockEnv.ipcDir,
    baseOrigin: 'https://openapivts.koreainvestment.com:29443',
    appKey: CANARY_CREDS.key,
    tokenLockLeaseMs: 20_000,
  });
  const coordWaiter = new KisIpcCoordinator({
    ipcDir: lockEnv.ipcDir,
    baseOrigin: 'https://openapivts.koreainvestment.com:29443',
    appKey: CANARY_CREDS.key,
    tokenLockWaitMs: 300,
  });

  try {
    const right1 = await coordHolder.acquireTokenIssueRight();
    assert.equal(right1.kind, 'acquired');
    // completeSuccess 호출 없이 즉시 close() -> SQLite owner_id 즉시 NULL 반납!
    coordHolder.close();

    const started = performance.now();
    const right2 = await coordWaiter.acquireTokenIssueRight();
    const elapsed = performance.now() - started;
    assert.equal(right2.kind, 'acquired');
    assert.ok(elapsed < 150, `close()로 반납된 토큰 락은 즉시 재획득되어야 합니다(소요: ${elapsed.toFixed(1)}ms)`);
    await right2.completeFailure({ transportStarted: false, isRateLimited133: false });
  } finally {
    coordHolder.close();
    coordWaiter.close();
    lockEnv.cleanup();
  }

  // 3) 읽기 전용(0500, 쓰기 불가) 상위 디렉터리에서 P2는 KisNotSent Fail-Closed, P0는 로컬 폴백 성공
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roEnv = createIsolatedIpcDir('kis-ipc-ro-parent-');
    const roParent = join(roEnv.rootDir, 'readonly-parent');
    mkdirSync(roParent, { mode: 0o500 });
    chmodSync(roParent, 0o500);
    const unwritableIpcDir = join(roParent, 'nested-ipc');

    const roClient = new KisClient(
      CANARY_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          return Response.json({ access_token: 'ro-p0-tok', expires_in: 3600 });
        }
        return Response.json({ rt_cd: '0', output: { ODNO: '9901', KRX_FWDG_ORD_ORGNO: '00950' } });
      },
      0,
      undefined,
      undefined,
      { ipcDir: unwritableIpcDir },
    );

    try {
      await withCapturedConsole(async () => {
        await assert.rejects(roClient.quote('005930', true), KisNotSent);
        await roClient.cancelAll('9902', '00950', () => {}, { priority: 'P0' });
      });
    } finally {
      roClient.close();
      chmodSync(roParent, 0o700);
      roEnv.cleanup();
    }
  }
});

test('13. R2-M1: 토큰 임대 만료 후 후임 B가 T_NEW를 게시하면 이전 소유자 A의 뒤늦은 T_OLD 완료 및 DB 쓰기 실패 주입 시에도 공유 토큰 파일·DB 메타가 T_NEW로 보존된다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r2-m1-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  let wallMs = 1_760_000_000_000;
  let monoMs = 10_000;

  const coordA = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'owner-A',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
    tokenLockLeaseMs: 500,
  });
  const coordB = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'owner-B',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
    tokenLockLeaseMs: 500,
  });

  try {
    // 1) A가 임대 획득 후 지연 발생(하트비트 정지 상태에서 벽시계 +1,000ms 경과해 임대 만료)
    const rightA = await coordA.acquireTokenIssueRight();
    assert.equal(rightA.kind, 'acquired');
    const attemptWallA = wallMs;
    rightA.dispose();

    wallMs += 1_000;
    monoMs += 1_000;

    // 2) 후임 B가 만료된 락을 회수하여 T_NEW 게시
    const rightB = await coordB.acquireTokenIssueRight();
    assert.equal(rightB.kind, 'acquired');
    const pubB = await rightB.completeSuccess('T_NEW_SHARED_TOKEN', 3_600, wallMs);
    assert.equal(pubB.publishedToSharedCache, true);

    const tokenFilePath = coordB.tokenCachePath;
    const rawAfterB = JSON.parse(readFileSync(tokenFilePath, 'utf8')) as {
      token: string;
      tokenHash: string;
    };
    assert.equal(rawAfterB.token, 'T_NEW_SHARED_TOKEN');

    // 3) 뒤늦게 도착한 이전 소유자 A가 T_OLD 게시를 시도 -> 소유권 상실로 파일·DB 모두 미교체!
    const pubLateA = await rightA.completeSuccess('T_OLD_STALE_TOKEN', 3_600, attemptWallA);
    assert.equal(pubLateA.publishedToSharedCache, false);

    const rawAfterLateA = JSON.parse(readFileSync(tokenFilePath, 'utf8')) as {
      token: string;
      tokenHash: string;
    };
    assert.equal(rawAfterLateA.token, 'T_NEW_SHARED_TOKEN');
    assert.equal(rawAfterLateA.tokenHash, computeKisTokenHash('T_NEW_SHARED_TOKEN'));

    // DB 메타(token_hash, token_version)도 T_NEW 상태 그대로 보존되었는지 확인
    const checkDb = new DatabaseSync(coordB.dbPath);
    let metaAfterLateA: { token_hash: string; token_version: number } | undefined;
    try {
      metaAfterLateA = checkDb
        .prepare('SELECT token_hash, token_version FROM kis_ipc_token_locks WHERE namespace = ?')
        .get(coordB.namespace) as { token_hash: string; token_version: number } | undefined;
      assert.equal(metaAfterLateA?.token_hash, computeKisTokenHash('T_NEW_SHARED_TOKEN'));
      assert.equal(metaAfterLateA?.token_version, 1);

      // 4) DB 쓰기 실패 주입(SQLite 트리거 ABORT + 훅 예외): 쿨다운 경과 후 C가 새 토큰 커밋 시도 중 DB 실패 시 T_NEW 파일 보존!
      wallMs += KIS_IPC_TOKEN_COOLDOWN_MS + 5_000;
      monoMs += KIS_IPC_TOKEN_COOLDOWN_MS + 5_000;
      unlinkSyncSafeForReacquire(checkDb, coordB.namespace);
    } finally {
      checkDb.close();
    }

    // 4-a) onBeforeTokenCommitInTx 예외 주입 시 공유 파일(T_NEW) 미교체 검증
    let injectTxThrow = false;
    const coordC = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'owner-C',
      wallNow: () => wallMs,
      monotonicNow: () => monoMs,
      tokenLockLeaseMs: 1_000,
      onBeforeTokenCommitInTx: () => {
        if (injectTxThrow) {
          throw new Error('simulated_tx_commit_failure');
        }
      },
    });
    try {
      // 먼저 파일은 T_NEW로 복구해 두고(락 획득 시 캐시 히트 우회를 위해 만료 직전으로 설정 후 검증)
      const beforeBytes = readFileSync(tokenFilePath, 'utf8');
      // 락 획득을 위해 벽시계를 T_NEW 만료 시점 뒤로 이동하되 파일 자체는 디스크에 T_NEW로 유지
      wallMs += 4_000_000;
      monoMs += 4_000_000;

      const rightC = await coordC.acquireTokenIssueRight();
      assert.equal(rightC.kind, 'acquired');
      injectTxThrow = true;
      const pubC = await rightC.completeSuccess('T_ABORTED_BY_HOOK', 3_600, wallMs);
      assert.equal(pubC.publishedToSharedCache, false);
      assert.equal(
        readFileSync(tokenFilePath, 'utf8'),
        beforeBytes,
        'DB 트랜잭션 내부 실패 시 기존 공유 토큰 파일이 절대 교체되면 안 됩니다.',
      );
      assert.equal(
        readdirSync(ipcDir).filter((f) => f.endsWith('.tmp')).length,
        0,
        '실패 롤백 후 임시 파일(.tmp) 잔류가 없어야 합니다.',
      );

      // 4-b) 실제 SQLite 트리거 RAISE(ABORT)로 UPDATE 실패 주입 시에도 파일 미교체 검증
      injectTxThrow = false;
      wallMs += 2_000;
      monoMs += 2_000;
      const rightC2 = await coordC.acquireTokenIssueRight();
      assert.equal(rightC2.kind, 'acquired');

      const triggerDb = new DatabaseSync(coordC.dbPath);
      try {
        triggerDb.exec(`
          CREATE TRIGGER fail_token_commit_once
          BEFORE UPDATE OF token_version ON kis_ipc_token_locks
          BEGIN
            SELECT RAISE(ABORT, 'simulated_sqlite_update_abort');
          END;
        `);
      } finally {
        triggerDb.close();
      }

      await withCapturedConsole(async () => {
        const pubC2 = await rightC2.completeSuccess('T_ABORTED_BY_SQLITE_TRIGGER', 3_600, wallMs);
        assert.equal(pubC2.publishedToSharedCache, false);
      });
      assert.equal(
        readFileSync(tokenFilePath, 'utf8'),
        beforeBytes,
        'SQLite UPDATE 실패(ROLLBACK) 시에도 기존 공유 토큰 파일은 그대로 보존되어야 합니다.',
      );
      assert.equal(readdirSync(ipcDir).filter((f) => f.endsWith('.tmp')).length, 0);
    } finally {
      coordC.close();
    }
  } finally {
    coordA.close();
    coordB.close();
    cleanup();
  }
});

function unlinkSyncSafeForReacquire(db: DatabaseSync, namespace: string): void {
  db.prepare('UPDATE kis_ipc_token_locks SET cooldown_until_ms = 0 WHERE namespace = ?').run(namespace);
}

test('14. R2-M2: 짧은 임대(450ms) + 느린 tokenP(1100ms)에서 임대 heartbeat로 락을 유지해 대기자 B(P0)와 단일 tokenP(1회)를 공유하고, B의 대기 기한이 먼저 만료돼도 중복 tokenP는 0회다', async () => {
  // 병렬 npm test CI 러너의 CPU/SQLite 지터로 150ms 임대(50ms heartbeat)가 일시적 지연에 만료되는 플레이크를 방지하되,
  // slowTokenDelayMs(1100ms) > 2 * shortLeaseMs(450ms, heartbeat 150ms 주기) 비율을 유지해
  // 최소 2회 이상 heartbeat 임대 연장이 정상 작동해야만 단일 tokenP(1회) 불변식이 통과하도록 강제한다.
  const shortLeaseMs = 450;
  const slowTokenDelayMs = 1_100;
  const sharedWaitMs = 4_000;

  // 14-a) A(1100ms tokenP)가 450ms 임대를 heartbeat(150ms 주기)로 연장 -> B(P0 취소)가 대기 후 A의 토큰을 재사용(tokenP = 1회)
  const env1 = createIsolatedIpcDir('kis-ipc-r2-m2-hb-');
  let tokenPCalls1 = 0;
  let markTokenP1Started!: () => void;
  const tokenP1Started = new Promise<void>((resolve) => {
    markTokenP1Started = resolve;
  });

  const makeDelayedTransport = (
    counter: () => void,
    tokenDelayMs: number,
    onTokenPStart?: () => void,
  ): typeof fetch => {
    return async (url) => {
      const u = String(url);
      if (u.endsWith('/oauth2/tokenP')) {
        counter();
        onTokenPStart?.();
        await new Promise((r) => setTimeout(r, tokenDelayMs));
        return Response.json({ access_token: 'tok-hb-shared-1', expires_in: 3_600 });
      }
      if (u.includes('/order-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '8801', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    };
  };

  const clientA1 = new KisClient(
    CANARY_CREDS,
    makeDelayedTransport(
      () => {
        tokenPCalls1 += 1;
      },
      slowTokenDelayMs,
      markTokenP1Started,
    ),
    0,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env1.ipcDir,
        tokenLockLeaseMs: shortLeaseMs,
        tokenLockWaitMs: sharedWaitMs,
      },
    },
  );
  const clientB1 = new KisClient(
    CANARY_CREDS,
    makeDelayedTransport(() => {
      tokenPCalls1 += 1;
    }, slowTokenDelayMs),
    0,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env1.ipcDir,
        tokenLockLeaseMs: shortLeaseMs,
        tokenLockWaitMs: sharedWaitMs,
      },
    },
  );

  try {
    const startedMs = performance.now();
    const pA = clientA1.quote('005930', true);
    // 리더 A가 락을 획득해 /oauth2/tokenP 요청에 진입한 뒤 팔로워 B를 투입해 시작 경합을 제거한다.
    await tokenP1Started;
    // P0 긴급 취소가 도착해 450ms 초기 임대 만료 시점과 900ms 2차 임대 경계를 넘겨 대기하더라도 heartbeat 덕분에 A의 토큰 완료 후 1회 발급만 수행!
    const pB = clientB1.cancelAll('8800', '00950', () => {}, { priority: 'P0' });

    const [quoteRes] = await Promise.all([pA, pB]);
    const elapsedMs = performance.now() - startedMs;
    assert.equal(quoteRes.price, 71200);
    assert.ok(
      elapsedMs >= shortLeaseMs,
      `느린 tokenP(${slowTokenDelayMs}ms)가 초기 임대(${shortLeaseMs}ms)를 초과해 heartbeat 연장이 실제로 작동해야 합니다(실측: ${elapsedMs.toFixed(1)}ms)`,
    );
    assert.equal(
      tokenPCalls1,
      1,
      `짧은 임대(${shortLeaseMs}ms) < 느린 tokenP(${slowTokenDelayMs}ms) 조건에서도 heartbeat로 단일 tokenP(1회)만 호출되어야 합니다(실측: ${tokenPCalls1}회)`,
    );
  } finally {
    clientA1.close();
    clientB1.close();
    env1.cleanup();
  }

  // 14-b) 소유자 A가 살아 있는 동안(LOCK_HELD_ACTIVE) 대기자 B(P0)의 대기 deadline(160ms)이 먼저 만료돼도 B는 KisNotSent로 종료하고 로컬 중복 tokenP를 절대 발사하지 않는다(tokenP = 1회)!
  const env2 = createIsolatedIpcDir('kis-ipc-r2-m2-timeout-');
  let tokenPCalls2 = 0;
  let markTokenP2Started!: () => void;
  const tokenP2Started = new Promise<void>((resolve) => {
    markTokenP2Started = resolve;
  });

  const clientA2 = new KisClient(
    CANARY_CREDS,
    makeDelayedTransport(
      () => {
        tokenPCalls2 += 1;
      },
      slowTokenDelayMs,
      markTokenP2Started,
    ),
    0,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env2.ipcDir,
        tokenLockLeaseMs: shortLeaseMs,
        tokenLockWaitMs: sharedWaitMs,
      },
    },
  );
  const clientB2 = new KisClient(
    CANARY_CREDS,
    makeDelayedTransport(() => {
      tokenPCalls2 += 1;
    }, slowTokenDelayMs),
    0,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env2.ipcDir,
        tokenLockLeaseMs: shortLeaseMs,
        tokenLockWaitMs: 160,
      },
    },
  );

  try {
    // 코디네이터 직접 검증: LOCK_HELD_ACTIVE 타임아웃은 KisIpcLockHeldTimeoutError 타입으로 분리됨
    const directProbe = new KisIpcCoordinator({
      ipcDir: env2.ipcDir,
      baseOrigin: 'https://openapivts.koreainvestment.com:29443',
      appKey: CANARY_CREDS.key,
      tokenLockLeaseMs: shortLeaseMs,
      tokenLockWaitMs: 120,
    });

    const pHolder = clientA2.quote('005930', true);
    await tokenP2Started;

    try {
      await assert.rejects(
        directProbe.acquireTokenIssueRight({ maxWaitMs: 100 }),
        KisIpcLockHeldTimeoutError,
      );
    } finally {
      directProbe.close();
    }

    // P0 취소 호출자 B2의 대기 기한(160ms)이 A2 완료(1100ms) 전에 만료 -> KisNotSent 반환 & 중복 tokenP 0회!
    await assert.rejects(
      clientB2.cancelAll('8802', '00950', () => {}, { priority: 'P0' }),
      KisNotSent,
    );

    await pHolder;
    assert.equal(
      tokenPCalls2,
      1,
      `대기자 P0의 기한 만료(LOCK_HELD_ACTIVE) 시에도 로컬 중복 tokenP가 발사되면 안 됩니다(실측: ${tokenPCalls2}회)`,
    );
  } finally {
    clientA2.close();
    clientB2.close();
    env2.cleanup();
  }
});

test('15. R2-M3: DB에 +1시간 미래 타임스탬프·음수·NaN 주입 및 벽시계 ±1시간 급점프 시 첫 접근에서 DB 행이 허용 상한 이내로 즉시 보정되고 P0 장기 차단이 발생하지 않는다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r2-m3-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  let wallMs = 1_765_000_000_000;
  let monoMs = 50_000;

  const seed = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });
  const initRight = await seed.acquireTokenIssueRight();
  if (initRight.kind === 'acquired') {
    await initRight.completeFailure({ transportStarted: false, isRateLimited133: false });
  }
  const initTicket = await seed.admitPacingRequest('P2', 1_100);
  await initTicket.release();
  const ns = seed.namespace;
  const dbPath = seed.dbPath;
  seed.close();

  // 1) 벽시계가 -1시간 역행하여 모든 공유 절대 시각이 현재 대비 +3,600,000ms(+1시간 미래)가 된 상태 주입
  const plusOneHour = wallMs + 3_600_000;
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb
      .prepare(
        `UPDATE kis_ipc_pacing
            SET next_slot_at_ms = ?,
                high_prio_next_slot_at_ms = ?,
                p0_p1_reserved_until_ms = ?,
                high_priority_waiters = 5,
                cooldown_until_ms = ?,
                cooldown_ms = 9999,
                updated_at_ms = ?
          WHERE namespace = ?`,
      )
      .run(plusOneHour, plusOneHour, plusOneHour, plusOneHour, plusOneHour, ns);

    rawDb
      .prepare(
        `UPDATE kis_ipc_token_locks
            SET owner_id = 'ghost-future',
                pid = ?,
                process_start_time = NULL,
                lease_expires_at_ms = ?,
                last_issue_attempt_at_ms = ?,
                cooldown_until_ms = ?,
                updated_at_ms = ?
          WHERE namespace = ?`,
      )
      .run(process.pid, plusOneHour, plusOneHour, plusOneHour, plusOneHour, ns);
  } finally {
    rawDb.close();
  }

  const client = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        return Response.json({ access_token: 'tok-clamped-ok', expires_in: 3_600 });
      }
      if (String(url).includes('/order-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '7701', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    20,
    undefined,
    () => wallMs,
    {
      monotonicNow: () => monoMs,
      ipc: {
        ipcDir,
        wallNow: () => wallMs,
        tokenLockLeaseMs: 200,
        highPriorityReserveTtlMs: 300,
        maxPacingHorizonMs: 80,
        maxRateLimitCooldownTtlMs: 120,
      },
    },
  );

  try {
    // 2) 첫 인증 접근: +1시간 미래였던 token_locks 행이 즉시 상한 이내로 DB에 보정(COMMIT)되고 로컬 단조 쿨다운도 <= 60,000ms로 제한됨!
    const verifyDb = new DatabaseSync(dbPath);
    try {
      // 먼저 살아 있지 않은 소유자로 바꿔 EGW00133 쿨다운 경로 검증
      verifyDb
        .prepare('UPDATE kis_ipc_token_locks SET owner_id = NULL, pid = NULL, lease_expires_at_ms = 0 WHERE namespace = ?')
        .run(ns);
    } finally {
      verifyDb.close();
    }

    await assert.rejects(client.ensureToken(), (err: unknown) => {
      assert.ok(err instanceof KisFailure);
      assert.equal(err.code, 'EGW00133');
      return true;
    });

    const inspectDb1 = new DatabaseSync(dbPath);
    try {
      const lockRow = inspectDb1
        .prepare(
          'SELECT lease_expires_at_ms, last_issue_attempt_at_ms, cooldown_until_ms, updated_at_ms FROM kis_ipc_token_locks WHERE namespace = ?',
        )
        .get(ns) as Record<string, number>;
      assert.ok(
        lockRow.cooldown_until_ms <= wallMs + KIS_IPC_TOKEN_COOLDOWN_MS,
        `EGW00133 cooldown_until_ms가 첫 접근에서 <= +60s로 보정되어야 합니다: ${lockRow.cooldown_until_ms - wallMs}`,
      );
      assert.ok(lockRow.last_issue_attempt_at_ms <= wallMs);
      assert.ok(lockRow.updated_at_ms <= wallMs);
    } finally {
      inspectDb1.close();
    }

    // 로컬 단조 시계가 60,001ms 전진하면(+1시간이 아님!) 인증 쿨다운이 해제되어야 함
    const connDuringCooldown = client.connection();
    if (connDuringCooldown.authentication.retryAt) {
      const retryDelta = Date.parse(connDuringCooldown.authentication.retryAt) - Date.now();
      assert.ok(retryDelta <= KIS_IPC_TOKEN_COOLDOWN_MS + 1_000, `retryAt 잔여 대기가 60초를 초과하면 안 됩니다: ${retryDelta}`);
    }
    wallMs += KIS_IPC_TOKEN_COOLDOWN_MS + 10;
    monoMs += KIS_IPC_TOKEN_COOLDOWN_MS + 10;

    // 3) P0 취소 실행: +1시간 미래였던 next_slot_at_ms / high_prio_next_slot_at_ms / EGW00201 cooldown_until_ms / reserved_until_ms가
    // 첫 접근에서 허용 상한(80ms / 120ms / 300ms) 이내로 즉시 보정되어 P0가 장기 차단 없이 즉시 완료됨!
    const monoTimer = setInterval(() => {
      wallMs += 25;
      monoMs += 25;
    }, 15);
    const startedReal = performance.now();
    try {
      await client.cancelAll('7700', '00950', () => {}, { priority: 'P0' });
    } finally {
      clearInterval(monoTimer);
    }
    const realElapsed = performance.now() - startedReal;
    assert.ok(realElapsed < 600, `+1시간 미래 슬롯 주입에도 P0가 장기 차단되지 않아야 합니다(소요: ${realElapsed.toFixed(1)}ms)`);

    const inspectDb2 = new DatabaseSync(dbPath);
    try {
      const pacingRow = inspectDb2
        .prepare(
          'SELECT next_slot_at_ms, high_prio_next_slot_at_ms, p0_p1_reserved_until_ms, cooldown_until_ms, cooldown_ms FROM kis_ipc_pacing WHERE namespace = ?',
        )
        .get(ns) as Record<string, number>;
      assert.ok(pacingRow.next_slot_at_ms <= wallMs + 80);
      assert.ok(pacingRow.high_prio_next_slot_at_ms <= wallMs + 80);
      assert.ok(pacingRow.p0_p1_reserved_until_ms <= wallMs + 300);
      assert.ok(pacingRow.cooldown_until_ms <= wallMs + 120);
      assert.ok(pacingRow.cooldown_ms <= MAX_RATE_LIMIT_COOLDOWN_MS);

      // 4) 음수 및 비정상 값 DB 주입 + 벽시계 NaN / 음수 / +1시간 급전진 내성 검증
      inspectDb2
        .prepare(
          `UPDATE kis_ipc_pacing
              SET next_slot_at_ms = -999999,
                  high_prio_next_slot_at_ms = -999999,
                  p0_p1_reserved_until_ms = -999999,
                  cooldown_until_ms = -999999,
                  cooldown_ms = -500
            WHERE namespace = ?`,
        )
        .run(ns);
    } finally {
      inspectDb2.close();
    }

    // 벽시계가 일시적으로 NaN -> 음수 -> +1시간 전진하더라도 예외·장기 대기 없이 안전 처리
    const clockAdvance = setInterval(() => {
      if (Number.isFinite(wallMs) && wallMs > 0) {
        wallMs += 30;
      }
      monoMs += 30;
    }, 15);
    try {
      wallMs = Number.NaN;
      monoMs += 200;
      await client.quote('005930', true);

      wallMs = -100_000;
      monoMs += 200;
      await client.quote('005930', true);

      wallMs = 1_765_000_000_000 + 3_600_000;
      monoMs += 200;
      await client.quote('005930', true);
    } finally {
      clearInterval(clockAdvance);
    }
  } finally {
    client.close();
    cleanup();
  }
});
test('16. R2-M4: 동일 KisClient 펌프에서 하위 레인(P1/P3) 슬롯 대기 중 P0가 도착하면 데드락·지연 없이 P0가 즉시 선점 송신되고 타 프로세스 마커 지속 시 P1은 단조 상한에서 KisNotSent로 종료한다', async () => {
  // 16-a) 동일 KisClient: P1이 IPC 슬롯 대기 중 -> P0 취소 enqueue -> 데드락 없이 P0 -> P1 순서 송신!
  const env1 = createIsolatedIpcDir('kis-ipc-r2-m4-p1p0-');
  const sendOrder1: string[] = [];

  const client1 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/oauth2/tokenP')) {
        return Response.json({ access_token: 'tok-m4-1', expires_in: 3_600 });
      }
      if (u.includes('/order-rvsecncl')) {
        sendOrder1.push('P0');
        return Response.json({ rt_cd: '0', output: { ODNO: '6101', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      if (u.includes('/inquire-psbl-order')) {
        sendOrder1.push('P1');
        return Response.json({
          rt_cd: '0',
          output: { nrcvb_buy_qty: '10', nrcvb_buy_amt: '700000', ord_psbl_cash: '700000' },
        });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    160,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env1.ipcDir,
        maxHighPriorityWaitMs: 2_000,
      },
    },
  );

  try {
    // 먼저 토큰 및 첫 호출로 160ms pacing 창을 열어둔다
    await client1.quote('005930', true);

    // 직후 P1(buyingPower)이 먼저 슬롯 대기에 진입하고, 25ms 뒤 같은 클라이언트에 P0(cancelAll)가 도착!
    const p1Promise = client1.buyingPower('005930', 70_000);
    await new Promise((r) => setTimeout(r, 25));
    const p0Promise = client1.cancelAll('6100', '00950', () => {}, { priority: 'P0' });

    await Promise.all([p0Promise, p1Promise]);
    assert.deepEqual(
      sendOrder1,
      ['P0', 'P1'],
      `동일 클라이언트 P1 슬롯 대기 중 P0 도착 시 데드락 없이 P0 -> P1 순서로 송신되어야 합니다: ${sendOrder1.join(' -> ')}`,
    );
  } finally {
    client1.close();
    env1.cleanup();
  }

  // 16-b) 동일 KisClient: P3가 IPC 슬롯 대기 중 -> P0 보호매도 enqueue -> LOW 타임아웃(5,000ms) 전 즉시 선점해 P0 -> P3 순서 송신!
  const env2 = createIsolatedIpcDir('kis-ipc-r2-m4-p3p0-');
  const sendOrder2: string[] = [];

  const client2 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/oauth2/tokenP')) {
        return Response.json({ access_token: 'tok-m4-2', expires_in: 3_600 });
      }
      if (u.includes('/order-cash')) {
        sendOrder2.push('P0');
        return Response.json({ rt_cd: '0', output: { ODNO: '6201', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      if (u.includes('/inquire-daily-itemchartprice')) {
        sendOrder2.push('P3');
        return Response.json(SAMPLE_BARS_RESPONSE);
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    160,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env2.ipcDir,
        maxLowPriorityWaitMs: 5_000,
      },
    },
  );

  try {
    await client2.quote('005930', true);

    const started = performance.now();
    const p3Promise = client2.bars('005930', { fresh: true });
    await new Promise((r) => setTimeout(r, 25));
    const p0SellPromise = client2.submit(
      {
        requestId: 'req-protective-sell-p0',
        code: '005930',
        side: 'sell',
        qty: 1,
        price: 70_000,
        orderType: 'market',
      },
      undefined,
      { priority: 'P0' },
    );

    await Promise.all([p0SellPromise, p3Promise]);
    const elapsed = performance.now() - started;
    assert.deepEqual(
      sendOrder2,
      ['P0', 'P3'],
      `동일 클라이언트 P3 슬롯 대기 중 P0 보호매도 도착 시 즉시 선점해 P0 -> P3 순서로 송신되어야 합니다: ${sendOrder2.join(' -> ')}`,
    );
    assert.ok(elapsed < 1_000, `LOW 타임아웃(5,000ms)까지 지연되지 않고 즉시 선점되어야 합니다(소요: ${elapsed.toFixed(1)}ms)`);
  } finally {
    client2.close();
    env2.cleanup();
  }

  // 16-c) 타 프로세스가 P0 대기 마커를 지속 보유할 때 P1이 무한 hang 없이 단조 대기 상한(maxHighPriorityWaitMs) 초과로 KisNotSent 종료!
  const env3 = createIsolatedIpcDir('kis-ipc-r2-m4-p1-bound-');
  const peerCoord = new KisIpcCoordinator({
    ipcDir: env3.ipcDir,
    baseOrigin: 'https://openapivts.koreainvestment.com:29443',
    appKey: CANARY_CREDS.key,
    instanceId: 'peer-holding-p0',
  });
  const client3 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        return Response.json({ access_token: 'tok-m4-3', expires_in: 3_600 });
      }
      return Response.json({
        rt_cd: '0',
        output: { nrcvb_buy_qty: '5', nrcvb_buy_amt: '350000', ord_psbl_cash: '350000' },
      });
    },
    50,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env3.ipcDir,
        maxHighPriorityWaitMs: 120,
      },
    },
  );

  try {
    await client3.ensureToken();
    const peerP0Ticket = await peerCoord.admitPacingRequest('P0', 50);
    const started = performance.now();
    await assert.rejects(client3.buyingPower('005930', 70_000), KisNotSent);
    const elapsed = performance.now() - started;
    assert.ok(
      elapsed >= 100 && elapsed < 800,
      `P1 슬롯 대기는 단조 대기 상한(120ms) 부근에서 hang 없이 종료되어야 합니다(실측: ${elapsed.toFixed(1)}ms)`,
    );
    await peerP0Ticket.release();
  } finally {
    client3.close();
    peerCoord.close();
    env3.cleanup();
  }
});

test('17. R2-M5: mock 서버가 tokenP 및 일반 quote 요청을 보류한 상태에서 close() 호출 후 소켓 강제 종료·500 응답이 발생해도 close() 반환 뒤 관측 콜백·로그·상태 변경·IPC 쓰기는 모두 0회다', async () => {
  // 17-a) 진행 중 /oauth2/tokenP 보류 상태에서 close() -> 이후 500 응답/소켓 종료 시 서킷브레이커 콜백 0회!
  const envAuth = createIsolatedIpcDir('kis-ipc-r2-m5-auth-');
  let releaseHeldAuth!: () => void;
  let notifyAuthArrived!: () => void;
  const authArrived = new Promise<void>((r) => {
    notifyAuthArrived = r;
  });
  const holdAuthGate = new Promise<void>((r) => {
    releaseHeldAuth = r;
  });

  const mockAuthServer = await startLocalMockKisServer(async (req, _body, res) => {
    if (req.url === '/oauth2/tokenP') {
      notifyAuthArrived();
      await holdAuthGate;
      if (!res.destroyed) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ msg_cd: 'EGW99999', msg1: 'late 500 after close' }));
        res.socket?.destroy();
      }
      return;
    }
    res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
  });

  let cbTripsAfterCloseAuth = 0;
  let closedFlagAuth = false;
  const kisAuth = new KisClient(
    CANARY_CREDS,
    fetch,
    0,
    mockAuthServer.origin,
    undefined,
    {
      circuitBreakerThreshold: 1,
      onCircuitBreakerTrip: () => {
        if (closedFlagAuth) {
          cbTripsAfterCloseAuth += 1;
        }
      },
      ipc: { ipcDir: envAuth.ipcDir },
    },
  );

  try {
    const pendingQuote = kisAuth.quote('005930', true);
    pendingQuote.catch(() => {});
    await authArrived;

    await kisAuth.close();
    closedFlagAuth = true;

    // 내부 accountState / token / authError 프로퍼티 변경 감시까지 설치해 진짜 내부 쓰기 0회 검증
    let internalStateWritesAuth = 0;
    const internalTarget = kisAuth as unknown as Record<string, unknown>;
    for (const prop of ['accountState', 'token', 'authError'] as const) {
      let currentVal = internalTarget[prop];
      Object.defineProperty(internalTarget, prop, {
        configurable: true,
        enumerable: true,
        get: () => currentVal,
        set: (nextVal: unknown) => {
          internalStateWritesAuth += 1;
          currentVal = nextVal;
        },
      });
    }

    const connSnapAtClose = kisAuth.connection();
    const filesAtClose = existsSync(envAuth.ipcDir) ? readdirSync(envAuth.ipcDir).sort() : [];

    // close() 반환 뒤 mock 서버가 500 응답 및 소켓 파괴 수행 -> 콘솔 로그·관측 콜백·상태 변경·파일 쓰기 모두 0회!
    const { logs: postCloseAuthLogs } = await withCapturedConsole(async () => {
      releaseHeldAuth();
      await assert.rejects(pendingQuote, KisNotSent);
      await new Promise((r) => setTimeout(r, 80));
    });

    assert.equal(cbTripsAfterCloseAuth, 0, 'close() 반환 이후 서킷브레이커 콜백은 0회여야 합니다.');
    assert.equal(postCloseAuthLogs.length, 0, 'close() 반환 이후 콘솔 경고/오류 로그는 0회여야 합니다.');
    assert.equal(internalStateWritesAuth, 0, 'close() 반환 이후 내부 상태 프로퍼티 쓰기는 0회여야 합니다.');
    assert.deepEqual(
      kisAuth.connection(),
      connSnapAtClose,
      'close() 반환 이후 authentication/status 상태 변경은 0회여야 합니다.',
    );
    const filesAfter = existsSync(envAuth.ipcDir) ? readdirSync(envAuth.ipcDir).sort() : [];
    assert.deepEqual(filesAfter, filesAtClose, 'close() 반환 이후 토큰 캐시 파일 생성·교체는 0회여야 합니다.');
  } finally {
    releaseHeldAuth();
    kisAuth.close();
    await mockAuthServer.close();
    envAuth.cleanup();
  }

  // 17-b) 토큰 준비 완료 후 일반 quote(/inquire-price) 보류 상태에서 close() -> 이후 소켓 강제 종료 시 관측 콜백·상태 변경·DB 쓰기 0회!
  const envQuote = createIsolatedIpcDir('kis-ipc-r2-m5-quote-');
  let releaseHeldQuote!: () => void;
  let notifyQuoteArrived!: () => void;
  const quoteArrived = new Promise<void>((r) => {
    notifyQuoteArrived = r;
  });
  const holdQuoteGate = new Promise<void>((r) => {
    releaseHeldQuote = r;
  });

  const mockQuoteServer = await startLocalMockKisServer(async (req, _body, res) => {
    if (req.url === '/oauth2/tokenP') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'tok-m5-ready', expires_in: 3_600 }));
      return;
    }
    if (req.url?.startsWith('/uapi/domestic-stock/v1/quotations/inquire-price')) {
      notifyQuoteArrived();
      await holdQuoteGate;
      res.socket?.destroy();
      return;
    }
    res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
  });

  let cbTripsAfterCloseQuote = 0;
  let closedFlagQuote = false;
  const kisQuote = new KisClient(
    CANARY_CREDS,
    fetch,
    0,
    mockQuoteServer.origin,
    undefined,
    {
      circuitBreakerThreshold: 1,
      onCircuitBreakerTrip: () => {
        if (closedFlagQuote) {
          cbTripsAfterCloseQuote += 1;
        }
      },
      ipc: { ipcDir: envQuote.ipcDir },
    },
  );

  try {
    await kisQuote.ensureToken();
    const dbPath = join(envQuote.ipcDir, 'kis-ipc.sqlite');

    const pendingQ = kisQuote.quote('005930', true);
    pendingQ.catch(() => {});
    await quoteArrived;

    await kisQuote.close();
    closedFlagQuote = true;

    const connSnapAtClose = kisQuote.connection();
    const checkDb = new DatabaseSync(dbPath);
    let updatedBeforeClose = 0;
    try {
      const row = checkDb.prepare('SELECT updated_at_ms FROM kis_ipc_pacing LIMIT 1').get() as
        | { updated_at_ms: number }
        | undefined;
      updatedBeforeClose = row?.updated_at_ms ?? 0;
    } finally {
      checkDb.close();
    }

    const { logs: postCloseQuoteLogs } = await withCapturedConsole(async () => {
      releaseHeldQuote();
      await assert.rejects(pendingQ, KisNotSent);
      await new Promise((r) => setTimeout(r, 80));
    });

    assert.equal(cbTripsAfterCloseQuote, 0, 'close() 반환 이후 quote 실패로 인한 서킷브레이커 콜백은 0회여야 합니다.');
    assert.equal(postCloseQuoteLogs.length, 0, 'close() 반환 이후 콘솔 로그는 0회여야 합니다.');
    assert.deepEqual(kisQuote.connection(), connSnapAtClose, 'close() 반환 이후 상태 변경은 0회여야 합니다.');

    const checkDbAfter = new DatabaseSync(dbPath);
    try {
      const rowAfter = checkDbAfter.prepare('SELECT updated_at_ms FROM kis_ipc_pacing LIMIT 1').get() as
        | { updated_at_ms: number }
        | undefined;
      assert.equal(rowAfter?.updated_at_ms ?? 0, updatedBeforeClose, 'close() 반환 이후 IPC DB 쓰기는 0회여야 합니다.');
    } finally {
      checkDbAfter.close();
    }
  } finally {
    releaseHeldQuote();
    kisQuote.close();
    await mockQuoteServer.close();
    envQuote.cleanup();
  }
});

test('18. R2-m1: +10년 과대 TTL(expiresAtMs) 토큰 캐시 파일은 민감값 없는 안전 경고를 남기고 재사용을 거부해 인메모리 폴백하며 원본 파일은 무단 삭제하지 않는다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r2-min1-');
  mkdirSync(ipcDir, { mode: 0o700 });
  chmodSync(ipcDir, 0o700);

  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const ns = computeKisIpcNamespace('paper', baseOrigin, CANARY_CREDS.key);
  const forgedCanaryToken = 'TOK_FORGED_10YEARS_CANARY_SECRET_9911';
  const seed = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
  });
  assert.equal(seed.writeSharedTokenCache(forgedCanaryToken, 3_600), true);
  const tokenPath = seed.committedTokenFilePath()!;
  assert.ok(tokenPath);
  seed.close();

  const nowMs = Date.now();
  const tenYearsMs = 10 * 365 * 24 * 3_600_000;
  const forgedPayload = JSON.stringify({
    version: 1,
    namespace: ns,
    token: forgedCanaryToken,
    tokenHash: computeKisTokenHash(forgedCanaryToken),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + tenYearsMs,
  });
  writeFileSync(tokenPath, forgedPayload, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);

  let freshTokenIssuedCount = 0;
  const client = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        freshTokenIssuedCount += 1;
        return Response.json({ access_token: 'fresh-inmem-after-10y-reject', expires_in: 3_600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipcDir },
  );

  try {
    const { result: acq, logs } = await withCapturedConsole(() => client.ensureToken());
    assert.equal(
      acq.token,
      'fresh-inmem-after-10y-reject',
      '+10년 과대 TTL 캐시 파일 토큰을 조용히 재사용하면 안 됩니다.',
    );
    assert.equal(acq.source, 'issued');
    assert.equal(freshTokenIssuedCount, 1);

    // 안전 경고 로그 발생 + 민감정보(위조 토큰, appKey, appSecret) 0 노출 확인
    assert.ok(
      logs.some((line) => line.includes('token_file_excessive_ttl')),
      `과대 TTL 거부 안전 경고가 기록되어야 합니다: ${logs.join('\n')}`,
    );
    const joinedLogs = logs.join('\n');
    assert.equal(joinedLogs.includes(forgedCanaryToken), false);
    assert.equal(joinedLogs.includes(CANARY_CREDS.key), false);
    assert.equal(joinedLogs.includes(CANARY_CREDS.secret), false);

    // 원본 파일 무단 삭제·덮어쓰기 0 확인
    assert.equal(existsSync(tokenPath), true, '원본 토큰 캐시 파일을 무단 삭제하면 안 됩니다.');
    assert.equal(
      readFileSync(tokenPath, 'utf8'),
      forgedPayload,
      '비정상 캐시 거부 후 인메모리 폴백 시 원본 파일이 보존되어야 합니다.',
    );
  } finally {
    client.close();
    cleanup();
  }
});

test('19. R3-B1: 주문·취소 POST 본문 송신 개시 후 close()가 호출되면 KisNotSent가 아닌 KisFailure를 던져 PaperBroker 원장 unknown·claim 유지·쿼터 무환급을 보존하고, 송신 전 close()는 KisNotSent를 유지한다', async (t) => {
  const fixedNowMs = Date.parse('2026-12-03T10:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: fixedNowMs });

  const env = createIsolatedIpcDir('kis-ipc-r3-b1-');
  let orderPostCount = 0;
  let cancelPostCount = 0;
  let notifyOrderBodyReceived!: () => void;
  let releaseHeldOrder!: () => void;
  const orderBodyReceived = new Promise<void>((r) => {
    notifyOrderBodyReceived = r;
  });
  const holdOrderGate = new Promise<void>((r) => {
    releaseHeldOrder = r;
  });

  let notifyCancelBodyReceived!: () => void;
  let releaseHeldCancel!: () => void;
  const cancelBodyReceived = new Promise<void>((r) => {
    notifyCancelBodyReceived = r;
  });
  const holdCancelGate = new Promise<void>((r) => {
    releaseHeldCancel = r;
  });

  const mockServer = await startLocalMockKisServer(async (req, bodyText, res) => {
    const url = req.url ?? '';
    if (url === '/oauth2/tokenP') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'tok-r3-b1', expires_in: 3_600 }));
      return;
    }
    if (url.startsWith('/uapi/domestic-stock/v1/trading/inquire-balance')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          rt_cd: '0',
          output1: [],
          output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
        }),
      );
      return;
    }
    if (url.startsWith('/uapi/domestic-stock/v1/quotations/inquire-price')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
      return;
    }
    if (url.startsWith('/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          rt_cd: '0',
          output1: {
            askp1: '71200',
            askp_rsqn1: '500',
            bidp1: '71100',
            bidp_rsqn1: '500',
            total_askp_rsqn: '500',
            total_bidp_rsqn: '500',
            aspr_acpt_hour: '100000',
          },
          output2: { antc_cnpr: '71200' },
        }),
      );
      return;
    }
    if (url.startsWith('/uapi/domestic-stock/v1/trading/inquire-psbl-order')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          rt_cd: '0',
          output: {
            nrcvb_buy_qty: '100',
            nrcvb_buy_amt: '10000000',
            ord_psbl_cash: '10000000',
          },
        }),
      );
      return;
    }
    if (url.startsWith('/uapi/domestic-stock/v1/trading/inquire-daily-ccld')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ rt_cd: '0', output1: [] }));
      return;
    }
    if (url === '/uapi/domestic-stock/v1/trading/order-cash') {
      orderPostCount += 1;
      assert.ok(bodyText.includes('005930'), '주문 POST 본문이 서버에 도착해야 합니다.');
      notifyOrderBodyReceived();
      await holdOrderGate;
      res.socket?.destroy();
      return;
    }
    if (url === '/uapi/domestic-stock/v1/trading/order-rvsecncl') {
      cancelPostCount += 1;
      assert.ok(bodyText.includes('00950'), '취소 POST 본문이 서버에 도착해야 합니다.');
      notifyCancelBodyReceived();
      await holdCancelGate;
      res.socket?.destroy();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  // 19-a) PaperBroker.submit 통합: 주문 POST 본문 수신·보류 상태에서 kis.close() -> 원장 unknown + claim 유지 + 쿼터 환급 0 + 재시도 0 + 관측 콜백 0!
  let cbTripsSubmit = 0;
  const store = new Store(':memory:', { leaseOptions: { leaseDir: join(env.rootDir, 'lease') } });
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      collectedAt: '2026-12-03T08:00:00+09:00',
      sha256: 'a'.repeat(64),
      rows: [
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '전기전자',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  const kisSubmit = new KisClient(
    CANARY_CREDS,
    fetch,
    0,
    mockServer.origin,
    () => fixedNowMs,
    {
      circuitBreakerThreshold: 1,
      onCircuitBreakerTrip: () => {
        cbTripsSubmit += 1;
      },
      ipc: { ipcDir: env.ipcDir, wallNow: () => fixedNowMs },
    },
  );
  const acct = kisSubmit.accountFingerprint();
  store.saveMorning(acct, {
    id: 'morning-r3-b1',
    day: '2026-12-03',
    createdAt: '2026-12-03T08:30:00.000+09:00',
    cutoff: '2026-12-03T08:30:00.000+09:00',
    cash: 10_000_000,
    equity: 10_000_000,
    holdings: [],
    conclusion: '개장 전 기준자산 확인',
    exposureComplete: true,
    universe: 1,
    evaluated: 1,
    watch: [],
    candidates: [],
    retainedCash: 10_000_000,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });

  const paper = new PaperBroker(store, kisSubmit);
  const autoCfg = store.autopilotConfig();

  try {
    const submitPromise = paper.submit(
      {
        requestId: 'req-r3-b1-inflight-close',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 71_200,
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account: acct,
        day: '2026-12-03',
        signalKey: 'sig-r3-b1-inflight-close',
        intent: 'entry',
        assetKind: 'stock',
        policy: autoCfg.policy,
        expectedPolicyRevision: autoCfg.revision,
      },
    );

    await orderBodyReceived;
    await kisSubmit.close();
    releaseHeldOrder();

    const orderResult = await submitPromise;
    assert.equal(orderResult.status, 'unknown', '송신 개시 후 close() 시 주문 원장 상태는 반드시 unknown이어야 합니다.');
    assert.notEqual(orderResult.notSent, true, '송신 개시 후 close()된 주문에 notSent=true가 찍히면 안 됩니다.');
    assert.notEqual(orderResult.quotaRefunded, true, 'unknown 주문은 자율운용 쿼터가 환급되면 안 됩니다.');
    assert.equal(store.hasAutopilotClaim('sig-r3-b1-inflight-close'), true, 'unknown 주문의 autopilot claim이 해제되면 안 됩니다.');
    assert.equal(
      store.autopilotDailyAttemptCount(acct, '2026-12-03', 'entry'),
      1,
      'unknown 주문의 일일 시도 횟수(1)가 0으로 환급되면 안 됩니다.',
    );
    assert.equal(orderPostCount, 1, '주문 POST는 정확히 1회만 전송되고 재시도는 0회여야 합니다.');
    assert.equal(cbTripsSubmit, 0, 'close() 이후 서킷브레이커 관측 콜백은 0회여야 합니다.');

    // 19-b) 직접 KisClient.cancelAll POST도 송신 개시 후 close() 시 !(err instanceof KisNotSent) && err instanceof KisFailure!
    let cbTripsCancel = 0;
    const kisCancel = new KisClient(
      CANARY_CREDS,
      fetch,
      0,
      mockServer.origin,
      () => fixedNowMs,
      {
        circuitBreakerThreshold: 1,
        onCircuitBreakerTrip: () => {
          cbTripsCancel += 1;
        },
        ipc: { ipcDir: env.ipcDir, wallNow: () => fixedNowMs },
      },
    );
    try {
      await kisCancel.ensureToken();
      const cancelPromise = kisCancel.cancelAll('9100', '00950', () => {}, { priority: 'P0' });
      await cancelBodyReceived;
      await kisCancel.close();
      releaseHeldCancel();

      await assert.rejects(cancelPromise, (err: unknown) => {
        assert.equal(err instanceof KisNotSent, false, '송신 개시된 취소 POST가 KisNotSent로 분류되면 안 됩니다.');
        assert.equal(err instanceof KisFailure, true, 'KisFailure로 반환되어야 합니다.');
        return true;
      });
      assert.equal(cancelPostCount, 1);
      assert.equal(cbTripsCancel, 0);
    } finally {
      kisCancel.close();
    }

    // 19-c) 대조군: 송신 전(큐·페이싱 슬롯 대기 중) close() -> KisNotSent, mock 수신 0회, 관측 콜백 0회!
    const beforePostCount = orderPostCount;
    let cbTripsPreSend = 0;
    const kisPreSend = new KisClient(
      CANARY_CREDS,
      fetch,
      5_000,
      mockServer.origin,
      () => fixedNowMs,
      {
        circuitBreakerThreshold: 1,
        onCircuitBreakerTrip: () => {
          cbTripsPreSend += 1;
        },
        ipc: { ipcDir: env.ipcDir, wallNow: () => fixedNowMs },
      },
    );
    try {
      await kisPreSend.quote('005930', true);
      // 직후 주문은 5,000ms 송신 간격으로 인해 아직 fetch 시작 전(큐 대기 중)!
      const preSendSubmit = kisPreSend.submit({
        requestId: 'req-pre-send-close',
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 71_200,
      });
      await new Promise((r) => setTimeout(r, 20));
      await kisPreSend.close();

      await assert.rejects(preSendSubmit, (err: unknown) => err instanceof KisNotSent);
      assert.equal(orderPostCount, beforePostCount, '송신 전 close() 시 mock 서버 주문 수신은 0회여야 합니다.');
      assert.equal(cbTripsPreSend, 0);
    } finally {
      kisPreSend.close();
    }
  } finally {
    t.mock.timers.reset();
    releaseHeldOrder();
    releaseHeldCancel();
    kisSubmit.close();
    store.close();
    await mockServer.close();
    env.cleanup();
  }
});

test('20. R3-M1: DELETE 저널 모드 동시 읽기 트랜잭션으로 SQLite COMMIT 실패 유발 시 미커밋 버전 파일이 즉시 롤백 삭제되어 새 독자 캐시 노출이 0건이며 직전 커밋 버전(v1)은 온전히 보존된다', async () => {
  // 20-a) 최초 게시(v1) 중 DELETE 모드 읽기 잠금으로 COMMIT 실패 -> published=false, DB version=0, 새 독자 miss, 미커밋 파일·임시 파일 0개!
  const env1 = createIsolatedIpcDir('kis-ipc-r3-m1-v0-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const bootstrap1 = new KisIpcCoordinator({
    ipcDir: env1.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
  });
  await bootstrap1.admitPacingRequest('P0', 0).then((tk) => tk.release());
  const dbPath1 = bootstrap1.dbPath;
  bootstrap1.close();

  // 모든 연결이 닫힌 유휴 상태에서 DB를 DELETE 저널 모드로 전환
  const modeSwitch1 = new DatabaseSync(dbPath1);
  modeSwitch1.exec('PRAGMA journal_mode = DELETE;');
  modeSwitch1.close();
  chmodSync(dbPath1, 0o600);

  const writer1 = new KisIpcCoordinator({
    ipcDir: env1.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    busyRetryBudgetMs: 60,
  });

  try {
    const right1 = await writer1.acquireTokenIssueRight();
    assert.equal(right1.kind, 'acquired');

    // DELETE 모드에서 별도 연결이 SHARED 읽기 트랜잭션 유지 -> BEGIN IMMEDIATE는 통과하지만 COMMIT 시 SQLITE_BUSY 유발!
    const readerHold1 = new DatabaseSync(writer1.dbPath);
    try {
      readerHold1.exec('BEGIN');
      readerHold1.prepare('SELECT COUNT(*) FROM kis_ipc_token_locks').get();

      await withCapturedConsole(async () => {
        const pub1 = await right1.completeSuccess('TOK_UNCOMMITTED_V1', 3_600, Date.now());
        assert.equal(pub1.publishedToSharedCache, false, 'COMMIT 실패 시 publishedToSharedCache는 false여야 합니다.');
      });
    } finally {
      try {
        if (readerHold1.isTransaction) readerHold1.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      readerHold1.close();
    }

    const verifyDb1 = new DatabaseSync(writer1.dbPath);
    try {
      const row = verifyDb1
        .prepare('SELECT published_token_version, published_token_hash FROM kis_ipc_token_locks WHERE namespace = ?')
        .get(writer1.namespace) as { published_token_version: number; published_token_hash: string | null };
      assert.equal(row.published_token_version, 0);
      assert.equal(row.published_token_hash, null);
    } finally {
      verifyDb1.close();
    }

    const freshReader1 = new KisIpcCoordinator({
      ipcDir: env1.ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
    });
    try {
      assert.deepEqual(
        freshReader1.readSharedTokenCache(),
        { status: 'missing' },
        'COMMIT 실패한 토큰이 새 독자에게 hit되면 절대 안 됩니다.',
      );
    } finally {
      freshReader1.close();
    }

    const remainingFiles1 = readdirSync(env1.ipcDir).filter(
      (f) => f.startsWith('token-') || f.endsWith('.tmp'),
    );
    assert.deepEqual(remainingFiles1, [], `미커밋 v1 파일 및 .tmp 잔류가 0개여야 합니다: ${remainingFiles1.join(',')}`);
  } finally {
    writer1.close();
    env1.cleanup();
  }

  // 20-b) 직전 정상 v1 커밋 후 만료 -> v2 게시 중 DELETE 모드 COMMIT 실패 -> v2·.tmp 잔류 0개, DB·디스크 모두 v1 완벽 복구!
  const env2 = createIsolatedIpcDir('kis-ipc-r3-m1-v1-keep-');
  let wallMs = 1_770_000_000_000;
  let hostMonoMs = 10_000;
  const seed2 = new KisIpcCoordinator({
    ipcDir: env2.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    wallNow: () => wallMs,
    hostMonotonicNowMs: () => hostMonoMs,
  });
  const rV1 = await seed2.acquireTokenIssueRight();
  assert.equal(rV1.kind, 'acquired');
  const pubV1 = await rV1.completeSuccess('TOK_COMMITTED_V1', 3_600, wallMs);
  assert.equal(pubV1.publishedToSharedCache, true);
  const v1CommittedPath = seed2.committedTokenFilePath()!;
  assert.ok(v1CommittedPath);
  assert.equal(existsSync(v1CommittedPath), true);
  const dbPath2 = seed2.dbPath;
  seed2.close();

  const modeSwitch2 = new DatabaseSync(dbPath2);
  modeSwitch2.exec('PRAGMA journal_mode = DELETE;');
  modeSwitch2.close();
  chmodSync(dbPath2, 0o600);

  const writer2 = new KisIpcCoordinator({
    ipcDir: env2.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    wallNow: () => wallMs,
    hostMonotonicNowMs: () => hostMonoMs,
    busyRetryBudgetMs: 60,
  });

  try {
    // 벽시계를 일시 전진시켜 v2 재발급 락 획득 후 COMMIT 실패 유도
    const v1ValidWallMs = wallMs + 10_000;
    wallMs += 4_000_000;
    hostMonoMs += 4_000_000;

    const rV2 = await writer2.acquireTokenIssueRight();
    assert.equal(rV2.kind, 'acquired');

    const readerHold2 = new DatabaseSync(writer2.dbPath);
    try {
      readerHold2.exec('BEGIN');
      readerHold2.prepare('SELECT COUNT(*) FROM kis_ipc_token_locks').get();

      await withCapturedConsole(async () => {
        const pubV2 = await rV2.completeSuccess('TOK_UNCOMMITTED_V2', 3_600, wallMs);
        assert.equal(pubV2.publishedToSharedCache, false);
      });
    } finally {
      try {
        if (readerHold2.isTransaction) readerHold2.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      readerHold2.close();
    }

    assert.deepEqual(
      readdirSync(env2.ipcDir).filter((f) => f.startsWith(`token-${writer2.namespace}-v2-`)),
      [],
      '미커밋 v2 파일은 즉시 삭제되어야 합니다.',
    );
    assert.equal(readdirSync(env2.ipcDir).filter((f) => f.endsWith('.tmp')).length, 0);
    assert.equal(existsSync(v1CommittedPath), true, '직전 커밋된 v1 파일은 손상 없이 유지되어야 합니다.');

    const freshReader2 = new KisIpcCoordinator({
      ipcDir: env2.ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      wallNow: () => v1ValidWallMs,
    });
    try {
      const hitV1 = freshReader2.readSharedTokenCache(v1ValidWallMs);
      assert.equal(hitV1.status, 'hit');
      if (hitV1.status === 'hit') {
        assert.equal(hitV1.hit.token, 'TOK_COMMITTED_V1');
      }
    } finally {
      freshReader2.close();
    }
  } finally {
    writer2.close();
    env2.cleanup();
  }
});

test('21. R3-M2: 소유자 A가 임대 heartbeat 실행 중 벽시계(Date.now)만 +1시간 급전진해도 호스트 단조 시각 임대로 중복 소유권이 0건 차단되며 사망 PID·단조 만료·재부팅 시에는 즉시 회수된다', async () => {
  assert.ok(readHostMonotonicMs() >= 0);
  assert.ok(readHostBootId().length > 0);

  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r3-m2-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  let sharedWallMs = 1_775_000_000_000;
  let sharedHostMonoMs = 500_000;
  let currentBoot = 'boot-session-1';
  const alivePids = new Set<number>([1001, 1002]);

  const coordA = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'holder-A',
    pid: 1001,
    bootId: currentBoot,
    isProcessAlive: (pid) => alivePids.has(pid),
    getProcessStartTime: () => 'start-same',
    wallNow: () => sharedWallMs,
    hostMonotonicNowMs: () => sharedHostMonoMs,
    tokenLockLeaseMs: 240,
    tokenLockWaitMs: 90,
  });
  const coordB = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'waiter-B',
    pid: 1002,
    bootId: currentBoot,
    isProcessAlive: (pid) => alivePids.has(pid),
    getProcessStartTime: () => 'start-same',
    wallNow: () => sharedWallMs,
    hostMonotonicNowMs: () => sharedHostMonoMs,
    tokenLockLeaseMs: 240,
    tokenLockWaitMs: 90,
  });

  try {
    const rightA = await coordA.acquireTokenIssueRight();
    assert.equal(rightA.kind, 'acquired');

    // 벽시계만 +1시간(+3,600,000ms) 급전진! 호스트 단조 시각은 +40ms만 정상 경과
    sharedWallMs += 3_600_000;
    sharedHostMonoMs += 40;

    // B가 발급권을 요청해도 절대 acquired 되지 않고 LOCK_HELD_ACTIVE 대기 후 타임아웃되어야 함(중복 권한 0건!)
    await assert.rejects(
      coordB.acquireTokenIssueRight({ maxWaitMs: 80 }),
      KisIpcLockHeldTimeoutError,
      '벽시계 +1시간 급전진 시에도 생존 소유자 A의 단조 임대가 유효하므로 B가 중복 소유권을 획득하면 안 됩니다.',
    );

    // A가 정상 완료하면 토큰 게시 성공 & B는 캐시 hit!
    const pubA = await rightA.completeSuccess('TOK_AFTER_WALL_JUMP', 3_600, sharedWallMs);
    assert.equal(pubA.publishedToSharedCache, true);
    const hitB = await coordB.acquireTokenIssueRight();
    assert.equal(hitB.kind, 'cached');
    if (hitB.kind === 'cached') {
      assert.equal(hitB.hit.token, 'TOK_AFTER_WALL_JUMP');
    }

    // 2) 사망 PID(ESRCH) 및 재부팅(boot_id 불일치) 즉시 회수 검증
    sharedWallMs += 4_000_000; // 토큰 만료 및 1분 쿨다운 경과
    sharedHostMonoMs += 70_000;
    const rightA2 = await coordA.acquireTokenIssueRight();
    assert.equal(rightA2.kind, 'acquired');
    rightA2.dispose();

    // A의 PID(1001)가 사망(ESRCH)하면 단조 임대가 남아 있어도 B가 즉시 회수!
    alivePids.delete(1001);
    const rightBRecovered = await coordB.acquireTokenIssueRight({ maxWaitMs: 80 });
    assert.equal(rightBRecovered.kind, 'acquired');
    rightBRecovered.dispose();

    // 재부팅(새 bootId)된 코디네이터 C는 B의 이전 부팅 락을 즉시 회수!
    currentBoot = 'boot-session-2-after-reboot';
    const coordC = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'reboot-C',
      pid: 1003,
      bootId: currentBoot,
      isProcessAlive: () => true,
      wallNow: () => sharedWallMs,
      hostMonotonicNowMs: () => 1_000,
      tokenLockLeaseMs: 240,
    });
    try {
      const rightC = await coordC.acquireTokenIssueRight({ maxWaitMs: 80 });
      assert.equal(rightC.kind, 'acquired');
      await rightC.completeFailure({ transportStarted: false, isRateLimited133: false });
    } finally {
      coordC.close();
    }
  } finally {
    coordA.close();
    coordB.close();
    cleanup();
  }
});

test('22. R3-M3: 정상 정책 송신 간격(1100 + 30000ms = 31100ms) 예약은 기본 1100ms 타 코디네이터 입장 시에도 축소 없이 보존되며 +1시간 오염 시각만 전역 정책 상한으로 보정된다', async () => {
  assert.equal(POLICY_MAX_EXTRA_SPACING_MS, 30_000);
  assert.ok(DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS >= 31_100);

  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r3-m3-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  let wallMs = 1_780_000_000_000;
  let monoMs = 10_000;

  const coordPolicyMax = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'policy-31100',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });
  const coordDefault = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'default-1100',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });

  try {
    // 1) 코디네이터 A가 합법적인 정책 최대 간격(1,100 + 30,000 = 31,100ms)으로 슬롯 소비
    const ticketA = await coordPolicyMax.admitPacingRequest('P1', 31_100);
    await coordPolicyMax.waitForTransmitSlot('P1', 31_100, ticketA);
    await ticketA.release();

    const readNextSlot = (): number => {
      const db = new DatabaseSync(coordPolicyMax.dbPath);
      try {
        const row = db
          .prepare('SELECT next_slot_at_ms FROM kis_ipc_pacing WHERE namespace = ?')
          .get(coordPolicyMax.namespace) as { next_slot_at_ms: number };
        return row.next_slot_at_ms;
      } finally {
        db.close();
      }
    };

    assert.equal(
      readNextSlot(),
      wallMs + 31_100,
      '정책 허용 간격(31,100ms)이 5,000ms로 잘리지 않고 DB에 그대로 기록되어야 합니다.',
    );

    // 2) 기본 간격(1,100ms)인 코디네이터 B가 입장해 읽고 쓰더라도 31,100ms 슬롯이 축소되지 않고 그대로 보존!
    const ticketB = await coordDefault.admitPacingRequest('P1', 1_100);
    assert.equal(
      readNextSlot(),
      wallMs + 31_100,
      '기본 1,100ms 코디네이터가 입장해도 기존 31,100ms 예약 시각이 축소되면 안 됩니다.',
    );
    await ticketB.release();

    // 3) 반면 +3,600,000ms(+1시간) 비정상 오염 미래 시각은 첫 접근에서 전역 정책 상한(DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS)으로 즉시 보정!
    const rawDb = new DatabaseSync(coordDefault.dbPath);
    try {
      rawDb
        .prepare('UPDATE kis_ipc_pacing SET next_slot_at_ms = ?, high_prio_next_slot_at_ms = ? WHERE namespace = ?')
        .run(wallMs + 3_600_000, wallMs + 3_600_000, coordDefault.namespace);
    } finally {
      rawDb.close();
    }

    const ticketC = await coordDefault.admitPacingRequest('P0', 1_100);
    await ticketC.release();
    assert.equal(
      readNextSlot(),
      wallMs + DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS,
      '+1시간 오염 시각은 전역 정책 상한(37,600ms)으로 즉시 보정되어야 합니다.',
    );
  } finally {
    coordPolicyMax.close();
    coordDefault.close();
    cleanup();
  }
});

test('23. R3-M4: IPC 활성 + 기본 대기 설정 + 실시간 단조 시계에서 동일 클라이언트 P0 4건·P1 4건·P3 1건 aging 시나리오가 거절 0건으로 완주하고 레인별 FIFO를 보존한다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r3-m4-aging-');
  let gated = false;
  let releaseHolder!: () => void;
  const holderGate = new Promise<void>((r) => {
    releaseHolder = r;
  });
  const trace: string[] = [];

  const client = new KisClient(
    CANARY_CREDS,
    async (url, init) => {
      const u = String(url);
      if (u.endsWith('/oauth2/tokenP')) {
        return Response.json({ access_token: 'tok-r3-m4', expires_in: 3_600 });
      }
      if (gated) {
        gated = false;
        await holderGate;
      }
      if (u.includes('order-rvsecncl')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { ORGN_ODNO?: string };
        trace.push(`P0:${body.ORGN_ODNO}`);
        return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('order-cash')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { ORD_UNPR?: string };
        trace.push(`P1:${body.ORD_UNPR}`);
        return Response.json({ rt_cd: '0', output: { ODNO: '2', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('inquire-daily-itemchartprice')) {
        trace.push('P3');
        return Response.json(SAMPLE_BARS_RESPONSE);
      }
      trace.push('INIT');
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    10,
    undefined,
    undefined,
    {
      // 실시간 단조 시계(기본값) + 기본 IPC 대기 설정 + PR-1A aging 파라미터
      starvationSkipLimit: 3,
      maxConsecutiveP0Burst: 3,
      starvationAgingMs: 5_000,
      ipc: {
        ipcDir,
      },
    },
  );

  try {
    await client.quote('005930', true);
    trace.length = 0;
    gated = true;

    const holder = client.quote('005930', true);
    await new Promise((r) => setTimeout(r, 20));

    // 동일 클라이언트에 P3 1건 + P0 4건 + P1 4건 동시 유입
    const p3Task = client.bars('005930', { fresh: true });
    const p0Tasks = Array.from({ length: 4 }, (_, i) =>
      client.cancelAll(String(i + 1), '1', () => {}, { priority: 'P0' }),
    );
    const p1Tasks = Array.from({ length: 4 }, (_, i) =>
      client.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000 + i * 100,
      }),
    );

    await new Promise((r) => setTimeout(r, 30));
    releaseHolder();

    // 거절 0건으로 9건 전원 정상 완료되어야 함!
    await Promise.all([holder, p3Task, ...p0Tasks, ...p1Tasks]);

    assert.equal(trace.length, 10, `초기 홀더 1건 + 대기 9건 = 총 10건이 거절 0건으로 모두 송신되어야 합니다: ${trace.join(', ')}`);
    assert.deepEqual(
      trace.slice(0, 4),
      ['INIT', 'P0:1', 'P0:2', 'P0:3'],
      '홀더 직후 최초 P0 burst 3건이 지연 없이 최우선 실행되어야 합니다.',
    );

    const p3Idx = trace.indexOf('P3');
    const lastP1Idx = trace.findLastIndex((x) => x.startsWith('P1:'));
    assert.ok(p3Idx > 0 && p3Idx < lastP1Idx, `P3(index=${p3Idx})가 기아 승격되어 마지막 P1(index=${lastP1Idx})보다 먼저 실행되어야 합니다.`);

    // 동일 레인 내부 FIFO 보존 검증
    assert.deepEqual(
      trace.filter((x) => x.startsWith('P0:')),
      ['P0:1', 'P0:2', 'P0:3', 'P0:4'],
    );
    assert.deepEqual(
      trace.filter((x) => x.startsWith('P1:')),
      ['P1:70000', 'P1:70100', 'P1:70200', 'P1:70300'],
    );
  } finally {
    releaseHolder();
    client.close();
    cleanup();
  }
});

test('24. R3-m1: 단독 공유 토큰 대기자(P3)가 실제 tokenP 송신 시작 전 취소되면 AUTH 큐 예약·heartbeat·토큰 락이 즉시 정리되어 mock tokenP는 0회이며, P0가 합류한 상태에서는 정상 1회 완료된다', async () => {
  // 24-a) 단독 P3가 IPC 송신 슬롯 대기 중 abort -> tokenP === 0, heartbeat === 0, 토큰 락 즉시 반납!
  const env1 = createIsolatedIpcDir('kis-ipc-r3-min1-solo-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  let tokenPCalls1 = 0;

  // 선행 피어가 공유 슬롯을 +350ms 뒤로 잡아두어 AUTH가 토큰 락 획득 후 IPC 슬롯을 기다리게 구성
  const peerSlotSetter = new KisIpcCoordinator({
    ipcDir: env1.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'slot-setter',
  });
  const preTicket = await peerSlotSetter.admitPacingRequest('P0', 350);
  await peerSlotSetter.waitForTransmitSlot('P0', 350, preTicket);
  await preTicket.release();
  peerSlotSetter.close();

  const client1 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        tokenPCalls1 += 1;
        return Response.json({ access_token: 'should-not-be-called', expires_in: 3_600 });
      }
      return Response.json(SAMPLE_BARS_RESPONSE);
    },
    350,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env1.ipcDir,
        tokenLockLeaseMs: 180,
      },
    },
  );

  try {
    const p3Abort = new AbortController();
    const p3Promise = client1.bars('005930', { fresh: true, signal: p3Abort.signal });
    // 토큰 락 획득 및 AUTH 슬롯 대기 진입 대기(45ms < 350ms이므로 아직 tokenP fetch 전!)
    await new Promise((r) => setTimeout(r, 45));

    p3Abort.abort(new DOMException('solo-p3-cancelled', 'AbortError'));
    await assert.rejects(p3Promise, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');

    const internalCoord = (client1 as unknown as { ipcCoordinator: KisIpcCoordinator }).ipcCoordinator;
    assert.equal(internalCoord.activeHeartbeatCount(), 0, '마지막 대기자 취소 즉시 heartbeat는 0개여야 합니다.');

    // 락 반납 비동기 정리가 끝난 뒤 owner_id === null 및 슬롯 시각(400ms) 경과 후에도 mock tokenP === 0회 검증!
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(tokenPCalls1, 0, '송신 전 모든 대기자가 취소되면 mock /oauth2/tokenP는 0회여야 합니다.');
    assert.equal(internalCoord.activeTimerCount(), 0, '잔류 타이머가 0개여야 합니다.');

    const checkDb = new DatabaseSync(internalCoord.dbPath);
    try {
      const row = checkDb
        .prepare('SELECT owner_id FROM kis_ipc_token_locks WHERE namespace = ?')
        .get(internalCoord.namespace) as { owner_id: string | null } | undefined;
      assert.equal(row?.owner_id ?? null, null, '보유 중이던 IPC 토큰 락도 반납되어야 합니다.');
    } finally {
      checkDb.close();
    }
  } finally {
    client1.close();
    env1.cleanup();
  }

  // 24-b) P3 + P0 합류 후 P3만 송신 전 abort -> waiterCount === 1 유지로 tokenP 1회 발급 & P0 정상 완료!
  const env2 = createIsolatedIpcDir('kis-ipc-r3-min1-joined-');
  let tokenPCalls2 = 0;

  const peerSlotSetter2 = new KisIpcCoordinator({
    ipcDir: env2.ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'slot-setter-2',
  });
  const preTicket2 = await peerSlotSetter2.admitPacingRequest('P0', 180);
  await peerSlotSetter2.waitForTransmitSlot('P0', 180, preTicket2);
  await preTicket2.release();
  peerSlotSetter2.close();

  const client2 = new KisClient(
    CANARY_CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/oauth2/tokenP')) {
        tokenPCalls2 += 1;
        return Response.json({ access_token: 'tok-joined-p0-ok', expires_in: 3_600 });
      }
      if (u.includes('/order-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '9501', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      return Response.json(SAMPLE_BARS_RESPONSE);
    },
    60,
    undefined,
    undefined,
    {
      ipc: {
        ipcDir: env2.ipcDir,
        tokenLockLeaseMs: 180,
      },
    },
  );

  try {
    const p3Abort2 = new AbortController();
    const p3Promise2 = client2.bars('005930', { fresh: true, signal: p3Abort2.signal });
    await new Promise((r) => setTimeout(r, 30));

    // P0 합류 후 P3만 abort!
    const p0Promise2 = client2.cancelAll('9500', '00950', () => {}, { priority: 'P0' });
    await new Promise((r) => setTimeout(r, 15));
    p3Abort2.abort(new DOMException('p3-abort-with-p0-waiting', 'AbortError'));

    await assert.rejects(p3Promise2, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
    await p0Promise2;
    assert.equal(tokenPCalls2, 1, 'P0 대기자가 남아 있으면 tokenP가 정확히 1회 발급되어 P0가 완료되어야 합니다.');
  } finally {
    client2.close();
    env2.cleanup();
  }
});

test('25. R4-B1: 주문·취소 POST 수신 완료 후 (1) abort()->close(), (2) close()->abort(), (3) abort() 단독 3경우 모두 KisNotSent가 아닌 KisFailure를 반환하고 재전송·관측콜백이 0회이며, 송신 전 abort()만 KisNotSent를 반환한다', async () => {
  type RaceMode = 'abort_then_close' | 'close_then_abort' | 'abort_only';
  const modes: RaceMode[] = ['abort_then_close', 'close_then_abort', 'abort_only'];

  for (const opKind of ['submit', 'cancelAll'] as const) {
    for (const mode of modes) {
      const env = createIsolatedIpcDir(`kis-ipc-r4-b1-${opKind}-${mode}-`);
      let postCount = 0;
      let notifyPostArrived!: () => void;
      let releaseServerHold!: () => void;
      const postArrived = new Promise<void>((r) => {
        notifyPostArrived = r;
      });
      const holdServerGate = new Promise<void>((r) => {
        releaseServerHold = r;
      });

      const mockServer = await startLocalMockKisServer(async (req, bodyText, res) => {
        const url = req.url ?? '';
        if (url === '/oauth2/tokenP') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ access_token: `tok-r4-b1-${opKind}-${mode}`, expires_in: 3_600 }));
          return;
        }
        if (url === '/uapi/domestic-stock/v1/trading/order-cash' || url === '/uapi/domestic-stock/v1/trading/order-rvsecncl') {
          postCount += 1;
          assert.ok(bodyText.length > 0, '비멱등 POST 본문이 서버에 완전히 수신되어야 합니다.');
          notifyPostArrived();
          await holdServerGate;
          res.socket?.destroy();
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
      });

      let cbTrips = 0;
      let logCallsAfterClose = 0;
      let closeTriggered = false;
      const origErr = console.error;
      const origWarn = console.warn;
      console.error = (...args: unknown[]) => {
        if (closeTriggered) logCallsAfterClose += 1;
        else origErr(...args);
      };
      console.warn = (...args: unknown[]) => {
        if (closeTriggered) logCallsAfterClose += 1;
        else origWarn(...args);
      };
      const client = new KisClient(
        CANARY_CREDS,
        fetch,
        0,
        mockServer.origin,
        undefined,
        {
          circuitBreakerThreshold: 1,
          onCircuitBreakerTrip: () => {
            cbTrips += 1;
          },
          ipc: {
            ipcDir: env.ipcDir,
          },
        },
      );

      try {
        await client.ensureToken();
        const ctrl = new AbortController();
        const actionPromise =
          opKind === 'submit'
            ? client.submit(
                {
                  requestId: randomUUID(),
                  code: '005930',
                  side: 'buy',
                  qty: 1,
                  price: 71_000,
                },
                undefined,
                { signal: ctrl.signal },
              )
            : client.cancelAll('9901', '00950', () => {}, { signal: ctrl.signal });

        await postArrived;

        // 같은 실행 턴에서 정확히 지시된 순서로 경합 유발!
        if (mode === 'abort_then_close') {
          ctrl.abort(new DOMException('caller-abort-first', 'AbortError'));
          closeTriggered = true;
          await client.close();
        } else if (mode === 'close_then_abort') {
          closeTriggered = true;
          const closePromise = client.close();
          ctrl.abort(new DOMException('caller-abort-second', 'AbortError'));
          await closePromise;
        } else {
          ctrl.abort(new DOMException('caller-abort-only', 'AbortError'));
        }

        let caught: unknown;
        try {
          await actionPromise;
          assert.fail(`${opKind}/${mode}: 예외가 발생해야 합니다.`);
        } catch (err) {
          caught = err;
        }

        releaseServerHold();
        await new Promise((r) => setTimeout(r, 30));

        assert.equal(
          caught instanceof KisNotSent,
          false,
          `${opKind}/${mode}: 송신 개시 후에는 절대 KisNotSent로 오분류되면 안 됩니다: ${String(caught)}`,
        );
        assert.equal(
          caught instanceof KisFailure,
          true,
          `${opKind}/${mode}: 송신 개시 후에는 반드시 KisFailure를 보존해야 합니다: ${String(caught)}`,
        );
        assert.equal(postCount, 1, `${opKind}/${mode}: mock POST 수신은 정확히 1회(재전송 0회)여야 합니다.`);
        assert.equal(cbTrips, 0, `${opKind}/${mode}: 관측 서킷 콜백은 0회여야 합니다.`);
        assert.equal(logCallsAfterClose, 0, `${opKind}/${mode}: close() 이후 오류·경고 로그는 0회여야 합니다.`);
      } finally {
        console.error = origErr;
        console.warn = origWarn;
        releaseServerHold();
        await client.close();
        await mockServer.close();
        env.cleanup();
      }
    }

    // 대조군: 송신 개시 전(큐 대기 중 및 사전 취소) abort()는 KisNotSent + mock 수신 0회!
    const preEnv = createIsolatedIpcDir(`kis-ipc-r4-b1-pre-${opKind}-`);
    let prePostCount = 0;
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });

    const preClient = new KisClient(
      CANARY_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: `tok-pre-${opKind}`, expires_in: 3_600 });
        }
        if (u.includes('/order-cash') || u.includes('/order-rvsecncl')) {
          prePostCount += 1;
          return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '00950' } });
        }
        await blockerGate;
        return Response.json(SAMPLE_QUOTE_RESPONSE);
      },
      0,
      undefined,
      undefined,
      { ipc: { ipcDir: preEnv.ipcDir } },
    );

    try {
      await preClient.ensureToken();

      // (a) 이미 취소된 signal 전달 시 즉시 KisNotSent + 수신 0회
      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new DOMException('pre-aborted', 'AbortError'));
      await assert.rejects(
        opKind === 'submit'
          ? preClient.submit(
              { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
              undefined,
              { signal: alreadyAborted.signal },
            )
          : preClient.cancelAll('9902', '00950', () => {}, { signal: alreadyAborted.signal }),
        (err: unknown) => err instanceof KisNotSent,
      );
      assert.equal(prePostCount, 0);

      // (b) 직렬 큐 대기 중(transportStarted === false) abort() -> KisNotSent + 수신 0회
      const holderQuote = preClient.quote('005930', true);
      await new Promise((r) => setTimeout(r, 15));

      const queuedCtrl = new AbortController();
      const queuedAction =
        opKind === 'submit'
          ? preClient.submit(
              { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
              undefined,
              { signal: queuedCtrl.signal },
            )
          : preClient.cancelAll('9903', '00950', () => {}, { signal: queuedCtrl.signal });
      await new Promise((r) => setTimeout(r, 10));
      queuedCtrl.abort(new DOMException('queued-abort', 'AbortError'));

      await assert.rejects(queuedAction, (err: unknown) => err instanceof KisNotSent);
      releaseBlocker();
      await holderQuote;
      assert.equal(prePostCount, 0, `${opKind}: 송신 전 취소된 요청은 mock POST 수신이 0회여야 합니다.`);
    } finally {
      releaseBlocker();
      preClient.close();
      preEnv.cleanup();
    }
  }
});

test('26. R4-M1: T1(v1) 무효화 COMMIT 직후·사후 정리 직전에 자식 프로세스가 T2(v2)를 게시해도 v2가 보존되고, v2 게시 정리 직전 v3 게시 시에도 v3가 보존되어 새 독자가 즉시 HIT한다', async () => {
  const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r4-m1-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const tok1 = 'tok_r4_m1_v1_valid_secret_token_value';
  const tok2 = 'tok_r4_m1_v2_child_published_token_val';
  const tok3 = 'tok_r4_m1_v3_concurrent_successor_val';

  // 자식 프로세스용 게시 스크립트 준비(부모 사후 정리 직전 OS 별도 프로세스로 후임 버전 커밋!)
  const childPublisherScript = join(rootDir, 'child-publish-token.ts');
  writeFileSync(
    childPublisherScript,
    `import { KisIpcCoordinator } from '${ resolve(REPO_ROOT, 'server/kis-ipc.ts').replaceAll('\\', '/') }';
const ipcDir = process.env.TEST_IPC_DIR!;
const baseOrigin = process.env.TEST_BASE_ORIGIN!;
const appKey = process.env.TEST_APP_KEY!;
const tokenValue = process.env.TEST_TOKEN_VALUE!;
const coord = new KisIpcCoordinator({ ipcDir, baseOrigin, appKey, instanceId: 'child-' + process.pid });
const ok = coord.writeSharedTokenCache(tokenValue, 3600);
coord.close();
if (!ok) {
  console.error('child writeSharedTokenCache failed');
  process.exit(2);
}
process.exit(0);
`,
    { mode: 0o600 },
  );

  const runChildPublishSync = (tokenValue: string) => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TEST_IPC_DIR: ipcDir,
      TEST_BASE_ORIGIN: baseOrigin,
      TEST_APP_KEY: CANARY_CREDS.key,
      TEST_TOKEN_VALUE: tokenValue,
    };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.PLAYWRIGHT_TEST;
    const res = spawnSync(process.execPath, ['--import', 'tsx', childPublisherScript], {
      cwd: REPO_ROOT,
      env: childEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `자식 프로세스 토큰 게시 실패: ${res.stderr}`);
  };

  let hookPhase: 'none' | 'on_invalidate_v1_publish_v2' | 'on_publish_v2_publish_v3' = 'none';

  const parentCoord = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'parent-r4-m1',
    onBeforePostCommitCleanup: (info) => {
      if (hookPhase === 'on_invalidate_v1_publish_v2' && info.kind === 'invalidate' && info.version === 1) {
        hookPhase = 'none';
        runChildPublishSync(tok2);
      } else if (hookPhase === 'on_publish_v2_publish_v3' && info.kind === 'publish') {
        hookPhase = 'none';
        runChildPublishSync(tok3);
      }
    },
  });

  try {
    // 1) T1(v1) 초기 게시 확인
    assert.equal(parentCoord.writeSharedTokenCache(tok1, 3_600), true);
    const v1Path = parentCoord.committedTokenFilePath()!;
    assert.ok(v1Path);
    assert.equal(existsSync(v1Path), true);

    // 2) T1(v1) 무효화 COMMIT 직후·부모 사후 정리 직전 자식 프로세스가 T2(v2) 게시!
    hookPhase = 'on_invalidate_v1_publish_v2';
    const invRes = await parentCoord.invalidateSharedTokenIfMatch(tok1);
    assert.equal(invRes.invalidated, true);
    const v2Path = parentCoord.committedTokenFilePath()!;
    assert.ok(v2Path);

    // 부모의 무효화 사후 정리 완료 후: v1은 삭제되고, 후임 v2는 DB 포인터·0600 파일·독자 캐시 HIT 모두 온전히 보존!
    assert.equal(existsSync(v1Path), false, '폐기된 v1 파일은 삭제되어야 합니다.');
    assert.equal(existsSync(v2Path), true, '무효화 COMMIT 직후 자식이 게시한 v2 파일은 절대 삭제되면 안 됩니다.');
    assert.equal(lstatSync(v2Path).mode & 0o777, 0o600, 'v2 파일 권한은 0600을 유지해야 합니다.');

    const inspectDb = new DatabaseSync(parentCoord.dbPath);
    try {
      const row = inspectDb
        .prepare('SELECT token_seq, published_token_version FROM kis_ipc_token_locks WHERE namespace = ?')
        .get(parentCoord.namespace) as { token_seq: number; published_token_version: number };
      assert.equal(row.published_token_version, 2, 'DB의 published_token_version은 2여야 합니다.');
      assert.equal(row.token_seq, 2, '무효화 후에도 token_seq는 단조 증가하여 2여야 합니다.');
    } finally {
      inspectDb.close();
    }

    const readerAfterInv = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'reader-after-v1-inv',
    });
    try {
      const hit2 = readerAfterInv.readSharedTokenCache();
      assert.equal(hit2.status, 'hit', '새 독자는 T2(v2) 캐시 HIT를 받아야 합니다.');
      if (hit2.status === 'hit') {
        assert.equal(hit2.hit.token, tok2);
      }
    } finally {
      readerAfterInv.close();
    }

    // 3) 부모가 다음 버전(v3)을 게시하면서 COMMIT 직후·사후 정리 직전에 자식이 후임(v4)을 게시하더라도 v4 보존!
    const tokParentV3 = 'tok_r4_m1_parent_v3_intermediate_val';
    hookPhase = 'on_publish_v2_publish_v3';
    assert.equal(parentCoord.writeSharedTokenCache(tokParentV3, 3_600), true);
    const v4Path = parentCoord.committedTokenFilePath()!;
    assert.ok(v4Path);

    assert.equal(existsSync(v2Path), false, 'v3 게시 정리는 엄격히 작은 구 버전(v2 < 3)만 삭제해야 합니다.');
    assert.equal(existsSync(v4Path), true, 'v3 게시 정리 직전 커밋된 후임 버전(v4 > 3)은 절대 삭제되면 안 됩니다.');
    assert.equal(lstatSync(v4Path).mode & 0o777, 0o600);

    const readerAfterPub = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'reader-after-v3-pub',
    });
    try {
      const hit4 = readerAfterPub.readSharedTokenCache();
      assert.equal(hit4.status, 'hit', '후임 v4가 온전히 보존되어 새 독자 캐시 HIT가 성공해야 합니다.');
      if (hit4.status === 'hit') {
        assert.equal(hit4.hit.token, tok3);
      }
    } finally {
      readerAfterPub.close();
    }
  } finally {
    parentCoord.close();
    cleanup();
  }
});

test('27. R4-M2: 소유자 A(tokenLockLeaseMs=1200ms, heartbeat 활성) 보유 중 짧은 설정 독자 B(tokenLockLeaseMs=80ms)가 입장해도 A의 임대가 단축되지 않고 150ms+ 경과 후에도 중복 발급권이 0건이며, +1시간 오염만 전역 정책 상한(150,000ms)으로 보정된다', async () => {
  assert.equal(POLICY_MAX_TOKEN_LOCK_LEASE_MS, 150_000);

  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r4-m2-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';

  const ownerA = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'owner-a-1200ms',
    tokenLockLeaseMs: 1_200,
  });
  const shortReaderB = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'reader-b-80ms',
    tokenLockLeaseMs: 80,
  });

  try {
    const rightA = await ownerA.acquireTokenIssueRight();
    assert.equal(rightA.kind, 'acquired');

    const readLockRow = () => {
      const db = new DatabaseSync(ownerA.dbPath);
      try {
        return db
          .prepare('SELECT owner_id, lease_expires_mono_ms, lease_expires_at_ms FROM kis_ipc_token_locks WHERE namespace = ?')
          .get(ownerA.namespace) as {
          owner_id: string | null;
          lease_expires_mono_ms: number;
          lease_expires_at_ms: number;
        };
      } finally {
        db.close();
      }
    };

    const beforeB = readLockRow();
    assert.equal(beforeB.owner_id, 'owner-a-1200ms');

    // 짧은 임대 설정(80ms)인 독자 B가 180ms(> 150ms, > 94ms) 동안 반복 폴링하며 진입 시도!
    const startedMs = performance.now();
    await assert.rejects(
      shortReaderB.acquireTokenIssueRight({ maxWaitMs: 180 }),
      (err: unknown) => err instanceof KisIpcLockHeldTimeoutError,
      '150ms 이상 경과하더라도 독자 B(80ms)가 소유자 A(1200ms)의 임대를 단축해 중복 발급권을 얻으면 안 됩니다.',
    );
    const elapsedMs = performance.now() - startedMs;
    assert.ok(elapsedMs >= 150, `실측 대기 시간이 150ms 이상이어야 합니다(실측: ${elapsedMs.toFixed(1)}ms)`);

    const afterB = readLockRow();
    assert.equal(afterB.owner_id, 'owner-a-1200ms', '소유자 A의 락 소유권이 유지되어야 합니다.');
    assert.ok(
      afterB.lease_expires_mono_ms >= beforeB.lease_expires_mono_ms,
      `독자 B 입장 후에도 소유자 A의 lease_expires_mono_ms(${afterB.lease_expires_mono_ms})가 초기치(${beforeB.lease_expires_mono_ms}) 미만으로 단축되면 안 됩니다.`,
    );

    if (rightA.kind === 'acquired') {
      const pub = await rightA.completeSuccess('tok_r4_m2_owner_a_completed_ok', 3_600, Date.now());
      assert.equal(pub.publishedToSharedCache, true);
    }

    // 대조군: +3,600,000ms(+1시간) 비정상 오염 lease_expires_mono_ms / lease_expires_at_ms는 전역 정책 상한(150,000ms)으로 보정!
    let fixedWall = 1_785_000_000_000;
    let fixedHostMono = 500_000;
    const clampVerifier = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'clamp-verifier-80ms',
      tokenLockLeaseMs: 80,
      wallNow: () => fixedWall,
      hostMonotonicNowMs: () => fixedHostMono,
      bootId: 'boot-r4-m2-clamp',
    });

    try {
      const corruptDb = new DatabaseSync(ownerA.dbPath);
      try {
        corruptDb
          .prepare(
            `UPDATE kis_ipc_token_locks
                SET owner_id = 'live-peer-corrupt-horizon',
                    pid = ?,
                    process_start_time = NULL,
                    boot_id = 'boot-r4-m2-clamp',
                    lease_expires_mono_ms = ?,
                    lease_expires_at_ms = ?
              WHERE namespace = ?`,
          )
          .run(process.pid, fixedHostMono + 3_600_000, fixedWall + 3_600_000, ownerA.namespace);
      } finally {
        corruptDb.close();
      }

      // 캐시를 비워 락 테이블 정규화 경로를 직접 통과시킴
      const clearCacheDb = new DatabaseSync(ownerA.dbPath);
      try {
        clearCacheDb
          .prepare('UPDATE kis_ipc_token_locks SET published_token_version = 0, published_token_id = NULL, published_token_hash = NULL, token_version = 0, token_hash = NULL WHERE namespace = ?')
          .run(ownerA.namespace);
      } finally {
        clearCacheDb.close();
      }

      await assert.rejects(
        clampVerifier.acquireTokenIssueRight({ maxWaitMs: 30 }),
        KisIpcLockHeldTimeoutError,
      );

      const clampedRow = readLockRow();
      assert.equal(
        clampedRow.lease_expires_mono_ms,
        fixedHostMono + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
        '+1시간 오염 lease_expires_mono_ms는 독자의 80ms가 아니라 POLICY_MAX_TOKEN_LOCK_LEASE_MS(150,000ms)로 보정되어야 합니다.',
      );
      assert.equal(
        clampedRow.lease_expires_at_ms,
        fixedWall + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
        '+1시간 오염 lease_expires_at_ms도 POLICY_MAX_TOKEN_LOCK_LEASE_MS(150,000ms)로 보정되어야 합니다.',
      );
    } finally {
      clampVerifier.close();
    }
  } finally {
    ownerA.close();
    shortReaderB.close();
    cleanup();
  }
});

test('28. R4-M3: 선행 P0가 정상 정책 간격 31,100ms를 예약한 상태에서 기본값 독자와 명시 4,000ms 독자 모두 신규 P3를 즉시 lookahead_exceeded(KisNotSent)로 거절하고 31,100ms 예약을 그대로 보존한다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r4-m3-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const wallMs = 1_790_000_000_000;
  const monoMs = 20_000;

  const p0Writer = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'p0-writer-31100',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });
  const defaultReader = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'default-lookahead-reader',
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });
  const explicit4000Reader = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'explicit-4000-reader',
    maxLowPriorityLookaheadMs: 4_000,
    wallNow: () => wallMs,
    monotonicNow: () => monoMs,
  });

  let transportCalls = 0;
  const defaultClient = new KisClient(
    CANARY_CREDS,
    async () => {
      transportCalls += 1;
      return Response.json(SAMPLE_BARS_RESPONSE);
    },
    1_100,
    baseOrigin,
    () => wallMs,
    {
      monotonicNow: () => monoMs,
      ipc: {
        ipcDir,
        wallNow: () => wallMs,
      },
    },
  );
  const explicit4000Client = new KisClient(
    CANARY_CREDS,
    async () => {
      transportCalls += 1;
      return Response.json(SAMPLE_BARS_RESPONSE);
    },
    1_100,
    baseOrigin,
    () => wallMs,
    {
      monotonicNow: () => monoMs,
      ipc: {
        ipcDir,
        maxLowPriorityLookaheadMs: 4_000,
        wallNow: () => wallMs,
      },
    },
  );

  try {
    // 1) P0가 합법적인 정책 간격 31,100ms를 예약
    const p0Ticket = await p0Writer.admitPacingRequest('P0', 31_100);
    await p0Writer.waitForTransmitSlot('P0', 31_100, p0Ticket);
    await p0Ticket.release();

    const readNextSlot = (): number => {
      const db = new DatabaseSync(p0Writer.dbPath);
      try {
        const row = db
          .prepare('SELECT next_slot_at_ms FROM kis_ipc_pacing WHERE namespace = ?')
          .get(p0Writer.namespace) as { next_slot_at_ms: number };
        return row.next_slot_at_ms;
      } finally {
        db.close();
      }
    };
    assert.equal(readNextSlot(), wallMs + 31_100);

    // 2) 기본값 독자 신규 P3 -> 즉시 lookahead_exceeded 거절 (코디네이터 및 KisClient 동일!)
    await assert.rejects(
      defaultReader.admitPacingRequest('P3', 1_100),
      (err: unknown) =>
        err instanceof KisIpcLowPriorityRejectedError && err.reasonCode === 'lookahead_exceeded',
      '기본값 독자도 31,100ms 선행 예약 앞에서는 신규 P3를 즉시 lookahead_exceeded로 거절해야 합니다.',
    );
    await assert.rejects(
      defaultClient.bars('005930', { fresh: true }),
      (err: unknown) => err instanceof KisNotSent && err.kind === 'rate-limit',
      '기본값 KisClient 신규 P3는 입장 전 KisNotSent(rate-limit)로 즉시 거절되어야 합니다.',
    );

    // 3) 명시 4,000ms 독자 신규 P3 -> 동일하게 즉시 lookahead_exceeded 거절!
    await assert.rejects(
      explicit4000Reader.admitPacingRequest('P3', 1_100),
      (err: unknown) =>
        err instanceof KisIpcLowPriorityRejectedError && err.reasonCode === 'lookahead_exceeded',
      '명시 4,000ms 독자도 동일하게 즉시 lookahead_exceeded로 거절해야 합니다.',
    );
    await assert.rejects(
      explicit4000Client.bars('005930', { fresh: true }),
      (err: unknown) => err instanceof KisNotSent && err.kind === 'rate-limit',
      '명시 4,000ms KisClient 신규 P3도 동일하게 KisNotSent(rate-limit)로 즉시 거절되어야 합니다.',
    );

    // 4) DB의 31,100ms 예약 시각은 축소·변형 없이 그대로 보존되며 HTTP 송신은 0회!
    assert.equal(
      readNextSlot(),
      wallMs + 31_100,
      '신규 P3 거절 전후로 앞선 P0의 정상 31,100ms 예약은 그대로 보존되어야 합니다.',
    );
    assert.equal(transportCalls, 0, '입장 거절된 P3 요청은 네트워크로 절대 전송되면 안 됩니다.');
  } finally {
    defaultClient.close();
    explicit4000Client.close();
    p0Writer.close();
    defaultReader.close();
    explicit4000Reader.close();
    cleanup();
  }
});

test('29. R5-M1: 부모 v5 롤백의 마지막 포인터 확인 직후·unlink 직전에 실제 자식 프로세스가 v5(T5)를 커밋해도 고유 publishId 분리로 자식 v5-<childId>(0600)와 DB v5 포인터·새 독자 T5 HIT가 온전히 보존되고 부모 v5-<parentId> 잔류는 0개다', async () => {
  const { rootDir, ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r5-m1-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const tokSeed4 = 'tok_r5_m1_seed_v4_before_invalidation_val';
  const tokParentRolledBackV5 = 'tok_r5_m1_parent_rolled_back_v5_secret_val';
  const tokChildCommittedV5 = 'tok_r5_m1_child_committed_v5_winner_secret';

  const childV5Script = join(rootDir, 'child-commit-v5.ts');
  writeFileSync(
    childV5Script,
    `import { KisIpcCoordinator } from '${resolve(REPO_ROOT, 'server/kis-ipc.ts').replaceAll('\\', '/')}';
const ipcDir = process.env.TEST_IPC_DIR!;
const baseOrigin = process.env.TEST_BASE_ORIGIN!;
const appKey = process.env.TEST_APP_KEY!;
const tokenValue = process.env.TEST_TOKEN_VALUE!;
const coord = new KisIpcCoordinator({ ipcDir, baseOrigin, appKey, instanceId: 'child-v5-' + process.pid });
const ok = coord.writeSharedTokenCache(tokenValue, 3600);
const committedPath = coord.committedTokenFilePath();
coord.close();
if (!ok || !committedPath) {
  console.error('child v5 commit failed');
  process.exit(2);
}
console.log(committedPath);
process.exit(0);
`,
    { mode: 0o600 },
  );

  // 1) v1..v4까지 시퀀스를 전진시킨 뒤 v4를 무효화하여 다음 게시 번호가 정확히 v5가 되게 준비!
  const seeder = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'seeder-up-to-v4',
  });
  assert.equal(seeder.writeSharedTokenCache('tok_r5_m1_v1_seed', 3_600), true);
  assert.equal(seeder.writeSharedTokenCache('tok_r5_m1_v2_seed', 3_600), true);
  assert.equal(seeder.writeSharedTokenCache('tok_r5_m1_v3_seed', 3_600), true);
  assert.equal(seeder.writeSharedTokenCache(tokSeed4, 3_600), true);
  const inv4 = await seeder.invalidateSharedTokenIfMatch(tokSeed4);
  assert.equal(inv4.invalidated, true);
  const ns = seeder.namespace;
  seeder.close();

  let capturedParentStagedV5: { version: number; publishId: string; path: string } | null = null;
  let capturedChildCommittedV5Path = '';

  const parentV5 = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'parent-v5-rollback',
    onBeforeTokenCommitInTx: () => {
      // 부모의 v5 예약을 트랜잭션 롤백으로 취소! (token_seq는 4로 롤백 복귀)
      throw new Error('force-parent-v5-tx-rollback');
    },
    onBeforeRollbackUnlink: (info) => {
      // 부모 롤백 정리의 마지막 포인터 확인 직후·unlinkSync 직전 정확한 경합 창에서 실제 자식 프로세스가 v5(T5)를 커밋!
      capturedParentStagedV5 = info;
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TEST_IPC_DIR: ipcDir,
        TEST_BASE_ORIGIN: baseOrigin,
        TEST_APP_KEY: CANARY_CREDS.key,
        TEST_TOKEN_VALUE: tokChildCommittedV5,
      };
      delete childEnv.NODE_TEST_CONTEXT;
      delete childEnv.PLAYWRIGHT_TEST;
      const res = spawnSync(process.execPath, ['--import', 'tsx', childV5Script], {
        cwd: REPO_ROOT,
        env: childEnv,
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `자식 v5 커밋 실패: ${res.stderr}`);
      capturedChildCommittedV5Path = res.stdout.trim();
    },
  });

  try {
    const rightParent = await parentV5.acquireTokenIssueRight();
    assert.equal(rightParent.kind, 'acquired');
    if (rightParent.kind === 'acquired') {
      const pubRes = await rightParent.completeSuccess(tokParentRolledBackV5, 3_600, Date.now());
      assert.equal(pubRes.publishedToSharedCache, false);
    }

    assert.ok(capturedParentStagedV5, '부모 v5 스테이징 롤백 훅이 실행되어야 합니다.');
    const parentInfo = capturedParentStagedV5 as { version: number; publishId: string; path: string };
    assert.equal(parentInfo.version, 5, '부모 스테이징 버전은 5여야 합니다.');
    assert.match(parentInfo.publishId, KIS_IPC_PUBLISH_ID_PATTERN);

    // 2) 부모 롤백 정리가 끝난 뒤에도 부모 v5-<parentId> 잔류는 0개, 자식 v5-<childId>는 0600으로 생존!
    assert.equal(
      existsSync(parentInfo.path),
      false,
      '부모가 롤백한 자기 자신의 v5-<parentId> 스테이징 파일은 잔류 0개여야 합니다.',
    );
    assert.ok(capturedChildCommittedV5Path.length > 0);
    assert.notEqual(capturedChildCommittedV5Path, parentInfo.path);
    assert.equal(
      existsSync(capturedChildCommittedV5Path),
      true,
      '마지막 포인터 확인 직후·unlink 직전에 자식이 커밋한 v5-<childId> 파일이 보존되어야 합니다.',
    );
    assert.equal(lstatSync(capturedChildCommittedV5Path).mode & 0o777, 0o600);

    // 3) DB 포인터 검증: published_token_version === 5 및 유효한 16자리 hex published_token_id
    const inspectDb = new DatabaseSync(parentV5.dbPath);
    try {
      const row = inspectDb
        .prepare(
          'SELECT published_token_version, published_token_id, published_token_hash FROM kis_ipc_token_locks WHERE namespace = ?',
        )
        .get(ns) as {
        published_token_version: number;
        published_token_id: string | null;
        published_token_hash: string | null;
      };
      assert.equal(row.published_token_version, 5);
      assert.ok(row.published_token_id && KIS_IPC_PUBLISH_ID_PATTERN.test(row.published_token_id));
      assert.notEqual(row.published_token_id, parentInfo.publishId);
      assert.equal(row.published_token_hash, computeKisTokenHash(tokChildCommittedV5));
    } finally {
      inspectDb.close();
    }

    // 4) 새 독자가 즉시 T5 cache HIT!
    const freshReader = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'fresh-reader-v5-hit',
    });
    try {
      const hit5 = freshReader.readSharedTokenCache();
      assert.equal(hit5.status, 'hit');
      if (hit5.status === 'hit') {
        assert.equal(hit5.hit.token, tokChildCommittedV5);
      }
    } finally {
      freshReader.close();
    }

    // 5) 구 형식 v<version>.json만 존재하고 published_token_id가 없는 경우 절대 노출되지 않음 확인
    const legacyFile = join(ipcDir, `token-${ns}-v5.json`);
    writeFileSync(
      legacyFile,
      JSON.stringify({
        version: 1,
        namespace: ns,
        token: tokChildCommittedV5,
        tokenHash: computeKisTokenHash(tokChildCommittedV5),
        issuedAtMs: Date.now(),
        expiresAtMs: Date.now() + 3_600_000,
      }),
      { mode: 0o600 },
    );
    const dbNoId = new DatabaseSync(parentV5.dbPath);
    try {
      dbNoId
        .prepare('UPDATE kis_ipc_token_locks SET published_token_id = NULL WHERE namespace = ?')
        .run(ns);
    } finally {
      dbNoId.close();
    }
    const legacyReader = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'legacy-no-id-reader',
    });
    try {
      assert.deepEqual(legacyReader.readSharedTokenCache(), { status: 'missing' });
    } finally {
      legacyReader.close();
    }
  } finally {
    parentV5.close();
    cleanup();
  }
});

test('30. R5-m1: tokenLockLeaseMs=180,000 설정 시에도 신규 임대와 +1시간 오염 보정 상한 모두 POLICY_MAX_TOKEN_LOCK_LEASE_MS(150,000ms) 이하로 일관 클램프되며 A=1200ms / B=80ms 무단축 보존은 유지된다', async () => {
  const { ipcDir, cleanup } = createIsolatedIpcDir('kis-ipc-r5-min1-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';
  const fixedWall = 1_795_000_000_000;
  const fixedHostMono = 700_000;

  const overMaxOwner = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'owner-180k',
    tokenLockLeaseMs: 180_000,
    wallNow: () => fixedWall,
    hostMonotonicNowMs: () => fixedHostMono,
    bootId: 'boot-r5-min1',
  });
  const overMaxReader = new KisIpcCoordinator({
    ipcDir,
    baseOrigin,
    appKey: CANARY_CREDS.key,
    instanceId: 'reader-180k',
    tokenLockLeaseMs: 180_000,
    wallNow: () => fixedWall,
    hostMonotonicNowMs: () => fixedHostMono,
    bootId: 'boot-r5-min1',
  });

  const readLockRow = () => {
    const db = new DatabaseSync(overMaxOwner.dbPath);
    try {
      return db
        .prepare('SELECT owner_id, lease_expires_mono_ms, lease_expires_at_ms FROM kis_ipc_token_locks WHERE namespace = ?')
        .get(overMaxOwner.namespace) as {
        owner_id: string | null;
        lease_expires_mono_ms: number;
        lease_expires_at_ms: number;
      };
    } finally {
      db.close();
    }
  };

  try {
    // 1) tokenLockLeaseMs: 180,000 소유자의 신규 임대도 정확히 150,000ms(POLICY_MAX_TOKEN_LOCK_LEASE_MS)로 상한 클램프!
    const rOwner = await overMaxOwner.acquireTokenIssueRight();
    assert.equal(rOwner.kind, 'acquired');
    const rowAfterAcquire = readLockRow();
    assert.equal(
      rowAfterAcquire.lease_expires_mono_ms,
      fixedHostMono + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
      '180,000ms 설정 소유자의 신규 단조 임대도 150,000ms 상한으로 클램프되어야 합니다.',
    );
    assert.equal(
      rowAfterAcquire.lease_expires_at_ms,
      fixedWall + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
      '180,000ms 설정 소유자의 신규 벽시계 임대도 150,000ms 상한으로 클램프되어야 합니다.',
    );

    // 2) DB에 +1시간 오염 주입 후 tokenLockLeaseMs: 180,000 독자가 접근해도 180,000ms가 아닌 150,000ms 이하로 보정!
    const rawDb = new DatabaseSync(overMaxOwner.dbPath);
    try {
      rawDb
        .prepare('UPDATE kis_ipc_token_locks SET lease_expires_mono_ms = ?, lease_expires_at_ms = ? WHERE namespace = ?')
        .run(fixedHostMono + 3_600_000, fixedWall + 3_600_000, overMaxOwner.namespace);
    } finally {
      rawDb.close();
    }

    await assert.rejects(
      overMaxReader.acquireTokenIssueRight({ maxWaitMs: 30 }),
      KisIpcLockHeldTimeoutError,
    );
    const rowAfterClamp = readLockRow();
    assert.equal(
      rowAfterClamp.lease_expires_mono_ms,
      fixedHostMono + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
      '180,000ms 설정 독자에서도 +1시간 오염 lease_expires_mono_ms는 정확히 150,000ms로 보정되어야 합니다.',
    );
    assert.equal(
      rowAfterClamp.lease_expires_at_ms,
      fixedWall + POLICY_MAX_TOKEN_LOCK_LEASE_MS,
    );

    if (rOwner.kind === 'acquired') {
      await rOwner.completeFailure({ transportStarted: false, isRateLimited133: false });
    }

    // 3) A=1200ms / B=80ms에서는 A의 1200ms 임대가 1ms도 단축되지 않고 그대로 보존!
    const owner1200 = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'owner-1200',
      tokenLockLeaseMs: 1_200,
      wallNow: () => fixedWall,
      hostMonotonicNowMs: () => fixedHostMono,
      bootId: 'boot-r5-min1',
    });
    const reader80 = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
      instanceId: 'reader-80',
      tokenLockLeaseMs: 80,
      wallNow: () => fixedWall,
      hostMonotonicNowMs: () => fixedHostMono,
      bootId: 'boot-r5-min1',
    });
    try {
      const r1200 = await owner1200.acquireTokenIssueRight();
      assert.equal(r1200.kind, 'acquired');
      await assert.rejects(
        reader80.acquireTokenIssueRight({ maxWaitMs: 30 }),
        KisIpcLockHeldTimeoutError,
      );
      const row1200 = readLockRow();
      assert.equal(row1200.lease_expires_mono_ms, fixedHostMono + 1_200);
      assert.equal(row1200.lease_expires_at_ms, fixedWall + 1_200);
      if (r1200.kind === 'acquired') {
        await r1200.completeFailure({ transportStarted: false, isRateLimited133: false });
      }
    } finally {
      owner1200.close();
      reader80.close();
    }
  } finally {
    overMaxOwner.close();
    overMaxReader.close();
    cleanup();
  }
});

test('31. R6: published_token_id 없는 구 R4 스키마 DB를 실제 OS 자식 프로세스 3개가 동시 오픈할 때 10회 반복 P0 취소(tokenP=1, POST=3, 폴백=0) 및 5회 반복 P1 입장이 sqlite_open_failed 0건으로 완주한다', async () => {
  assert.equal(
    DEFAULT_KIS_IPC_BUSY_RETRY_MS,
    600,
    '프로덕션 KIS IPC 기본 busyRetryBudgetMs(600ms) 불변식이 유지되어야 합니다.',
  );
  const { rootDir, cleanup: cleanupRoot } = createIsolatedIpcDir('kis-ipc-r6-ddl-race-root-');

  let tokenPCount = 0;
  let cancelPostCount = 0;
  let orderPostCount = 0;

  const mockServer = await startLocalMockKisServer(async (req, _body, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/oauth2/tokenP') {
      tokenPCount += 1;
      // 첫 발급자가 락을 쥔 동안 나머지 자식이 동시에 합류 대기하도록 25ms 지연
      await new Promise((r) => setTimeout(r, 25));
      res.end(JSON.stringify({ access_token: `tok_r6_shared_${tokenPCount}_${randomUUID()}`, expires_in: 3_600 }));
      return;
    }
    if (url === '/uapi/domestic-stock/v1/trading/order-rvsecncl') {
      cancelPostCount += 1;
      res.end(JSON.stringify({ rt_cd: '0', output: { ODNO: String(8000 + cancelPostCount), KRX_FWDG_ORD_ORGNO: '00950' } }));
      return;
    }
    if (url === '/uapi/domestic-stock/v1/trading/order-cash') {
      orderPostCount += 1;
      res.end(JSON.stringify({ rt_cd: '0', output: { ODNO: String(9000 + orderPostCount), KRX_FWDG_ORD_ORGNO: '00950' } }));
      return;
    }
    res.end(JSON.stringify(SAMPLE_QUOTE_RESPONSE));
  });

  const childWorkerPath = join(rootDir, 'r6-concurrent-ddl-worker.ts');
  writeFileSync(
    childWorkerPath,
    `import { randomUUID } from 'node:crypto';
import { KisClient } from '${resolve(REPO_ROOT, 'server/kis.ts').replaceAll('\\', '/')}';

const ipcDir = process.env.R6_IPC_DIR!;
const mockOrigin = process.env.R6_MOCK_ORIGIN!;
const mode = process.env.R6_MODE!;
const workerIdx = Number(process.env.R6_IDX ?? '0');

async function waitForReleaseSignal(): Promise<void> {
  await new Promise<void>((resolveGo) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolveGo());
    process.stdin.once('end', () => resolveGo());
  });
}

async function main() {
  const logs: string[] = [];
  const origWarn = console.warn;
  const origErr = console.error;
  console.warn = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
    origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
    origErr(...args);
  };

  // 프로덕션 기본 busyRetryBudgetMs(600ms)를 오버라이드 없이 그대로 검증하되,
  // READY 동기화 배리어로 3개 자식의 tsx 초기 트랜스파일 지연을 배제한 뒤 동시 발사한다(R1-m4).
  const client = new KisClient(
    {
      key: '${CANARY_CREDS.key}',
      secret: '${CANARY_CREDS.secret}',
      account: '${CANARY_CREDS.account}',
      product: '${CANARY_CREDS.product}',
    },
    fetch,
    12,
    mockOrigin,
    undefined,
    {
      ipc: {
        enabled: true,
        ipcDir,
      },
    },
  );

  try {
    process.stdout.write('READY\\n');
    await waitForReleaseSignal();
    if (mode === 'P0') {
      await client.cancelAll(String(1000 + workerIdx), '00950', () => {}, { priority: 'P0' });
    } else {
      await client.submit(
        {
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000 + workerIdx * 100,
        },
        undefined,
        { priority: 'P1' },
      );
    }
    const combined = logs.join('\\n');
    if (/sqlite_open_failed|local_p0_queue|duplicate column name/i.test(combined)) {
      process.stderr.write('FORBIDDEN_LOG:' + combined + '\\n');
      await client.close();
      process.exit(3);
    }
    await client.close();
    process.exit(0);
  } catch (err) {
    process.stderr.write('WORKER_ERR:' + String(err) + '\\n');
    await client.close();
    process.exit(2);
  }
}

void main();
`,
    { mode: 0o600 },
  );

  // published_token_id(및 일부 회차에서는 token_seq까지) 없는 구 R4 스키마 DB를 생성하는 헬퍼
  const seedLegacyR4Db = (ipcDir: string, omitTokenSeqToo = false): string => {
    mkdirSync(ipcDir, { recursive: true, mode: 0o700 });
    chmodSync(ipcDir, 0o700);
    const dbPath = join(ipcDir, 'kis-ipc.sqlite');
    const prevMask = process.umask(0o077);
    try {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec(`
        CREATE TABLE kis_ipc_token_locks (
          namespace TEXT PRIMARY KEY,
          owner_id TEXT,
          pid INTEGER,
          process_start_time TEXT,
          boot_id TEXT,
          lease_expires_mono_ms INTEGER NOT NULL DEFAULT 0,
          lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
          last_issue_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
          cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
          ${omitTokenSeqToo ? '' : 'token_seq INTEGER NOT NULL DEFAULT 0,'}
          published_token_version INTEGER NOT NULL DEFAULT 0,
          published_token_hash TEXT,
          token_hash TEXT,
          token_version INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE kis_ipc_pacing (
          namespace TEXT PRIMARY KEY,
          next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
          high_prio_next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
          p0_p1_reserved_until_ms INTEGER NOT NULL DEFAULT 0,
          high_priority_waiters INTEGER NOT NULL DEFAULT 0,
          p2_p3_pending_count INTEGER NOT NULL DEFAULT 0,
          cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
          cooldown_ms INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE kis_ipc_waiters (
          waiter_id TEXT PRIMARY KEY,
          namespace TEXT NOT NULL,
          owner_id TEXT NOT NULL DEFAULT '',
          priority_class TEXT NOT NULL,
          state TEXT NOT NULL,
          pid INTEGER NOT NULL,
          process_start_time TEXT,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX idx_kis_ipc_waiters_ns
          ON kis_ipc_waiters (namespace, priority_class, state);
        CREATE TABLE kis_ipc_client_markers (
          namespace TEXT NOT NULL,
          client_id TEXT NOT NULL,
          priority TEXT NOT NULL,
          pid INTEGER NOT NULL,
          process_start_time TEXT,
          expires_mono_ms INTEGER NOT NULL DEFAULT 0,
          expires_at_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (namespace, client_id)
        );
      `);
      const beforeCols = db
        .prepare('PRAGMA main.table_info(kis_ipc_token_locks)')
        .all() as Array<{ name: string }>;
      assert.equal(
        beforeCols.some((c) => c.name === 'published_token_id'),
        false,
        '구 R4 스키마 시드에는 published_token_id 컬럼이 없어야 합니다.',
      );
      db.close();
    } finally {
      process.umask(prevMask);
    }
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(f)) chmodSync(f, 0o600);
    }
    return dbPath;
  };

  const runThreeConcurrentChildren = async (
    ipcDir: string,
    mode: 'P0' | 'P1',
  ): Promise<Array<{ code: number | null; stdout: string; stderr: string }>> => {
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      R6_IPC_DIR: ipcDir,
      R6_MOCK_ORIGIN: mockServer.origin,
      R6_MODE: mode,
    };
    delete baseEnv.NODE_TEST_CONTEXT;
    delete baseEnv.PLAYWRIGHT_TEST;

    const workers = [0, 1, 2].map((idx) => {
      const child = spawn(process.execPath, ['--import', 'tsx', childWorkerPath], {
        cwd: REPO_ROOT,
        env: { ...baseEnv, R6_IDX: String(idx) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let readySettled = false;
      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      const ready = new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });
      const readyTimer = setTimeout(() => {
        if (!readySettled) {
          readySettled = true;
          rejectReady(
            new Error(`[R6 child ${idx}] READY 대기 타임아웃(stdout=${stdout}, stderr=${stderr})`),
          );
        }
      }, 10_000);

      const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolveExit, rejectExit) => {
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            if (!readySettled && stdout.split(/\r?\n/).includes('READY')) {
              readySettled = true;
              clearTimeout(readyTimer);
              resolveReady();
            }
          });
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          child.once('error', (err) => {
            clearTimeout(readyTimer);
            if (!readySettled) {
              readySettled = true;
              rejectReady(err);
            }
            rejectExit(err);
          });
          child.once('close', (code) => {
            clearTimeout(readyTimer);
            if (!readySettled) {
              readySettled = true;
              rejectReady(
                new Error(`[R6 child ${idx}] READY 전 조기 종료(code=${String(code)}, stderr=${stderr})`),
              );
            }
            resolveExit({ code, stdout, stderr });
          });
        },
      );

      return {
        child,
        ready,
        release: () => {
          child.stdin.end('GO\n');
        },
        done,
      };
    });

    try {
      await Promise.all(workers.map((w) => w.ready));
      for (const w of workers) {
        w.release();
      }
      return await Promise.all(workers.map((w) => w.done));
    } finally {
      for (const w of workers) {
        if (w.child.exitCode === null && !w.child.killed) {
          w.child.kill('SIGKILL');
        }
      }
    }
  };

  try {
    // (1) 10회 반복 × 3 OS 자식 동시 기동 P0 취소: 매회 구 R4 DB 새로 생성!
    for (let round = 1; round <= 10; round += 1) {
      const roundIpcDir = join(rootDir, `p0-round-${round}`, 'kis-ipc');
      const dbPath = seedLegacyR4Db(roundIpcDir, round % 2 === 0);
      tokenPCount = 0;
      cancelPostCount = 0;

      const results = await runThreeConcurrentChildren(roundIpcDir, 'P0');
      for (const [idx, r] of results.entries()) {
        assert.equal(
          r.code,
          0,
          `[P0 round ${round} child ${idx}] 종료코드는 0이어야 합니다(stderr=${r.stderr}, stdout=${r.stdout})`,
        );
        assert.equal(
          /sqlite_open_failed|local_p0_queue|duplicate column name/i.test(`${r.stdout}\n${r.stderr}`),
          false,
          `[P0 round ${round} child ${idx}] sqlite_open_failed / local_p0_queue / duplicate column name이 0건이어야 합니다: ${r.stderr}`,
        );
      }
      assert.equal(
        tokenPCount,
        1,
        `[P0 round ${round}] 3개 자식이 공유 토큰을 단일 발급해야 하므로 mock /oauth2/tokenP는 정확히 1회여야 합니다(실측=${tokenPCount})`,
      );
      assert.equal(
        cancelPostCount,
        3,
        `[P0 round ${round}] 취소 POST는 정확히 3회여야 합니다(실측=${cancelPostCount})`,
      );

      const checkDb = new DatabaseSync(dbPath);
      try {
        const afterCols = checkDb
          .prepare('PRAGMA main.table_info(kis_ipc_token_locks)')
          .all() as Array<{ name: string }>;
        assert.equal(afterCols.some((c) => c.name === 'published_token_id'), true);
        assert.equal(afterCols.some((c) => c.name === 'token_seq'), true);
      } finally {
        checkDb.close();
      }
    }

    // (2) 5회 반복 × 3 OS 자식 동시 P1 주문 입장 (= 총 15건): 초기화 실패 0건, 15/15 전 건 성공!
    let totalP1Succeeded = 0;
    for (let round = 1; round <= 5; round += 1) {
      const roundIpcDir = join(rootDir, `p1-round-${round}`, 'kis-ipc');
      seedLegacyR4Db(roundIpcDir, round % 2 === 1);
      tokenPCount = 0;
      orderPostCount = 0;

      const results = await runThreeConcurrentChildren(roundIpcDir, 'P1');
      for (const [idx, r] of results.entries()) {
        assert.equal(
          r.code,
          0,
          `[P1 round ${round} child ${idx}] P1 입장이 초기화 실패 없이 성공해야 합니다(stderr=${r.stderr})`,
        );
        assert.equal(
          /sqlite_open_failed|duplicate column name/i.test(`${r.stdout}\n${r.stderr}`),
          false,
        );
        totalP1Succeeded += 1;
      }
      assert.equal(tokenPCount, 1, `[P1 round ${round}] mock /oauth2/tokenP는 정확히 1회여야 합니다.`);
      assert.equal(orderPostCount, 3, `[P1 round ${round}] P1 주문 POST는 정확히 3회여야 합니다.`);
    }
    assert.equal(totalP1Succeeded, 15, '5회 × 3자식 = 총 15건의 P1 요청이 모두 성공해야 합니다.');

    // (3) 스키마 변조 Fail-Closed 대조군: published_token_id가 잘못된 타입·제약(INTEGER NOT NULL)이면 즉시 sqlite_schema_mismatch로 차단!
    const badIpcDir = join(rootDir, 'bad-schema-mismatch', 'kis-ipc');
    const badDbPath = seedLegacyR4Db(badIpcDir, false);
    const tamperDb = new DatabaseSync(badDbPath);
    try {
      tamperDb.exec('ALTER TABLE main.kis_ipc_token_locks ADD COLUMN published_token_id INTEGER NOT NULL DEFAULT 0;');
    } finally {
      tamperDb.close();
    }
    const badCoord = new KisIpcCoordinator({
      ipcDir: badIpcDir,
      baseOrigin: mockServer.origin,
      appKey: CANARY_CREDS.key,
    });
    try {
      await assert.rejects(
        badCoord.admitPacingRequest('P1', 10),
        (err: unknown) =>
          err instanceof KisIpcUnavailableError && err.reasonCode === 'sqlite_schema_mismatch',
      );
    } finally {
      badCoord.close();
    }
  } finally {
    await mockServer.close();
    cleanupRoot();
  }
});

test('32. R7: R4 구 DB 및 최신 R6 DB에서 전 IPC 테이블의 기본·마이그레이션 컬럼(type/notnull/pk/default)이 단 1개라도 변조되면 sqlite_schema_mismatch로 차단해 P1 tokenP·주문 POST 송신이 0회이며, 정상 R1/R4 업그레이드 및 최신 DB 무잠금 빠른 검사는 통과한다', async () => {
  const { rootDir, cleanup } = createIsolatedIpcDir('kis-ipc-r7-col-spec-');
  const baseOrigin = 'https://openapivts.koreainvestment.com:29443';

  const buildValidTablesDdl = (opts?: {
    includePublishedTokenId?: boolean;
    ownerIdDef?: string;
    tokenLocksNamespaceDef?: string;
    publishedTokenIdDef?: string;
    pacingNextSlotDef?: string;
    waitersPidDef?: string;
    markersClientIdDef?: string;
    markersPkClause?: string;
  }): string => {
    const includePubId = opts?.includePublishedTokenId ?? true;
    const ownerIdDef = opts?.ownerIdDef ?? 'owner_id TEXT';
    const nsDef = opts?.tokenLocksNamespaceDef ?? 'namespace TEXT PRIMARY KEY';
    const pubIdLine = includePubId
      ? `${opts?.publishedTokenIdDef ?? 'published_token_id TEXT'},`
      : '';
    const pacingNextSlotDef = opts?.pacingNextSlotDef ?? 'next_slot_at_ms INTEGER NOT NULL DEFAULT 0';
    const waitersPidDef = opts?.waitersPidDef ?? 'pid INTEGER NOT NULL';
    const markersClientIdDef = opts?.markersClientIdDef ?? 'client_id TEXT NOT NULL';
    const markersPkClause = opts?.markersPkClause ?? 'PRIMARY KEY (namespace, client_id)';

    return `
      CREATE TABLE kis_ipc_token_locks (
        ${nsDef},
        ${ownerIdDef},
        pid INTEGER,
        process_start_time TEXT,
        boot_id TEXT,
        lease_expires_mono_ms INTEGER NOT NULL DEFAULT 0,
        lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
        last_issue_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
        token_seq INTEGER NOT NULL DEFAULT 0,
        published_token_version INTEGER NOT NULL DEFAULT 0,
        ${pubIdLine}
        published_token_hash TEXT,
        token_hash TEXT,
        token_version INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE kis_ipc_pacing (
        namespace TEXT PRIMARY KEY,
        ${pacingNextSlotDef},
        high_prio_next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
        p0_p1_reserved_until_ms INTEGER NOT NULL DEFAULT 0,
        high_priority_waiters INTEGER NOT NULL DEFAULT 0,
        p2_p3_pending_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
        cooldown_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE kis_ipc_waiters (
        waiter_id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        owner_id TEXT NOT NULL DEFAULT '',
        priority_class TEXT NOT NULL,
        state TEXT NOT NULL,
        ${waitersPidDef},
        process_start_time TEXT,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX idx_kis_ipc_waiters_ns
        ON kis_ipc_waiters (namespace, priority_class, state);
      CREATE TABLE kis_ipc_client_markers (
        namespace TEXT NOT NULL,
        ${markersClientIdDef},
        priority TEXT NOT NULL,
        pid INTEGER NOT NULL,
        process_start_time TEXT,
        expires_mono_ms INTEGER NOT NULL DEFAULT 0,
        expires_at_ms INTEGER NOT NULL DEFAULT 0,
        ${markersPkClause}
      );
    `;
  };

  const createSeededDbDir = (slug: string, ddl: string): string => {
    const ipcDir = join(rootDir, slug, 'kis-ipc');
    mkdirSync(ipcDir, { recursive: true, mode: 0o700 });
    chmodSync(ipcDir, 0o700);
    const dbPath = join(ipcDir, 'kis-ipc.sqlite');
    const prevMask = process.umask(0o077);
    try {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec(ddl);
      db.close();
    } finally {
      process.umask(prevMask);
    }
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(f)) chmodSync(f, 0o600);
    }
    return ipcDir;
  };

  const assertTamperedDbBlocksP1WithZeroHttp = async (label: string, ipcDir: string) => {
    let tokenPCalls = 0;
    let orderPostCalls = 0;

    const coord = new KisIpcCoordinator({
      ipcDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
    });
    try {
      await assert.rejects(
        coord.admitPacingRequest('P1', 10),
        (err: unknown) =>
          err instanceof KisIpcUnavailableError && err.reasonCode === 'sqlite_schema_mismatch',
        `[${label}] 코디네이터 P1 입장은 sqlite_schema_mismatch로 즉시 거부되어야 합니다.`,
      );
    } finally {
      coord.close();
    }

    const client = new KisClient(
      CANARY_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          tokenPCalls += 1;
          return Response.json({ access_token: 'should-never-issue', expires_in: 3_600 });
        }
        orderPostCalls += 1;
        return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '00950' } });
      },
      10,
      baseOrigin,
      undefined,
      { ipc: { ipcDir } },
    );

    try {
      await withCapturedConsole(async () => {
        await assert.rejects(
          client.submit(
            {
              requestId: randomUUID(),
              code: '005930',
              side: 'buy',
              qty: 1,
              price: 70_000,
            },
            undefined,
            { priority: 'P1' },
          ),
          (err: unknown) => err instanceof KisNotSent,
          `[${label}] KisClient.submit(P1)은 KisNotSent로 차단되어야 합니다.`,
        );
      });
      assert.equal(tokenPCalls, 0, `[${label}] 스키마 변조 시 인증 tokenP 호출은 0회여야 합니다.`);
      assert.equal(orderPostCalls, 0, `[${label}] 스키마 변조 시 주문 POST 호출은 0회여야 합니다.`);
    } finally {
      await client.close();
    }
  };

  try {
    // 1) 구 R4 DB(published_token_id 미포함) 변조 대조군
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r4-owner-id-int-notnull',
      createSeededDbDir(
        'r4-owner-id-int-notnull',
        buildValidTablesDdl({
          includePublishedTokenId: false,
          ownerIdDef: 'owner_id INTEGER NOT NULL DEFAULT 0',
        }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r4-published-token-id-int-notnull',
      createSeededDbDir(
        'r4-published-token-id-int-notnull',
        buildValidTablesDdl({
          includePublishedTokenId: true,
          publishedTokenIdDef: 'published_token_id INTEGER NOT NULL DEFAULT 0',
        }),
      ),
    );

    // 2) 최신 R6 DB(빠른 검사 경로) 전 테이블 기본 컬럼 type / notnull / pk 변조 대조군
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-owner-id-int-notnull',
      createSeededDbDir(
        'r6-owner-id-int-notnull',
        buildValidTablesDdl({ ownerIdDef: 'owner_id INTEGER NOT NULL DEFAULT 0' }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-namespace-pk-zero',
      createSeededDbDir(
        'r6-namespace-pk-zero',
        buildValidTablesDdl({ tokenLocksNamespaceDef: 'namespace TEXT' }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-pacing-next-slot-nullable',
      createSeededDbDir(
        'r6-pacing-next-slot-nullable',
        buildValidTablesDdl({ pacingNextSlotDef: 'next_slot_at_ms INTEGER DEFAULT 0' }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-pacing-next-slot-text',
      createSeededDbDir(
        'r6-pacing-next-slot-text',
        buildValidTablesDdl({ pacingNextSlotDef: "next_slot_at_ms TEXT NOT NULL DEFAULT '0'" }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-waiters-pid-text',
      createSeededDbDir(
        'r6-waiters-pid-text',
        buildValidTablesDdl({ waitersPidDef: 'pid TEXT NOT NULL' }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-markers-client-id-nullable',
      createSeededDbDir(
        'r6-markers-client-id-nullable',
        buildValidTablesDdl({
          markersClientIdDef: 'client_id TEXT',
          markersPkClause: 'PRIMARY KEY (namespace)',
        }),
      ),
    );
    await assertTamperedDbBlocksP1WithZeroHttp(
      'r6-markers-pk-order-swapped',
      createSeededDbDir(
        'r6-markers-pk-order-swapped',
        buildValidTablesDdl({ markersPkClause: 'PRIMARY KEY (client_id, namespace)' }),
      ),
    );

    // 3-a) 정상 구 R1(3테이블 초기 스키마) 및 정상 구 R4 스키마 업그레이드 호환 검증
    const r1LegacyDir = createSeededDbDir(
      'valid-r1-legacy',
      `
        CREATE TABLE kis_ipc_token_locks (
          namespace TEXT PRIMARY KEY,
          owner_id TEXT,
          pid INTEGER,
          process_start_time TEXT,
          lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
          last_issue_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
          cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE kis_ipc_pacing (
          namespace TEXT PRIMARY KEY,
          next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
          high_prio_next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
          p0_p1_reserved_until_ms INTEGER NOT NULL DEFAULT 0,
          high_priority_waiters INTEGER NOT NULL DEFAULT 0,
          p2_p3_pending_count INTEGER NOT NULL DEFAULT 0,
          cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
          cooldown_ms INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE kis_ipc_waiters (
          waiter_id TEXT PRIMARY KEY,
          namespace TEXT NOT NULL,
          priority_class TEXT NOT NULL,
          state TEXT NOT NULL,
          pid INTEGER NOT NULL,
          process_start_time TEXT,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX idx_kis_ipc_waiters_ns
          ON kis_ipc_waiters (namespace, priority_class, state);
      `,
    );
    const r4LegacyDir = createSeededDbDir(
      'valid-r4-legacy',
      buildValidTablesDdl({ includePublishedTokenId: false }),
    );

    for (const validLegacyDir of [r1LegacyDir, r4LegacyDir]) {
      let okTokenP = 0;
      let okOrderPost = 0;
      const okClient = new KisClient(
        CANARY_CREDS,
        async (url) => {
          if (String(url).endsWith('/oauth2/tokenP')) {
            okTokenP += 1;
            return Response.json({ access_token: 'tok-valid-legacy-upgraded', expires_in: 3_600 });
          }
          okOrderPost += 1;
          return Response.json({ rt_cd: '0', output: { ODNO: '7777', KRX_FWDG_ORD_ORGNO: '00950' } });
        },
        0,
        baseOrigin,
        undefined,
        { ipc: { ipcDir: validLegacyDir } },
      );
      try {
        const res = await okClient.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
          undefined,
          { priority: 'P1' },
        );
        assert.equal(res.brokerId, '7777');
        assert.equal(okTokenP, 1);
        assert.equal(okOrderPost, 1);
      } finally {
        await okClient.close();
      }
    }

    // 3-b) 정상 최신 R6/R7 DB 빠른 검사: 타 연결이 BEGIN IMMEDIATE 쓰기 잠금을 보유 중일 때도 쓰기 0으로 통과!
    const validLatestDir = createSeededDbDir('valid-latest-r7', buildValidTablesDdl());
    const writerSeeder = new KisIpcCoordinator({
      ipcDir: validLatestDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
    });
    assert.equal(writerSeeder.writeSharedTokenCache('tok_r7_fast_path_hit_ok', 3_600), true);
    const latestDbPath = writerSeeder.dbPath;
    writerSeeder.close();

    const writeHolder = new DatabaseSync(latestDbPath);
    writeHolder.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
    const fastReader = new KisIpcCoordinator({
      ipcDir: validLatestDir,
      baseOrigin,
      appKey: CANARY_CREDS.key,
    });
    try {
      const t0 = performance.now();
      const fastRes = fastReader.readSharedTokenCache();
      const fastElapsedMs = performance.now() - t0;
      assert.equal(fastRes.status, 'hit', '타 연결이 쓰기 잠금을 쥔 상태에서도 최신 DB 빠른 읽기 검사가 무잠금으로 성공해야 합니다.');
      assert.ok(fastElapsedMs < 25, `최신 DB 빠른 검사 소요 시간이 과도하면 안 됩니다(실측=${fastElapsedMs.toFixed(2)}ms)`);
    } finally {
      writeHolder.exec('ROLLBACK;');
      writeHolder.close();
      fastReader.close();
    }
  } finally {
    cleanup();
  }
});
