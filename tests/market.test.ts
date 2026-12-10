import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { parseMaster } from '../server/market-data.ts';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { startTestServer } from './test-server.ts';

const credentials = { key: 'fixture-key', secret: 'fixture-secret', account: '00000000', product: '01' };
const output = { stck_prpr: '70000', prdy_ctrt: '-1.25', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N', sltr_yn: 'N', acml_vol: '123456', bstp_kor_isnm: '전기전자', stck_shrn_iscd: '005930' };
const master = (code = '005930', exchange: 'KOSPI' | 'KOSDAQ' = 'KOSPI') => {
  const tail = Array.from({ length: exchange === 'KOSPI' ? 227 : 221 }, () => ' ');
  tail[0] = 'S'; tail[1] = 'T'; tail[exchange === 'KOSPI' ? 60 : 55] = 'Y'; tail[exchange === 'KOSPI' ? 61 : 56] = 'N';
  return parseMaster(Buffer.from(code.padEnd(9) + 'KR7000000000' + 'Example'.padEnd(40) + tail.join('') + '\n'), exchange);
};

test('market master preserves official halt flags in both layouts and does not invent missing flags', () => {
  for (const exchange of ['KOSPI', 'KOSDAQ'] as const) {
    const row = master('00088K', exchange).rows[0];
    assert.equal(row.code, '00088K'); assert.equal(row.tradingHalted, true); assert.equal(row.liquidation, false);
  }
  const row = parseMaster(Buffer.from('005930   KR7000000000Example'.padEnd(61) + 'ST' + ' '.repeat(225)), 'KOSPI').rows[0];
  assert.equal(row.tradingHalted, undefined);
});

test('master removal is preserved across restart, atomic failures and reappearance without claiming confirmed delisting', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stock03-market-')); const path = join(directory, 'data.sqlite'); let store = new Store(path);
  try {
    const initial = master(); store.saveMasters([initial]); store.saveMasters([{ ...initial, rows: [] }]);
    assert.equal(store.masterData().instruments.length, 0);
    assert.equal(store.masterData().removed?.[0].code, '005930');
    assert.ok(store.masterData().removed?.[0].removedAt);
    store.close(); store = new Store(path);
    const previous = store.masterData(); assert.equal(previous.removed?.[0].name, 'Example');
    assert.throws(() => store.saveMasters([{ ...initial, rows: [initial.rows[0], initial.rows[0]] }]));
    assert.deepEqual(store.masterData(), previous);
    store.saveMasters([initial]); assert.equal(store.masterData().instruments.length, 1); assert.deepEqual(store.masterData().removed, []);
  } finally { store.close(); rmSync(directory, { recursive: true }); }
});

test('market quote exposes received volume/sector/liquidation and rejects corrupt values and mismatched codes', async () => {
  for (const change of [{}, { temp_stop_yn: 'Y', sltr_yn: 'Y' }]) {
    const client = new KisClient(credentials, async url => Response.json(String(url).endsWith('/tokenP') ? { access_token: 'fixture-token', expires_in: 86400 } : { rt_cd: '0', output: { ...output, ...change } }), 0);
    const q = await client.quote('005930');
    assert.equal(q.volume, 123456); assert.equal(q.sector, '전기전자'); assert.equal(q.change, -1.25);
    assert.equal(q.stopped, change.temp_stop_yn === 'Y'); assert.equal(q.liquidation, change.sltr_yn === 'Y');
  }
  for (const change of [{ acml_vol: '-1' }, { acml_vol: '9007199254740992' }, { stck_shrn_iscd: '000660' }, { temp_stop_yn: '?' }, { prdy_ctrt: '9'.repeat(400) }]) {
    const client = new KisClient(credentials, async url => Response.json(String(url).endsWith('/tokenP') ? { access_token: 'fixture-token', expires_in: 86400 } : { rt_cd: '0', output: { ...output, ...change } }), 0);
    await assert.rejects(client.quote('005930'), /현재가/);
  }
});

test('market HTTP reads only a requested master code, shares quote cache, persists alphanumeric watchlist and keeps DEMO intact', async () => {
  const store = new Store(':memory:'); const a = master(); store.saveMasters([{ ...a, rows: [...a.rows, master('00088K').rows[0]] }]);
  const calls: string[] = [];
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    const code = new URL(String(url)).searchParams.get('FID_INPUT_ISCD')!; calls.push(code);
    return Response.json({ rt_cd: '0', output: { ...output, stck_shrn_iscd: code } });
  }, 0);
  const { url, close } = await startTestServer(store, client);
  const post = (path: string, input: unknown) => fetch(`${url}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(input) });
  try {
    const before = store.read();
    const response = await post('market/quote', { code: '005930' }); assert.equal(response.status, 200);
    const body = await response.json(); assert.equal(body.quote.code, '005930'); assert.equal(body.quote.volume, 123456);
    await post('market/quote', { code: '005930' }); assert.deepEqual(calls, ['005930']);
    for (const input of [{ code: 5930 }, { code: '5930' }, { code: '999999' }, { codes: ['005930', '00088K'] }]) assert.equal((await post('market/quote', input)).status, 400);
    assert.deepEqual(store.read(), before); assert.deepEqual(calls, ['005930']);
    assert.equal((await post('watchlist', { code: '00088K' })).status, 200);
    const snapshot = stateSnapshotSchema.parse(await (await fetch(`${url}/api/state`)).json());
    assert.ok(snapshot.watchlist.includes('00088K')); assert.deepEqual(snapshot.instruments, before.instruments);
    store.saveMasters([{ ...a, rows: [] }]);
    assert.equal((await post('market/quote', { code: '005930' })).status, 400);
    assert.equal((await post('watchlist', { code: '00088K' })).status, 200); assert.ok(!store.read().watchlist.includes('00088K'));
    assert.equal((await post('watchlist', { code: '00088K' })).status, 400);
    assert.deepEqual(calls, ['005930']);
  } finally { await close(); store.close(); }
});


test('watchlist HTTP survives a server/store restart, prevents duplicates and rolls back a failed disk write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stock03-watchlist-')); const path = join(directory, 'data.sqlite');
  let store = new Store(path); store.saveMasters([master('00088K')]);
  let srv!: Awaited<ReturnType<typeof startTestServer>>;
  const start = async () => { srv = await startTestServer(store, new KisClient(credentials)); };
  const stop = async () => { await srv?.close(); store.close(); };
  const toggle = () => fetch(`${srv.url}/api/watchlist`, { method: 'POST', headers: { 'Connection': 'close', 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify({ code: '00088K' }) });
  await start();
  try {
    for (let i = 0; i < 3; i++) { assert.equal((await toggle()).status, 200); assert.ok(store.read().watchlist.filter(code => code === '00088K').length <= 1); }
    assert.equal(store.read().watchlist.filter(code => code === '00088K').length, 1);
    await stop(); store = new Store(path); await start();
    const saved = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`, { headers: { Connection: 'close' } })).json());
    assert.equal(saved.watchlist.filter(code => code === '00088K').length, 1); assert.equal(store.masterData().instruments[0].code, '00088K');
    const db = new DatabaseSync(path);
    db.exec("CREATE TRIGGER reject_watchlist BEFORE UPDATE ON workspace BEGIN SELECT RAISE(ABORT, 'fixture disk failure'); END");
    try {
      const response = await toggle(); assert.equal(response.status, 500); assert.match((await response.json()).error, /저장/);
      assert.deepEqual(store.read().watchlist, saved.watchlist); assert.equal(store.read().revision, saved.revision);
    } finally { db.exec('DROP TRIGGER reject_watchlist'); db.close(); }
    assert.equal((await toggle()).status, 200); assert.ok(!store.read().watchlist.includes('00088K'));
  } finally { await stop(); rmSync(directory, { recursive: true }); }
});

/**
 * 실제 KIS `kospi_code.mst`(288B) · `kosdaq_code.mst`(282B) 고정 바이트 레이아웃과 동일하게
 * `단축코드(9B) + 표준코드(12B) + CP949 종목명(40B 패딩) + ASCII 꼬리(227B|221B)` 레코드를 조립한다.
 */
function buildCp949MasterRecord(options: {
  exchange: 'KOSPI' | 'KOSDAQ';
  code: string;
  isin: string;
  cp949NameHex: string;
  tailPrefix: string;
}): Buffer {
  const tailLen = options.exchange === 'KOSPI' ? 227 : 221;
  const codeBytes = Buffer.from(options.code.padEnd(9, ' '), 'ascii');
  const isinBytes = Buffer.from(options.isin.padEnd(12, ' '), 'ascii');
  const rawNameBytes = Buffer.from(options.cp949NameHex, 'hex');
  assert.equal(codeBytes.length, 9);
  assert.equal(isinBytes.length, 12);
  assert.ok(rawNameBytes.length > 0 && rawNameBytes.length <= 40);
  const paddedNameBytes = Buffer.concat([
    rawNameBytes,
    Buffer.alloc(40 - rawNameBytes.length, 0x20),
  ]);
  assert.ok(options.tailPrefix.length <= tailLen);
  const tailBytes = Buffer.from(options.tailPrefix.padEnd(tailLen, ' '), 'ascii');
  const lineBytes = Buffer.concat([codeBytes, isinBytes, paddedNameBytes, tailBytes]);
  assert.equal(lineBytes.length, options.exchange === 'KOSPI' ? 288 : 282);
  return lineBytes;
}

test('parseMaster maps official idxcode standard sectors, removes slot-0 low-PBR auto misclassification and keeps ETF/0000 uninvented (#401)', () => {
  const kospiBuffer = Buffer.concat([
    // 1) 오분류 해소: 저PBR 슬롯 0(tail[25]='Y') 오염 종목들이 '자동차'가 아닌 공식 중·대분류 업종으로 매핑됨
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '000020',
      isin: 'KR7000020008',
      cp949NameHex: 'b5bfc8adbee0c7b0', // 동화약품 (8B)
      tailPrefix: 'ST3002700090000 NN0NNY NNYNYNNNN0NNNNNNNN0000052300000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '000050',
      isin: 'KR7000050005',
      cp949NameHex: 'b0e6b9e6', // 경방 (4B)
      tailPrefix: 'ST3001600000000 NN0NNN NNYNNNNNN0NNNNNNNN0000081900000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '000070',
      isin: 'KR7000070003',
      cp949NameHex: 'bbefbee7c8a6b5f9bdba', // 삼양홀딩스 (10B)
      tailPrefix: 'ST3002100000000 NN0NNN NNYNNNNNN0NNNNNNNN0000598000000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '000210',
      isin: 'KR7000210005',
      cp949NameHex: '444c', // DL (2B)
      tailPrefix: 'ST2002700080000 NN1NNY NNYNNNNNN0NYNNNNNY0000510000000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '000540',
      isin: 'KR7000540005',
      cp949NameHex: 'c8efb1b9c8adc0e7', // 흥국화재 (8B)
      tailPrefix: 'ST3002100250000 NN0NNN NNYNNNNNN0NNNNNNNN0000030600000100001NNN',
    }),
    Buffer.from('\n'),
    // 2) 누락 해소: 테마지수 미편입 대표주(삼성전자·현대차·NAVER) 표준 업종 복원
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '005380',
      isin: 'KR7005380001',
      cp949NameHex: 'c7f6b4ebc2f7', // 현대차 (6B)
      tailPrefix: 'ST1002700150000 NN8YYY YY NNNNNN0NNNNNNNN0002705000000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '005930',
      isin: 'KR7005930003',
      cp949NameHex: 'bbefbcbac0fcc0da', // 삼성전자 (8B)
      tailPrefix: 'ST1002700130000 NN5YYY YY NNNNNN0NNNNNNNY0001870000000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '035420',
      isin: 'KR7035420009',
      cp949NameHex: '4e41564552', // NAVER (5B)
      tailPrefix: 'ST1002900000000 NNBYYY YY NNNNNN0NNNNNNNN0001629000000100001NNN',
    }),
    Buffer.from('\n'),
    // 3) ETF 보존: KODEX 200(069500, EF) 및 임의 업종코드/플래그가 적힌 EF 행 모두 sector === undefined 유지
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '069500',
      isin: 'KR7069500007',
      cp949NameHex: '4b4f44455820323030', // KODEX 200 (9B)
      tailPrefix: 'EF 000000000000NNN0NNN2NN NNNNNN0NNYNNNNN0000832500000100001NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '102110',
      isin: 'KR7102110004',
      cp949NameHex: '4b4f44455820323030',
      tailPrefix: 'EF 002700130000NNN0NNN2NNYYYYNNN0NNYNNNNN0000832500000100001NNN',
    }),
    Buffer.from('\n'),
    // 4) 표준 코드 '0000' + 슬롯 0(tail[25]='Y') 단독 종목은 '자동차'로 분류되지 않음(undefined)
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '004970',
      isin: 'KR7004970000',
      cp949NameHex: '444c',
      tailPrefix: 'ST3000000000000 NN0NNN NNYNNNNNN0NNNNNNNN0000050000000100001NNN',
    }),
    Buffer.from('\n'),
    // 5) 표준 코드 '0000' + 슬롯 0 'Y' + 잔여 유효 KRX 섹터 플래그(tail[26]='Y' → 표준 업종 '전기·전자') 폴백 정상 동작
    buildCp949MasterRecord({
      exchange: 'KOSPI',
      code: '900140',
      isin: 'KR7900140009',
      cp949NameHex: '444c',
      tailPrefix: 'FS0000000000000 NN0NNN NNYYNNNNN0NNNNNNNN0000050000000100001NNN',
    }),
    Buffer.from('\n'),
  ]);

  const kosdaqBuffer = Buffer.concat([
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '001810',
      isin: 'KR7001810001',
      cp949NameHex: 'b9abb8b25350', // 무림SP (6B)
      tailPrefix: 'ST3100910210000NNN NYNNNNNN0NNNNNNNN0000010560000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '247540',
      isin: 'KR7247540008',
      cp949NameHex: 'bfa1c4dac7c1b7cebaf1bfa5', // 에코프로비엠 (12B)
      tailPrefix: 'ST1100910280000 NY Y    N  0  N    Y0000974000000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '036930',
      isin: 'KR7036930006',
      cp949NameHex: 'c1d6bcbabfa3c1f6b4cfbeeeb8b5', // 주성엔지니어링 (14B)
      tailPrefix: 'ST1100910270000NNY Y YNNNNN0NNNNNNNY0001549000000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '196170',
      isin: 'KR7196170005',
      cp949NameHex: 'becbc5d7bfc0c1a8', // 알테오젠 (8B)
      tailPrefix: 'ST1100600000000NNY Y NYNNNN0NNNNNNNY0001835000000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '030520',
      isin: 'KR7030520001',
      cp949NameHex: 'c7d1c4c4', // 한컴 (4B, 0000/0000)
      tailPrefix: 'ST2000000000000NNN N NNNNNN0NNNNNNNY0000189700000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    // KOSDAQ 표준 코드 '0000' + 슬롯 0(tail[20]='Y') 단독 종목도 '자동차' 미분류(undefined)
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '031310',
      isin: 'KR7031310001',
      cp949NameHex: 'c7d1c4c4',
      tailPrefix: 'ST3000000000000NNN NYNNNNNN0NNNNNNNN0000100000000100001NNN00NNN',
    }),
    Buffer.from('\n'),
    // KOSDAQ 표준 코드 '0000' + 슬롯 0 'Y' + 잔여 유효 KRX 섹터 플래그(tail[22]='Y' → 표준 업종 '제약') 폴백
    buildCp949MasterRecord({
      exchange: 'KOSDAQ',
      code: '950130',
      isin: 'USU013871072',
      cp949NameHex: 'becbc5d7bfc0c1a8',
      tailPrefix: 'DR0000000000000NNN NYNYNNNN0NNNNNNNN0000100000000100001NNN00NNN',
    }),
    Buffer.from('\n'),
  ]);

  const kospiByCode = new Map(parseMaster(kospiBuffer, 'KOSPI').rows.map(r => [r.code, r]));
  const kosdaqByCode = new Map(parseMaster(kosdaqBuffer, 'KOSDAQ').rows.map(r => [r.code, r]));

  // 오분류 해소 확인
  assert.equal(kospiByCode.get('000020')?.name, '동화약품');
  assert.equal(kospiByCode.get('000020')?.sector, '제약');
  assert.equal(kospiByCode.get('000050')?.name, '경방');
  assert.equal(kospiByCode.get('000050')?.sector, '유통');
  assert.equal(kospiByCode.get('000070')?.name, '삼양홀딩스');
  assert.equal(kospiByCode.get('000070')?.sector, '금융');
  assert.equal(kospiByCode.get('000210')?.name, 'DL');
  assert.equal(kospiByCode.get('000210')?.sector, '화학');
  assert.equal(kospiByCode.get('000540')?.name, '흥국화재');
  assert.equal(kospiByCode.get('000540')?.sector, '보험');
  assert.equal(kosdaqByCode.get('001810')?.name, '무림SP');
  assert.equal(kosdaqByCode.get('001810')?.sector, '종이·목재');

  // 슬롯 0 단독 'Y' 종목의 '자동차' 오분류 차단 및 잔여 유효 KRX 섹터 폴백 표준 업종 라벨 일원화(#417 M2) 확인
  assert.equal(kospiByCode.get('004970')?.sector, undefined);
  assert.equal(kosdaqByCode.get('031310')?.sector, undefined);
  assert.equal(kospiByCode.get('900140')?.sector, '전기·전자');
  assert.equal(kosdaqByCode.get('950130')?.sector, '제약');

  // 누락 해소 확인
  assert.equal(kospiByCode.get('005380')?.name, '현대차');
  assert.equal(kospiByCode.get('005380')?.sector, '운송장비·부품');
  assert.equal(kospiByCode.get('005930')?.name, '삼성전자');
  assert.equal(kospiByCode.get('005930')?.sector, '전기·전자');
  assert.equal(kospiByCode.get('035420')?.name, 'NAVER');
  assert.equal(kospiByCode.get('035420')?.sector, 'IT 서비스');
  assert.equal(kosdaqByCode.get('247540')?.name, '에코프로비엠');
  assert.equal(kosdaqByCode.get('247540')?.sector, '전기·전자');
  assert.equal(kosdaqByCode.get('036930')?.name, '주성엔지니어링');
  assert.equal(kosdaqByCode.get('036930')?.sector, '기계·장비');
  assert.equal(kosdaqByCode.get('196170')?.name, '알테오젠');
  assert.equal(kosdaqByCode.get('196170')?.sector, '일반서비스');

  // ETF 보존 및 0000 미발명 원칙 + 거래정지·정리매매 플래그 보존 확인
  assert.equal(kospiByCode.get('069500')?.kind, 'etf');
  assert.equal(kospiByCode.get('069500')?.sector, undefined);
  assert.equal(kospiByCode.get('102110')?.kind, 'etf');
  assert.equal(kospiByCode.get('102110')?.sector, undefined);
  assert.equal(kosdaqByCode.get('030520')?.name, '한컴');
  assert.equal(kosdaqByCode.get('030520')?.sector, undefined);
  assert.equal(kospiByCode.get('005930')?.tradingHalted, false);
  assert.equal(kospiByCode.get('005930')?.liquidation, false);
  assert.equal(kosdaqByCode.get('247540')?.tradingHalted, false);
  assert.equal(kosdaqByCode.get('247540')?.liquidation, false);
});
