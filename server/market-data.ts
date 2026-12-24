import { isoDay } from '../shared/krx-calendar.ts';
import { afterCloseBuffer, classifyDailyCaptureWindow, exchangeNotice, type ExchangeNotice } from '../shared/trading-policy.ts';
import { createHash } from 'node:crypto';
import {
  addDays,
  dailyInput,
  masterUrl,
  resolveMasterStandardSector,
  type DailyInput,
  type DailyPrice,
  type DailyRun,
  type Exchange,
  type MasterSnapshot,
} from '../shared/market-data.ts';
import { emptyStatus } from '../shared/status.ts';
import {
  configuredExchangeNotice,
  KisClient,
  KisDataError,
  koreaDate,
  resolveEffectiveExchangeNotice,
} from './kis.ts';
import { Store } from './store.ts';
import { extractZipEntry } from './zip-extract.ts';

export { configuredExchangeNotice } from './kis.ts';

const endpoint = '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice';

/**
 * `MarketData.close()` 또는 `Store` 종료 이후 시세 수집·저장 호출을 Fail-Closed로 거부할 때 던지는 예외.
 */
export class MarketDataClosedError extends Error {
  readonly code = 'MARKET_DATA_CLOSED' as const;
  constructor(message = '서버가 종료 중이라 시세 수집 작업을 처리할 수 없습니다.') {
    super(message);
    this.name = 'MarketDataClosedError';
  }
}

/**
 * 표준 업종코드(`bstp_medm_div_code` · `bstp_larg_div_code`)가 `'0000'`/미매핑인 비-ETF 종목에 한해
 * 보조 폴백으로 사용하는 유효 KRX 섹터지수 플래그(`KOSPI tail[26..39]`, `KOSDAQ tail[21..34]`).
 * - 표준 업종코드 매핑 종목과 KRX 플래그 폴백 종목 사이의 섹터 노출 한도·필터 버킷 분리를 방지하기 위해
 *   모든 유효 폴백 라벨을 `idxcode.mst` 공식 표준 업종명 체계로 일원화한다(`#417 M2`).
 * - 구 `krx_car_yn` 자리였던 슬롯 0(`KOSPI tail[25]`, `KOSDAQ tail[20]`)은 원천 마스터에서
 *   저PBR 150개사 플래그로 전용되어 비자동차 오분류를 일으키므로 제외한다.
 */
export const VALID_KRX_SECTOR_FLAGS = [
  '전기·전자', // krx_semi_yn (반도체 → 전기·전자)
  '제약', // krx_bio_yn (바이오 → 제약)
  '금융', // krx_bank_yn (은행 → 금융)
  '',
  '화학', // krx_enrg_chms_yn (에너지·화학 → 화학)
  '금속', // krx_stel_yn (철강 → 금속)
  '',
  '통신', // krx_medi_cmnc_yn (미디어·통신 → 통신)
  '건설', // krx_cnst_yn
  '',
  '증권', // krx_scrt_yn
  '운송장비·부품', // krx_ship_yn (선박 → 운송장비·부품)
  '보험', // krx_insu_yn
  '운송·창고', // krx_trnp_yn (운송 → 운송·창고)
] as const;

/**
 * CP949(`euc-kr`) 고정폭 KIS 종목 마스터(`kospi_code.mst` · `kosdaq_code.mst`) 바이트를 파싱한다.
 * - ETF(`group === 'EF'`)는 기초자산 투시 합산 및 섹터 편중 경고 호환을 위해 `sector: undefined`를 유지한다.
 * - 비-ETF 종목은 ① 중분류(`tail[7..10]`) → ② 대분류(`tail[3..6]`) → ③ 슬롯 0을 제외한 유효 KRX 섹터 플래그 순으로 결정하며,
 *   모두 부재 시 임의 값을 발명하지 않고 `undefined`로 둔다.
 */
export function parseMaster(bytes: Buffer, exchange: Exchange): MasterSnapshot {
  let content: string;
  try { content = new TextDecoder('euc-kr', { fatal: true }).decode(bytes); }
  catch { throw new Error('종목 마스터 문자 인코딩이 올바르지 않습니다.'); }
  const tail = exchange === 'KOSPI' ? 227 : 221;
  const krxSectorStartOffset = exchange === 'KOSPI' ? 26 : 21;
  const rows: MasterSnapshot['rows'] = []; const seen = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    if (!line) continue;
    if (line.length <= 21 + tail) throw new Error('종목 마스터 고정폭 형식이 일치하지 않습니다.');
    const tailSlice = line.slice(-tail);
    const group = tailSlice.slice(0, 2);
    if (!['ST', 'MF', 'RT', 'SC', 'IF', 'DR', 'FS', 'EF'].includes(group)) continue;
    const code = line.slice(0, 9).trim(), isin = line.slice(9, 21).trim(), name = line.slice(21, -tail).trim();
    if (!/^[0-9A-Z]{6}$/.test(code) || !/^[A-Z0-9]{12}$/.test(isin) || !name || seen.has(code)) throw new Error('종목 마스터 코드·이름이 잘못되었거나 중복되었습니다.');
    const flagOffset = exchange === 'KOSPI' ? 60 : 55;
    const flag = (offset: number) => tailSlice[offset] === 'Y' ? true : tailSlice[offset] === 'N' ? false : undefined;
    const kind = group === 'EF' ? 'etf' : 'stock';
    const sector =
      kind === 'etf'
        ? undefined
        : resolveMasterStandardSector(exchange, tailSlice.slice(7, 11)) ??
          resolveMasterStandardSector(exchange, tailSlice.slice(3, 7)) ??
          VALID_KRX_SECTOR_FLAGS.find((label, i) => label !== '' && flag(krxSectorStartOffset + i) === true);
    seen.add(code); rows.push({ code, isin, name, exchange, ...(sector && {sector}), kind, group, tradingHalted: flag(flagOffset), liquidation: flag(flagOffset + 1) });
  }
  if (!rows.length) throw new Error('종목 마스터에 주식·ETF가 없습니다.');
  return { exchange, source: masterUrl(exchange), sha256: createHash('sha256').update(bytes).digest('hex'), collectedAt: new Date().toISOString(), rows };
}

async function downloadMaster(
  exchange: Exchange,
  transport: typeof fetch,
  signal?: AbortSignal,
): Promise<MasterSnapshot> {
  try {
    const timeoutSignal = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const response = await transport(masterUrl(exchange), { redirect: 'error', signal: requestSignal });
    if (!response.ok || !response.body) throw new Error();
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of response.body) {
      if (signal?.aborted) { await response.body.cancel().catch(() => {}); throw new Error(); }
      size += chunk.length; if (size > 8 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error(); }
      chunks.push(chunk);
    }
    const extracted = extractZipEntry(Buffer.concat(chunks), `${exchange.toLowerCase()}_code.mst`);
    return parseMaster(extracted, exchange);
  } catch { throw new Error('공식 종목 마스터 다운로드·압축 해제·형식 검증에 실패했습니다. TLS와 원본 ZIP 형식을 확인하세요.'); }
}

/**
 * `-135일` 다중 페이지 일봉 수집 구간에서 상장 후 60-135일 경과 신규 상장 종목 등을 포함한
 * KRX 거래일 달력 대조 결측 판정 정책 식별자(`#440`).
 * - 종목 마스터(`MasterInstrument`)에 공식 상장일(`stck_lstn_date`) 원천 필드가 없으므로,
 *   선행 거래일 결측을 상장 전 구간으로 임의 보정하면 기존 상장 종목의 1페이지 누락 장애가
 *   정상 완료(`passed`)로 위장 통과하거나 80봉 전략 워밍업 미달 종목이 신호 생성에 진입할 수 있다.
 * - 따라서 검증된 달력(`run.calendar.dates`) 대비 1거래일이라도 누락(`missingDates`) 또는
 *   초과(`unexpectedDates`)가 존재하면 예외 없이 `quality.state = 'failed'`(`status.complete = false`)로
 *   Fail-Closed 판정한다.
 */
export const DAILY_CALENDAR_MISSING_DATES_POLICY = 'fail-closed-strict-full-window' as const;

/**
 * 수집 완료된 일봉 날짜 목록(`dates`)을 요청 구간 및 검증된 KRX 달력(`run.calendar`)과 대조해
 * 품질 상태(`passed` | `failed` | `unverified` | `pending`)를 계산한다.
 * - `run.coverageComplete === false`인 진행 중 구간은 기존 `run.quality`를 그대로 보존한다.
 * - `run.calendar`가 주어진 경우 상장 60-135일 신규 종목의 상장 전 선행 결측을 포함해
 *   `missingDates` 또는 `unexpectedDates`가 1건이라도 있으면 `state: 'failed'`를 반환한다.
 * @param run 평가 대상 일봉 수집 실행 메타데이터
 * @param dates 누적 수집된 거래일(`YYYYMMDD`) 목록
 */
export function evaluateDailyRunQuality(
  run: DailyRun,
  dates: readonly string[],
): DailyRun['quality'] {
  if (!run.coverageComplete) return run.quality;
  const actual = new Set(dates);
  if (run.calendar) {
    const expected = new Set(run.calendar.dates);
    const missingDates = [...expected].filter(date => !actual.has(date)).sort();
    const unexpectedDates = dates.filter(date => !expected.has(date));
    return {
      ...run.quality,
      state: missingDates.length || unexpectedDates.length ? 'failed' : 'passed',
      missingDates,
      unexpectedDates,
    };
  }
  const candidateMissingDates: string[] = [];
  for (let day = run.from; day <= run.to; day = addDays(day, 1)) {
    const weekday = new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T00:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !actual.has(day)) candidateMissingDates.push(day);
  }
  return { ...run.quality, state: 'unverified', candidateMissingDates };
}

export class MarketData {
  private stepping = false;
  private refreshing?: Promise<ReturnType<Store['masterData']>>;
  private closed = false;
  private readonly activeAborts = new Set<AbortController>();
  readonly envNotice = configuredExchangeNotice();
  constructor(
    private store: Store,
    private kis: KisClient,
    private transport: typeof fetch = fetch,
    private syncRunning = () => false,
    private policyNotice: () => ExchangeNotice | undefined = () => undefined,
  ) {}
  private canWriteStore(): boolean {
    return !this.closed && this.store.isOpen;
  }
  private assertWritable(message?: string): void {
    if (!this.canWriteStore()) {
      throw new MarketDataClosedError(message);
    }
  }
  /**
   * 서버 종료 시 진행 중인 마스터 다운로드·일봉 조회를 중단하고 후속 `Store` 쓰기를 차단한다(멱등).
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.activeAborts) {
      try {
        controller.abort();
      } catch {
        // 종료 경계에서 중단 신호 전파 예외를 격리한다.
      }
    }
    this.activeAborts.clear();
  }
  setPolicyNoticeProvider(provider: () => ExchangeNotice | undefined) {
    this.policyNotice = provider;
  }
  private storedStrategyNotice(): ExchangeNotice | undefined {
    const raw = this.store.strategyContract();
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    try {
      const parsed = JSON.parse(raw) as { policy?: { exchangeNotice?: unknown } };
      const check = exchangeNotice.safeParse(parsed?.policy?.exchangeNotice);
      return check.success ? check.data : undefined;
    } catch {
      return undefined;
    }
  }
  private currentPolicyNotice(): ExchangeNotice | undefined {
    return this.policyNotice() ?? this.storedStrategyNotice();
  }
  get notice(): ExchangeNotice | undefined {
    const today = isoDay(koreaDate());
    const policy = this.currentPolicyNotice();
    return this.noticeFor(today) ?? policy ?? this.envNotice;
  }
  noticeFor(day: string, explicit?: ExchangeNotice): ExchangeNotice | undefined {
    return resolveEffectiveExchangeNotice(day, {
      explicit,
      policyNotice: this.currentPolicyNotice(),
      envNotice: this.envNotice,
    });
  }
  private atomicSyncInFlight: Promise<void> | null = null;
  get busy() { return this.stepping || !!this.refreshing || this.atomicSyncInFlight !== null; }
  /** `syncMastersAtomic()`이 백그라운드(예: 사후 분리 마스터 갱신)에서 실행 중인지 반환한다. */
  get masterSyncRunning(): boolean {
    return !this.closed && this.atomicSyncInFlight !== null;
  }
  async syncMastersAtomic(syncId?: string): Promise<void> {
    this.assertWritable('서버가 종료 중이라 마스터 수집을 시작할 수 없습니다.');
    while (this.refreshing || this.atomicSyncInFlight) {
      await (this.atomicSyncInFlight ?? this.refreshing)?.catch(() => {});
      this.assertWritable('서버가 종료 중이라 마스터 수집을 시작할 수 없습니다.');
    }
    const job = this.executeSyncMastersAtomic(syncId);
    this.atomicSyncInFlight = job;
    try {
      await job;
    } finally {
      if (this.atomicSyncInFlight === job) {
        this.atomicSyncInFlight = null;
      }
    }
  }
  private async executeSyncMastersAtomic(syncId?: string): Promise<void> {
    this.assertWritable('서버가 종료 중이라 마스터 수집을 시작할 수 없습니다.');
    const controller = new AbortController();
    this.activeAborts.add(controller);
    try {
      const snapshots: MasterSnapshot[] = [];
      for (const exchange of ['KOSPI','KOSDAQ'] as const) {
        this.assertWritable('서버가 종료 중이라 마스터 수집을 중단했습니다.');
        snapshots.push(await downloadMaster(exchange, this.transport, controller.signal));
      }
      this.assertWritable('서버가 종료 중이라 마스터 저장을 중단했습니다.');
      this.store.saveMasters(snapshots, syncId);
    } catch (error) {
      if (error instanceof MarketDataClosedError || !this.canWriteStore()) {
        throw error instanceof MarketDataClosedError
          ? error
          : new MarketDataClosedError('서버가 종료 중이라 마스터 수집을 중단했습니다.');
      }
      throw error;
    } finally {
      this.activeAborts.delete(controller);
    }
  }
  refreshMaster() {
    this.assertWritable('서버가 종료 중이라 마스터 수집을 시작할 수 없습니다.');
    if (this.syncRunning() || this.atomicSyncInFlight !== null) {
      throw Error('장후 시세 또는 마스터 동기화가 진행 중입니다.');
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.loadMasters().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  private async loadMasters() {
    this.assertWritable('서버가 종료 중이라 마스터 수집을 시작할 수 없습니다.');
    const previousSources = this.store.masterData().sources;
    const states = (['KOSPI', 'KOSDAQ'] as const).map(exchange => {
      const previous = previousSources.find(row => row.exchange === exchange);
      return { exchange, source: previous?.source ?? masterUrl(exchange), phase: 'loading' as const, observedAt: new Date().toISOString(), lastSuccessAt: previous?.lastSuccessAt ?? null, sha256: previous?.sha256 ?? null, count: previous?.count ?? 0, error: null };
    });
    this.store.saveMasterStates(states);
    try {
      await this.executeSyncMastersAtomic();
    } catch (error) {
      if (error instanceof MarketDataClosedError || !this.canWriteStore()) {
        throw error instanceof MarketDataClosedError
          ? error
          : new MarketDataClosedError('서버가 종료 중이라 마스터 수집을 중단했습니다.');
      }
      this.store.saveMasterStates(states.map(state => ({ ...state, phase: 'error', observedAt: new Date().toISOString(), error: '두 시장의 마스터 수집·검증·저장에 실패해 전체 교체를 보류했습니다. 이전 성공 자료를 보존했습니다. 다시 수집하세요.' })));
    }
    this.assertWritable('서버가 종료 중이라 마스터 수집 결과를 반환할 수 없습니다.');
    return this.store.masterData();
  }
  start(input: unknown, sync?: { triggerSource: 'post_close_sync' | 'manual_sync'; syncRunId: string }) {
    this.assertWritable('서버가 종료 중이라 일봉 수집을 시작할 수 없습니다.');
    const config = dailyInput.parse(input);
    const today = koreaDate();
    if (config.to > today || (config.to === today && !afterCloseBuffer(today, Date.now(), this.noticeFor(today)))) throw new Error('일봉 수집 종료일은 서울 기준 오늘 마감 허용 시각 이후에만 수집할 수 있습니다.');
    if (config.calendar) config.calendar.dates.sort();
    const previous = this.store.dailyRun(config.id);
    if (previous) {
      const previousConfig: DailyInput = { id: previous.id, code: previous.code, from: previous.from, to: previous.to, adjustment: previous.adjustment, ...(previous.calendar ? { calendar: previous.calendar } : {}) };
      if (JSON.stringify(config) !== JSON.stringify(previousConfig)) throw new Error('이미 사용한 수집 ID의 조건을 변경할 수 없습니다.');
      return previous;
    }
    const run: DailyRun = { ...config, triggerSource: 'manual', ...sync, source: 'kis-rest', exchange: 'KRX', endpoint, startedAt: new Date().toISOString(), captureDate: koreaDate(), nextDate: config.from, coverageComplete: false,
      status: { ...emptyStatus('kis-paper'), phase: 'partial', staleAfterMs: 86400000 },
      quality: { state: 'pending', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] } };
    this.store.saveDaily(run); return run;
  }
  async step(id: string, sync?: {
    syncId:string;
    source: 'post_close_sync'|'manual_sync';
    calendar: (bars: DailyPrice[], coverageComplete: boolean) => DailyInput['calendar'];
  }) {
    this.assertWritable('서버가 종료 중이라 일봉 수집을 진행할 수 없습니다.');
    const run = this.store.dailyRun(id);
    if (!run) throw new Error('수집 ID를 찾지 못했습니다.');
    if (this.stepping) throw new Error('다른 일봉 구간을 수집 중입니다. 완료 후 재개하세요.');
    if (!run.nextDate) return run;
    if (run.captureDate !== koreaDate()) throw new Error('수집 날짜가 바뀌었습니다. 수정 기준 혼합을 피하려면 새 ID로 전체 기간을 수집하세요.');
    this.stepping = true;
    const from = run.nextDate, to = [addDays(from, 89), run.to].sort()[0];
    const controller = new AbortController();
    this.activeAborts.add(controller);
    try {
      this.store.saveDaily({ ...run, status: { ...run.status, phase: 'loading', error: null } });
      const page = await this.kis.dailyPage(run, from, to, controller.signal);
      this.assertWritable('서버가 종료 중이라 일봉 수집을 중단했습니다.');
      if (run.captureDate !== koreaDate()) throw new KisDataError('contract', '수집 중 서울 날짜가 바뀌었습니다. 새 수집 ID가 필요합니다.');
      const unique = new Map<string, DailyPrice>(); let duplicates = 0;
      for (const row of page) {
        const previous = unique.get(row.date);
        if (previous) {
          if (JSON.stringify(previous) !== JSON.stringify(row)) throw new KisDataError('contract', '같은 거래일에 서로 다른 일봉이 반환되었습니다.');
          duplicates++;
        } else unique.set(row.date, row);
      }
      const existingBars = this.store.dailyBars(id);
      const existingByDate = new Map(existingBars.map(bar => [bar.date, bar]));
      const completedAtMs = Date.now();
      const now = new Date(completedAtMs).toISOString();
      const newRows: DailyPrice[] = [];
      for (const row of [...unique.values()].sort((a, b) => a.date.localeCompare(b.date))) {
        const prior = existingByDate.get(row.date);
        if (prior) {
          if (
            prior.open !== row.open ||
            prior.high !== row.high ||
            prior.low !== row.low ||
            prior.close !== row.close ||
            prior.volume !== row.volume
          ) {
            throw new KisDataError('contract', '같은 거래일에 서로 다른 일봉이 반환되었습니다.');
          }
          duplicates++;
        } else {
          newRows.push(row);
        }
      }
      const bars = newRows.map(row => ({ ...row, code: run.code, adjustment: run.adjustment, source: 'kis-rest' as const, collectedAt: now }));
      const allBars = [...existingBars, ...bars].sort((a, b) => a.date.localeCompare(b.date));
      const captureWindow = classifyDailyCaptureWindow({
        targetDate: run.to,
        captureDate: run.captureDate,
        completedAtMs,
        notice: this.noticeFor(run.to),
      });
      const next: DailyRun = { ...run, captureWindow, nextDate: to === run.to ? null : addDays(to, 1), coverageComplete: to === run.to,
        quality: { ...run.quality, duplicates: run.quality.duplicates + duplicates, emptyWindows: unique.size ? run.quality.emptyWindows : [...run.quality.emptyWindows, { from, to }] } };
      if (sync) next.calendar = sync.calendar(allBars, next.coverageComplete);
      next.quality = evaluateDailyRunQuality(next, allBars.map(bar => bar.date));
      const complete = next.coverageComplete && next.quality.state === 'passed';
      next.status = { ...run.status, phase: complete ? 'ready' : 'partial', complete, observedAt: now, lastSuccessAt: complete ? now : null, error: null, pages: run.status.pages + 1 };
      this.assertWritable('서버가 종료 중이라 일봉 저장을 중단했습니다.');
      this.store.saveDaily(next, bars, sync && next.calendar ? {syncId:sync.syncId,source:sync.source,hash:createHash('sha256').update(next.calendar.dates.join(',')).digest('hex')} : undefined); return next;
    } catch (error) {
      if (error instanceof MarketDataClosedError || !this.canWriteStore()) {
        throw error instanceof MarketDataClosedError
          ? error
          : new MarketDataClosedError('서버가 종료 중이라 일봉 수집을 중단했습니다.');
      }
      const message = error instanceof KisDataError ? `${error.message} ${error.kind === 'contract' ? '원천 데이터·수집 날짜를 확인하세요. 반복 재개로 품질 오류를 해소하지 않습니다.' : '연결·인증·제한 상태를 확인한 뒤 마지막 저장 구간부터 재개하세요.'}` : '일봉 저장에 실패했습니다. 저장소 상태를 확인한 뒤 재개하세요.';
      const failed: DailyRun = { ...run, status: { ...run.status, phase: run.status.pages ? 'partial' : 'error', complete: false, observedAt: new Date().toISOString(), error: message } };
      this.store.saveDaily(failed); return failed;
    } finally {
      this.activeAborts.delete(controller);
      this.stepping = false;
    }
  }
}
