import { spawn, spawnSync } from 'node:child_process';
import { z } from 'zod';
import { Realtime } from '../server/realtime.ts';
import {
  applyKisRecords,
  applyOptionalRecords,
  DEFAULT_STOCK_PROJECT_ID,
  DEFAULT_STOCK_SECRET_PATH,
  optionalVariables,
  fetchKisSecretsViaUniversalAuth,
  kisVariables,
  readMachineAuthConfig,
  resolveInfisicalDomain,
  secretRecordSchema,
  stripInfisicalEnv,
} from './infisical-dev.ts';

function resolveStockTarget(env: NodeJS.ProcessEnv) {
  return {
    projectId: env.INFISICAL_STOCK_PROJECT_ID?.trim() || DEFAULT_STOCK_PROJECT_ID,
    secretPath: env.INFISICAL_STOCK_PATH?.trim() || DEFAULT_STOCK_SECRET_PATH,
  };
}

async function loadDevCredentials(env: NodeJS.ProcessEnv, realtime = false) {
  const hasAllKis = kisVariables.every(key => env[key]?.trim());
  const needsRealtimeHts = realtime && !env.KIS_HTS_ID?.trim();
  if (hasAllKis && !needsRealtimeHts) return;

  const machineAuth = readMachineAuthConfig(env);
  if (hasAllKis && needsRealtimeHts) {
    if (machineAuth.kind === 'ok') {
      try {
        const primary = await fetchKisSecretsViaUniversalAuth(machineAuth.config);
        if (primary.ok) {
          applyOptionalRecords(env, primary.records);
        }
      } catch {
        /* Optional /kis lookup failure must not block independent /stock lookup or leak secrets. */
      }
      if (!env.KIS_HTS_ID?.trim()) {
        try {
          const stock = await fetchKisSecretsViaUniversalAuth(machineAuth.config, fetch, resolveStockTarget(env));
          if (stock.ok) applyOptionalRecords(env, stock.records);
        } catch {
          /* Optional /stock lookup failure falls back to non-WS local startup warning below. */
        }
      }
      return;
    }
    if (machineAuth.kind === 'error') {
      return;
    }
    try {
      const primaryCli = spawnSync('infisical', [
        'secrets-manager', 'secrets', 'get', ...kisVariables, 'KIS_HTS_ID', '--env', 'dev', '--path', '/kis', '-o', 'json', '--silent',
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
      if (primaryCli.status === 0 && primaryCli.stdout) {
        const records = z.array(secretRecordSchema).parse(JSON.parse(primaryCli.stdout));
        applyOptionalRecords(env, records.filter(record => record.secretValue !== '*not found*'));
      }
    } catch { /* Optional /kis lookup failure must not block independent /stock lookup or leak secrets. */ }
    if (!env.KIS_HTS_ID?.trim()) {
      try {
        const target = resolveStockTarget(env);
        const stock = spawnSync('infisical', [
          'secrets-manager', 'secrets', 'get', ...optionalVariables, '--projectId', target.projectId,
          '--env', 'dev', '--path', target.secretPath, '-o', 'json', '--silent',
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
        if (stock.status === 0 && stock.stdout) {
          const stockRecords = z.array(secretRecordSchema).parse(JSON.parse(stock.stdout));
          applyOptionalRecords(env, stockRecords.filter(record => record.secretValue !== '*not found*'));
        }
      } catch { /* Optional KIS_HTS_ID lookup failure falls back to non-WS local startup warning below. */ }
    }
    return;
  }
  if (machineAuth.kind === 'error') {
    console.warn(`Infisical 머신 인증 설정을 사용할 수 없습니다: ${machineAuth.reason} 로컬 데모를 시작합니다.`);
    return;
  }
  if (machineAuth.kind === 'ok') {
    console.info('Infisical 머신 인증으로 KIS 모의 계좌 설정을 불러오는 중입니다.');
    const fetched = await fetchKisSecretsViaUniversalAuth(machineAuth.config);
    if (!fetched.ok) {
      console.warn(`Infisical 머신 인증에 실패했습니다 (${fetched.reason}). Client ID/Secret·프로젝트 ID·dev /kis 읽기 권한을 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`);
      return;
    }
    const applied = applyKisRecords(env, fetched.records);
    if (applied.ok) {
      if (!env.OPENDART_API_KEY?.trim() || (realtime && !env.KIS_HTS_ID?.trim())) {
        const stock = await fetchKisSecretsViaUniversalAuth(machineAuth.config, fetch, resolveStockTarget(env));
        if (stock.ok) applyOptionalRecords(env, stock.records);
      }
      return;
    }
    console.warn(`Infisical 머신 인증으로 KIS 설정을 불러오지 못했습니다${applied.diagnosis}. dev /kis 읽기 권한과 기존 환경변수를 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`);
    return;
  }

  console.info('Infisical에서 KIS 모의 계좌 설정을 불러오는 중입니다.');
  const cliArgs = [
    'secrets-manager', 'secrets', 'get', ...kisVariables, 'KIS_HTS_ID', '--env', 'dev', '--path', '/kis', '-o', 'json', '--silent',
  ];
  let result = spawnSync('infisical', cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
  const isTimeout = (res: typeof result) => (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const primarySucceeded = result.status === 0;
  if (isTimeout(result) && process.stdin.isTTY && process.stdout.isTTY) {
    const loginDomain = resolveInfisicalDomain(env);
    if (!loginDomain) {
      console.warn('INFISICAL_DOMAIN 형식이 올바르지 않아 대화형 로그인을 시작하지 못했습니다.');
    } else {
      console.info('Infisical CLI 응답이 시간 초과되었습니다(로그인 세션 만료 가능). 대화형 로그인을 시작합니다.');
      const login = spawnSync('infisical', ['login', '--domain', loginDomain], { stdio: 'inherit' });
      if (login.status === 0) {
        result = spawnSync('infisical', cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
      }
    }
  }
  let diagnosis = '';
  if (result.status === 0) {
    try {
      const records = z.array(secretRecordSchema).parse(JSON.parse(result.stdout));
      const applied = applyKisRecords(env, records.filter(record => !optionalVariables.some(k => k === record.secretKey) || record.secretValue !== '*not found*'));
      if (applied.ok) {
        if (primarySucceeded && optionalVariables.some(key => !env[key]?.trim())) {
          const target = resolveStockTarget(env);
          try {
            const stock = spawnSync('infisical', [
              'secrets-manager', 'secrets', 'get', ...optionalVariables, '--projectId', target.projectId,
              '--env', 'dev', '--path', target.secretPath, '-o', 'json', '--silent',
            ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
            if (stock.status === 0 && stock.stdout) {
              const records = z.array(secretRecordSchema).parse(JSON.parse(stock.stdout));
              // CLI JSON uses this literal for a missing named secret, even on success.
              applyOptionalRecords(env, records.filter(record => record.secretValue !== '*not found*'));
            }
          } catch { /* Optional lookup failures must not affect KIS startup or expose CLI output. */ }
        }
        return;
      }
      diagnosis = applied.diagnosis;
    } catch { /* CLI output may contain secrets. Report only the recovery steps below. */ }
  } else if (isTimeout(result)) {
    diagnosis = ' (CLI 응답 시간 초과 · Infisical 로그인 세션 만료 가능)';
  }
  console.warn(`KIS 설정을 불러오지 못했습니다${diagnosis}. Infisical CLI 설치·로그인, dev /kis 읽기 권한과 기존 환경변수를 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`);
}

const realtime = process.argv.includes('--realtime');
const rawServerEnv: NodeJS.ProcessEnv = { ...process.env };
delete rawServerEnv.KIS_WS_APPROVAL_KEY;
await loadDevCredentials(rawServerEnv, realtime);
if (realtime) {
  const rawHtsId = rawServerEnv.KIS_HTS_ID?.trim() ?? '';
  const rawWsSession = rawServerEnv.KIS_WS_SESSION?.trim() ?? '';
  if (!rawHtsId || !rawWsSession) {
    console.warn('실시간 초기 설정(KIS_HTS_ID 또는 KIS_WS_SESSION)이 없어 초기 WebSocket 접속키 발급을 건너뜁니다. 로컬 서버를 시작합니다.');
  } else {
    try {
      const config = Realtime.configuration(undefined, rawServerEnv);
      const appkey = rawServerEnv.KIS_APP_KEY, secretkey = rawServerEnv.KIS_APP_SECRET;
      if (!appkey?.trim() || !secretkey?.trim() || !config?.htsId.trim()) throw new Error();
      const response = await fetch('https://openapivts.koreainvestment.com:29443/oauth2/Approval', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials', appkey, secretkey }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error();
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || !('approval_key' in result) || typeof result.approval_key !== 'string' || !result.approval_key.trim()) throw new Error();
      rawServerEnv.KIS_WS_APPROVAL_KEY = result.approval_key;
      console.log('WebSocket 접속키 발급 성공 · 서버에만 전달 · 실제 구독은 별도 시작');
    } catch {
      console.error('WebSocket 준비 실패 · Infisical 인증값·HTS ID·세션 설정·네트워크를 확인하세요. 앱을 시작하지 않습니다.');
      process.exit(1);
    }
  }
}
const serverEnv = stripInfisicalEnv(rawServerEnv);
const webEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('KIS_') && !name.startsWith('INFISICAL_') && !name.startsWith('OPENDART_')));
const children = [
  spawn('npm', ['run', 'dev:server'], { stdio: 'inherit', env: serverEnv }),
  spawn('npm', ['run', 'dev:web'], { stdio: 'inherit', env: webEnv }),
];
let stopping = false;
function stop() { if (stopping) return; stopping = true; children.forEach(child => child.kill('SIGTERM')); }
process.on('SIGINT', stop); process.on('SIGTERM', stop);
children.forEach(child => child.on('exit', code => { stop(); process.exitCode = code ?? 0; }));
