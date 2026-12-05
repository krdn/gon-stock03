import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  KisIpcCoordinator,
  resolveKisIpcConfig,
} from '../server/kis-ipc.ts';
import { defaultIsProcessAlive, resolveHostStateDir } from '../server/account-lease.ts';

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

async function run() {
  const baseOrigin = process.env.MOCK_KIS_ORIGIN!;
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
  );
  try {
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
  const spawnQuoteWorker = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveChild, rejectChild) => {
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
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });
      child.once('error', rejectChild);
      child.once('close', (code) => {
        resolveChild({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });

  try {
    const [resA, resB] = await Promise.all([spawnQuoteWorker(), spawnQuoteWorker()]);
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
    const tokenFile = join(ipcDir, `token-${ns}.json`);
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
    const tokenPath = join(ipcDir, `token-${ns}.json`);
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
  rmSync(join(ipcDir, `token-${ns}.json`), { force: true });
  const rawDb2 = new DatabaseSync(join(ipcDir, 'kis-ipc.sqlite'));
  rawDb2
    .prepare(
      `UPDATE kis_ipc_token_locks
          SET owner_id = 'dead-pid-owner',
              pid = 999999,
              lease_expires_at_ms = ?,
              cooldown_until_ms = 0
        WHERE namespace = ?`,
    )
    .run(wallMs + 15_000, ns);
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

