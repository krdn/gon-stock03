import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BookOpen, Copy, Download, Search } from 'lucide-react';
import { z } from 'zod';
import './DataInventory.css';
import { RealtimeStatus } from '../components/RealtimeStatus';
import { DataInventoryHelpPanel } from '../components/DataInventoryHelpPanel';
import {
  MasterFreshnessBadge,
  resolveMasterHudTone,
  summarizeMasterFreshness,
} from '../components/MasterFreshnessStatus';
import { Badge, Empty, Panel } from '../components/ui';
import { useServerNow, useWorkbench } from '../context';
import { copyToClipboardWithResult } from '../lib/clipboard';
import { downloadLocalFile } from '../lib/download';
import { REALTIME_PHASE_LABELS } from '../lib/realtime-phase-labels';
import {
  addDays,
  marketDate,
  masterDataSchema,
  masterSourceLabel,
  scopeNotice,
  type DailyRun,
  type MasterDataSnapshot,
  type MasterInstrument,
  type StoredBar,
  type SyncRun,
} from '../../shared/market-data';
import { dailyDetailSchema, dailyRunsSchema } from '../../shared/data-inventory';
import { freshness } from '../../shared/status';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const BARS_PAGE_SIZE = 25;
const MASTER_PREVIEW_LIMIT = 20;
const CSV_DANGEROUS_PATTERN = /^(?:[\t\r\n]|[\s\u0000-\u0020\u007F]*[=+\-@\t\r\n])/;

const date = (value: string) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
const kst = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});
const formatKstString = (value: string | null | undefined) => {
  if (!value) return '없음';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : `${kst.format(parsed)} KST`;
};
const time = (value: string | null) =>
  value ? <time dateTime={value}>{kst.format(new Date(value))} KST</time> : '없음';
const policy = (run: DailyRun) => (run.adjustment === 'adjusted' ? '수정주가' : '원주가');
const qualityLabels: Record<DailyRun['quality']['state'], string> = {
  pending: '대조 대기',
  unverified: '달력 미검증',
  passed: '입력 달력 대조 통과',
  failed: '입력 달력 불일치',
};

type FetchPhase = 'idle' | 'ready' | 'error';
type DailyQualityFilter = 'all' | 'passed' | 'failed' | 'unverified' | 'pending' | 'problem';
type DailyAdjustmentFilter = 'all' | 'adjusted' | 'raw';
type DailySourceFilter = 'all' | 'post_close_sync' | 'manual';
type DailySortKey = 'newest' | 'oldest' | 'code' | 'problem';

const DAILY_QUALITY_VALUES: readonly DailyQualityFilter[] = [
  'all',
  'passed',
  'failed',
  'unverified',
  'pending',
  'problem',
];
const DAILY_ADJUSTMENT_VALUES: readonly DailyAdjustmentFilter[] = ['all', 'adjusted', 'raw'];
const DAILY_SOURCE_VALUES: readonly DailySourceFilter[] = ['all', 'post_close_sync', 'manual'];
const DAILY_SORT_VALUES: readonly DailySortKey[] = ['newest', 'oldest', 'code', 'problem'];

interface DataPrivateState {
  dailySearch: string;
  dailyQuality: DailyQualityFilter;
  dailyAdjustment: DailyAdjustmentFilter;
  dailySource: DailySourceFilter;
  dailySort: DailySortKey;
  trackedSyncRunId: string | null;
}

const DEFAULT_DATA_PRIVATE_STATE: DataPrivateState = {
  dailySearch: '',
  dailyQuality: 'all',
  dailyAdjustment: 'all',
  dailySource: 'all',
  dailySort: 'newest',
  trackedSyncRunId: null,
};

const SHORTCUT_LINKS = [
  ['#inventory-sync', '시세 동기화'],
  ['#inventory-master', '마스터'],
  ['#inventory-daily', 'KIS 일봉'],
  ['#inventory-demo', 'DEMO 합성'],
  ['#inventory-hub', '진단 허브'],
] as const;

const syncRunSchema = z.object({
  runId: z.string().min(1),
  trigger: z.enum(['manual', 'post_close']),
  source: z.string().optional(),
  targetDate: marketDate,
  sourceLabel: z.string(),
  status: z.enum(['running', 'succeeded', 'partial', 'skipped', 'failed', 'interrupted']),
  reasonCode: z.string().nullable(),
  calendarSource: z.string(),
  calendarVerified: z.boolean(),
  scopeLimit: z.number().int().nonnegative(),
  totalSymbols: z.number().int().nonnegative(),
  succeededSymbols: z.number().int().nonnegative(),
  failedSymbols: z.number().int().nonnegative(),
  masterRefreshed: z.boolean(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  summary: z.object({
    scopeNotice: z.string(),
    tier1: z.number().int().nonnegative(),
    tier2: z.number().int().nonnegative(),
    tier1Truncated: z.boolean(),
    omitted: z.array(z.string()),
    halted: z.array(z.string()),
    mismatch: z.array(z.string()),
    failures: z.array(z.object({ code: z.string(), reason: z.string() })),
    message: z.string().optional(),
  }),
}) satisfies z.ZodType<SyncRun>;

const morningScanSchema = z.object({
  source: z.literal('morning_scan'),
  targetDate: marketDate,
  checkedAt: z.iso.datetime(),
  targetCount: z.number().int().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  incompleteCount: z.number().int().nonnegative(),
});

// serverNow 필드가 결측되어도 정상 동기화 이력 전체가 파싱 실패하지 않도록 optional 허용
const syncInventorySchema = z.object({
  morningScan: morningScanSchema.nullable().optional(),
  active: syncRunSchema.nullable(),
  latest: syncRunSchema.nullable(),
  runs: z.array(syncRunSchema),
  scopeNotice: z.string().min(1),
  serverNow: z.iso.datetime().optional(),
});

type SyncRunView = z.infer<typeof syncRunSchema>;
type SyncInventoryView = z.infer<typeof syncInventorySchema>;

interface SyncClockMeta {
  syncServerNowMs: number | null;
  clockSkewOffsetMs: number | null;
  receivedDuringClockOutage: boolean;
  awaitingInitialClock: boolean;
}

interface ObservedBarCacheEntry {
  count: number;
  fingerprint: string;
}

const syncStatusLabels: Record<SyncRun['status'], string> = {
  running: '동기화 중',
  succeeded: '완료',
  partial: '부분 완료',
  skipped: '스킵',
  interrupted: '중단',
  failed: '실패',
};

const syncWarningStatuses = new Set<SyncRun['status']>(['skipped', 'partial', 'interrupted', 'failed']);

const syncSourceMap: Record<string, '장후 동기화' | '장전 스캔' | '수동 실행'> = {
  '장후 동기화': '장후 동기화',
  post_close: '장후 동기화',
  post_close_sync: '장후 동기화',
  '장전 스캔': '장전 스캔',
  morning_scan: '장전 스캔',
  '수동 실행': '수동 실행',
  manual: '수동 실행',
  manual_sync: '수동 실행',
};

function hasOwnKey(obj: unknown, key: string): obj is Record<string, unknown> {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function readOwnPrivateField(sources: readonly unknown[], key: string): { found: boolean; value: unknown } {
  for (const source of sources) {
    if (hasOwnKey(source, key)) {
      return { found: true, value: source[key] };
    }
  }
  return { found: false, value: undefined };
}

/**
 * window.history.state(최상위 -> usr) 최신값을 최우선으로 읽고 location.state는 최후 폴백으로만 사용한다.
 * 명시적으로 기록된 키("", null, "all")는 hasOwnProperty로 판정해 다음 소스로 fallthrough 하지 않는다.
 */
function readDataPrivateState(locationState: unknown): DataPrivateState {
  const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
    ? (history.state as Record<string, unknown>)
    : null;
  const usrObj = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
    ? (histObj.usr as Record<string, unknown>)
    : null;
  const sources = [histObj, usrObj, locationState];

  const searchField = readOwnPrivateField(sources, 'dailySearch');
  const qualityField = readOwnPrivateField(sources, 'dailyQuality');
  const adjustmentField = readOwnPrivateField(sources, 'dailyAdjustment');
  const sourceField = readOwnPrivateField(sources, 'dailySource');
  const sortField = readOwnPrivateField(sources, 'dailySort');
  const syncRunField = readOwnPrivateField(sources, 'trackedSyncRunId');

  return {
    dailySearch: searchField.found && typeof searchField.value === 'string' ? searchField.value : '',
    dailyQuality: qualityField.found && typeof qualityField.value === 'string'
      && (DAILY_QUALITY_VALUES as readonly string[]).includes(qualityField.value)
      ? (qualityField.value as DailyQualityFilter)
      : 'all',
    dailyAdjustment: adjustmentField.found && typeof adjustmentField.value === 'string'
      && (DAILY_ADJUSTMENT_VALUES as readonly string[]).includes(adjustmentField.value)
      ? (adjustmentField.value as DailyAdjustmentFilter)
      : 'all',
    dailySource: sourceField.found && typeof sourceField.value === 'string'
      && (DAILY_SOURCE_VALUES as readonly string[]).includes(sourceField.value)
      ? (sourceField.value as DailySourceFilter)
      : 'all',
    dailySort: sortField.found && typeof sortField.value === 'string'
      && (DAILY_SORT_VALUES as readonly string[]).includes(sortField.value)
      ? (sortField.value as DailySortKey)
      : 'newest',
    trackedSyncRunId: syncRunField.found && typeof syncRunField.value === 'string' && syncRunField.value.length > 0
      ? syncRunField.value
      : null,
  };
}

/** 일봉 프라이빗 검색·필터·정렬·동기화 추적 상태를 URL 미노출 상태로 window.history.state 최상위와 usr에 함께 동기화한다. */
function persistDataPrivateHistory(next: DataPrivateState) {
  try {
    const base = history.state && typeof history.state === 'object' ? (history.state as Record<string, unknown>) : {};
    const existingUsr = hasOwnKey(base, 'usr') && base.usr && typeof base.usr === 'object'
      ? (base.usr as Record<string, unknown>)
      : {};
    const nextUsr = {
      ...existingUsr,
      dailySearch: next.dailySearch,
      dailyQuality: next.dailyQuality,
      dailyAdjustment: next.dailyAdjustment,
      dailySource: next.dailySource,
      dailySort: next.dailySort,
      trackedSyncRunId: next.trackedSyncRunId,
    };
    history.replaceState({
      ...base,
      usr: nextUsr,
      dailySearch: next.dailySearch,
      dailyQuality: next.dailyQuality,
      dailyAdjustment: next.dailyAdjustment,
      dailySource: next.dailySource,
      dailySort: next.dailySort,
      trackedSyncRunId: next.trackedSyncRunId,
    }, '');
  } catch {
    /* 브라우저 history 쓰기가 제한돼도 인메모리 탐색 상태는 정상 동작한다. */
  }
}

/**
 * 시세 동기화 실행 레코드의 출처 라벨을 3종 표준 배지 문구로 매핑한다.
 */
function resolveSyncSource(run: Pick<SyncRunView, 'sourceLabel' | 'trigger' | 'source'>) {
  const label = run.sourceLabel.trim();
  if (label && label in syncSourceMap) return syncSourceMap[label];
  if (run.source && run.source in syncSourceMap) return syncSourceMap[run.source];
  if (run.trigger in syncSourceMap) return syncSourceMap[run.trigger];
  return label || '수동 실행';
}

function syncSourceVariant(label: string) {
  if (label === '장후 동기화') return 'post-close';
  if (label === '장전 스캔') return 'morning-scan';
  return 'manual';
}

/**
 * 일봉 수집 기록의 triggerSource 값을 출처 배지 라벨로 매핑한다.
 */
function resolveDailySource(triggerSource: DailyRun['triggerSource']): '장후 동기화' | '수동 실행' {
  if (triggerSource === 'post_close_sync') return '장후 동기화';
  return '수동 실행';
}

/** 내림 정규화 백분율(미완료 상태에서 100%로 반올림 과장되지 않도록 제한). */
function formatPct(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  const ratio = numerator / denominator;
  if (ratio >= 1) return 100;
  return Math.min(99, Math.max(0, Math.floor(ratio * 100)));
}

/** 동기화 시작·완료 시각 차이를 한국어 소요 시간 문자열로 변환한다. */
function formatDuration(startedAt: string, finishedAt: string | null): string | null {
  if (!finishedAt) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const totalSeconds = Math.floor((endMs - startMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}초`;
  return `${minutes}분 ${seconds}초`;
}

/**
 * 워크벤치 서버 기준 시각(validServerNow)과 동기화 스냅샷 메타를 결합해 경과 시간을 계산한다.
 * - 워크벤치 /api/state가 실패·무효(!available || validServerNow === null)이면 무조건 null('기준 시각 미확인')을 반환한다.
 * - sync.serverNow 결측이거나 시계 장애 중 수신된 스냅샷은 앵커 없이 직접 validServerNow로 경과 시간을 계산한다.
 * - 기준 시각이 대상 시각보다 앞서는 역전/미래 시각(refMs < targetMs)도 '방금 전'으로 위장하지 않고 null을 반환한다.
 */
function syncFreshness(
  timestamp: string | null,
  meta: SyncClockMeta | null,
  available: boolean,
  validWorkbenchServerNow: number | null,
) {
  if (!timestamp || !available || validWorkbenchServerNow === null) return null;
  const targetMs = Date.parse(timestamp);
  if (!Number.isFinite(targetMs)) return null;

  const refMs =
    meta
    && !meta.receivedDuringClockOutage
    && meta.syncServerNowMs !== null
    && meta.clockSkewOffsetMs !== null
      ? validWorkbenchServerNow - meta.clockSkewOffsetMs
      : validWorkbenchServerNow;

  if (!Number.isFinite(refMs) || refMs < targetMs) return null;
  const diffMs = refMs - targetMs;
  const minutes = Math.floor(diffMs / 60_000);
  const stale = diffMs >= 7 * 86_400_000;
  if (minutes < 1) return { label: '방금 전', stale };
  if (minutes < 60) return { label: `${minutes}분 전`, stale };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { label: `${hours}시간 전`, stale };
  return { label: `${Math.floor(hours / 24)}일 전`, stale };
}

/** 일봉 수집 기록의 상태 변경을 감지하는 지문 문자열을 생성한다. */
function runFingerprint(run: DailyRun): string {
  return [
    run.id,
    run.status.observedAt ?? '',
    run.status.lastSuccessAt ?? '',
    run.status.phase,
    String(run.status.pages),
    run.coverageComplete ? '1' : '0',
    run.quality.state,
    String(run.quality.emptyWindows.length),
    run.nextDate ?? '',
    run.status.error ?? '',
  ].join('|');
}

/**
 * 일봉 수집 기록의 저장 봉 존재 여부(hasStoredBars)와 달력 교차검증 통과 여부(isPassed)를 완전 독립 판정한다.
 * - 지문이 일치하는 상세 관측값이 있으면 최우선 진실로 사용(observedCount > 0).
 * - 상세 관측값이 없을 때는 목록 메타데이터(status.pages - quality.emptyWindows.length > 0)로 판정.
 */
function evaluateDailyRunBars(
  run: DailyRun,
  observedCache: Record<string, ObservedBarCacheEntry>,
): { hasStoredBars: boolean; isPassed: boolean } {
  const entry = observedCache[run.id];
  const hasStoredBars = entry && entry.fingerprint === runFingerprint(run)
    ? entry.count > 0
    : (run.status.pages - run.quality.emptyWindows.length) > 0;
  const isPassed = hasStoredBars && run.quality.state === 'passed';
  return { hasStoredBars, isPassed };
}

/** 종목별 일치 일봉 목록을 4가지 독립 케이스(0봉 / 미검증·부분 / 불일치 / 통과)로 요약한다. */
function summarizeSymbolDailyCoverage(
  matchingRuns: DailyRun[],
  observedCache: Record<string, ObservedBarCacheEntry>,
): {
  hasStored: boolean;
  hasPassed: boolean;
  label: string;
  tone: 'passed' | 'stored' | 'missing';
  bestRun: DailyRun | null;
} {
  if (matchingRuns.length === 0) {
    return { hasStored: false, hasPassed: false, label: '미확보', tone: 'missing', bestRun: null };
  }
  const evaluated = matchingRuns.map(item => ({
    run: item,
    ...evaluateDailyRunBars(item, observedCache),
  }));
  const passedEntry = evaluated.find(e => e.isPassed);
  if (passedEntry) {
    return {
      hasStored: true,
      hasPassed: true,
      label: '확보 · 통과',
      tone: 'passed',
      bestRun: passedEntry.run,
    };
  }
  const storedEntries = evaluated.filter(e => e.hasStoredBars);
  if (storedEntries.length > 0) {
    const failedEntry = storedEntries.find(e => e.run.quality.state === 'failed');
    if (failedEntry) {
      return {
        hasStored: true,
        hasPassed: false,
        label: '확보 · 달력 불일치',
        tone: 'stored',
        bestRun: failedEntry.run,
      };
    }
    const unverifiedEntry = storedEntries.find(e => e.run.quality.state === 'unverified');
    if (unverifiedEntry) {
      return {
        hasStored: true,
        hasPassed: false,
        label: '확보 · 달력 미검증',
        tone: 'stored',
        bestRun: unverifiedEntry.run,
      };
    }
    return {
      hasStored: true,
      hasPassed: false,
      label: '일부 확보 · 대조 대기',
      tone: 'stored',
      bestRun: storedEntries[0].run,
    };
  }
  return {
    hasStored: false,
    hasPassed: false,
    label: '저장 없음/수집 대기',
    tone: 'missing',
    bestRun: matchingRuns[0],
  };
}

/** 일봉 기록이 오류·불일치·미완료 등 점검 대상 문제 기록인지 판별한다. */
function isProblemDailyRun(run: DailyRun): boolean {
  return run.quality.state === 'failed' || Boolean(run.status.error) || !run.coverageComplete;
}

/** 문제 우선 정렬 시 심각도 가중치를 반환한다. */
function dailyProblemRank(run: DailyRun): number {
  if (run.status.error) return 4;
  if (run.quality.state === 'failed') return 3;
  if (!run.coverageComplete) return 2;
  if (run.quality.state === 'unverified' || run.quality.state === 'pending') return 1;
  return 0;
}

/** CSV 셀 수식 인젝션 방어(선행 탭/CR/LF 및 ASCII 제어문자·공백 뒤 =,+,-,@ 앞 ' 접두) 및 RFC 4180 따옴표 이스케이프. */
function escapeCsvCell(raw: string): string {
  const guarded = CSV_DANGEROUS_PATTERN.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

/** 서버 기준 시각(validServerNow)으로 KST YYYY-MM-DD 또는 undated 파일명 날짜 스탬프를 반환한다. */
function buildDateStamp(validServerNow: number | null): string {
  if (validServerNow === null) return 'undated';
  return new Date(validServerNow + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 선택한 KIS 일봉 수집 기록의 상세 패널.
 * 내부 `.badge` 요소는 정확히 3개만 유지하며, 기기 시계 폴백 없이 서버 기준 시각으로만 신선도를 판정한다.
 */
function DailyDetail({
  id,
  revision,
  runs,
  masterMap,
  onSettled,
  onBarsObserved,
}: {
  id: string;
  revision: number;
  runs: DailyRun[];
  masterMap: Map<string, MasterInstrument>;
  onSettled: (id: string | null) => void;
  onBarsObserved: (run: DailyRun, barCount: number) => void;
}) {
  const serverNow = useServerNow();
  const validServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0
    ? serverNow
    : null;
  const [detail, setDetail] = useState<{ run: DailyRun; bars: StoredBar[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [barsPage, setBarsPage] = useState(1);
  const [exportFeedback, setExportFeedback] = useState('');

  // 기록 변경 또는 새로고침(revision 증가) 시 OHLCV 페이지네이션을 1페이지로 초기화
  useEffect(() => {
    setBarsPage(1);
    setExportFeedback('');
  }, [id, revision]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    onSettled(null);
    void (async () => {
      try {
        const response = await fetch(`/api/data/daily/${id}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error();
        const next = dailyDetailSchema.parse(await response.json());
        if (
          next.run.id !== id
          || next.bars.some(bar => bar.code !== next.run.code || bar.adjustment !== next.run.adjustment)
        ) {
          throw new Error();
        }
        if (!controller.signal.aborted) {
          setDetail(next);
          onBarsObserved(next.run, next.bars.length);
        }
      } catch {
        if (!controller.signal.aborted) setError('상세 조회 실패');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          onSettled(id);
        }
      }
    })();
    return () => controller.abort();
  }, [id, revision, onSettled, onBarsObserved]);

  const run = detail?.run;
  const bars = detail?.bars ?? [];
  const totalBarPages = Math.max(1, Math.ceil(bars.length / BARS_PAGE_SIZE));

  // bars 길이가 줄어들어 현재 페이지가 총 페이지 수를 초과하면 유효 마지막 페이지로 클램핑
  useEffect(() => {
    setBarsPage(prev => (prev > totalBarPages ? totalBarPages : prev));
  }, [totalBarPages]);

  const dailySource = resolveDailySource(run?.triggerSource);
  const masterInfo = run ? masterMap.get(run.code) : undefined;
  const lastSuccess = run
    && [...runs, run]
      .filter(row => row.code === run.code && row.adjustment === run.adjustment && row.status.lastSuccessAt)
      .map(row => row.status.lastSuccessAt!)
      .sort()
      .at(-1);

  const freshnessBadgeText = !run
    ? ''
    : run.status.error
      ? (bars.length ? '수집 실패 · 이전 저장분' : '수집 실패 · 저장 없음')
      : run.status.phase === 'loading'
        ? '수집 중'
        : !bars.length
          ? '저장 없음'
          : validServerNow === null
            ? '신선도 미확인'
            : freshness(run.status, validServerNow).phase === 'stale'
              ? '수집 후 오래됨'
              : '저장 스냅샷';

  // 구간 OHLCV 요약 계산
  const latestBar = bars.length > 0 ? bars[bars.length - 1] : null;
  const prevBar = bars.length >= 2 ? bars[bars.length - 2] : null;
  const periodHigh = bars.length > 0 ? Math.max(...bars.map(bar => bar.high)) : null;
  const periodLow = bars.length > 0 ? Math.min(...bars.map(bar => bar.low)) : null;
  const avgVolume = bars.length > 0
    ? Math.round(bars.reduce((sum, bar) => sum + bar.volume, 0) / bars.length)
    : null;
  const prevChangeText = bars.length < 2
    ? '단일 거래일'
    : !prevBar || !latestBar || prevBar.close <= 0
      ? '계산 불가'
      : (() => {
        const pct = ((latestBar.close - prevBar.close) / prevBar.close) * 100;
        return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
      })();

  const currentBarPage = Math.min(barsPage, totalBarPages);
  const barPageStart = (currentBarPage - 1) * BARS_PAGE_SIZE;
  const visibleBars = bars.slice(barPageStart, barPageStart + BARS_PAGE_SIZE);

  function exportOhlcvCsv() {
    if (!run || bars.length === 0) return;
    const stamp = buildDateStamp(validServerNow);
    const filename = `data-daily-ohlcv-${run.code}-${run.adjustment}-${stamp}.csv`;
    const header = [
      '종목코드',
      '종목명',
      '주가정책',
      '거래일',
      '시가',
      '고가',
      '저가',
      '종가',
      '거래량',
      '수집 시각(KST)',
    ].map(escapeCsvCell).join(',');
    const rows = bars.map(bar => [
      run.code,
      masterInfo?.name ?? '',
      policy(run),
      date(bar.date),
      String(bar.open),
      String(bar.high),
      String(bar.low),
      String(bar.close),
      String(bar.volume),
      formatKstString(bar.collectedAt),
    ].map(escapeCsvCell).join(','));
    const csv = `\uFEFF${[header, ...rows].join('\r\n')}`;
    downloadLocalFile(filename, csv, 'text/csv;charset=utf-8');
    setExportFeedback(`OHLCV CSV(${bars.length}봉 · ${filename})을 내려받았습니다.`);
  }

  return (
    <section aria-label="일봉 수집 상세" className="top-gap data-detail" aria-busy={loading}>
      {loading && <p role="status">상세 조회 중{detail && ' · 이전 표시를 확인 중입니다.'}</p>}
      {error && (
        <p role="alert" className="soft-note">
          {error}
          {detail && ' · 이전 표시는 최신 확인값이 아닙니다.'} 저장 상태 새로고침으로 다시 확인하세요.
        </p>
      )}
      {run && (
        <>
          <h3>
            {run.code} · {policy(run)} · KRX
          </h3>
          {masterInfo && (
            <div className="data-pill-row" data-testid="daily-master-pills">
              <span className="data-pill">{masterInfo.name}</span>
              <span className="data-pill">{masterInfo.exchange}</span>
              <span className="data-pill">{masterInfo.kind === 'etf' ? 'ETF' : '주식'}</span>
              {masterInfo.tradingHalted && <span className="data-pill data-pill--warn">거래정지</span>}
              {masterInfo.liquidation && <span className="data-pill data-pill--danger">정리매매</span>}
            </div>
          )}
          <div className="toolbar">
            <Badge>{run.coverageComplete ? '구간 수집 종료' : run.status.pages ? '일부 수집' : '수집 전'}</Badge>
            <Badge>{qualityLabels[run.quality.state]}</Badge>
            <Badge>{freshnessBadgeText}</Badge>
          </div>
          {run.status.error && <p role="alert" className="soft-note">{run.status.error}</p>}
          <dl className="data-facts inventory-range">
            <div>
              <dt>저장 범위</dt>
              <dd>
                <strong>저장 {bars.length}봉</strong>
                {bars.length > 0 && (
                  <small>
                    {date(bars[0].date)} ~ {date(bars.at(-1)!.date)}
                  </small>
                )}
              </dd>
            </div>
            <div>
              <dt>미수집 구간</dt>
              <dd>{run.nextDate ? `${date(run.nextDate)} ~ ${date(run.to)}` : '없음 · 품질 판정은 별도'}</dd>
            </div>
          </dl>
          {bars.length > 0 && latestBar && periodHigh !== null && periodLow !== null && avgVolume !== null && (
            <dl className="ohlcv-summary-strip" data-testid="ohlcv-summary-strip">
              <div>
                <dt>최근 종가</dt>
                <dd>{latestBar.close.toLocaleString('ko-KR')}원</dd>
              </div>
              <div>
                <dt>기간 최고 / 최저</dt>
                <dd>
                  {periodHigh.toLocaleString('ko-KR')} / {periodLow.toLocaleString('ko-KR')}원
                </dd>
              </div>
              <div>
                <dt>평균 거래량</dt>
                <dd>{avgVolume.toLocaleString('ko-KR')}주</dd>
              </div>
              <div>
                <dt>직전 봉 대비</dt>
                <dd>{prevChangeText}</dd>
              </div>
            </dl>
          )}
          <p className="inventory-quality">
            {run.quality.state === 'pending'
              ? '누락 일수 미확인 · 수집이 끝나면 대조합니다.'
              : run.quality.state === 'unverified'
                ? `누락 일수 미확인 · 평일 누락 후보 ${run.quality.candidateMissingDates.length}일`
                : `입력 달력상 누락 ${run.quality.missingDates.length}일 · 예상 밖 거래일 ${run.quality.unexpectedDates.length}일`}
          </p>
          <details>
            <summary>품질 상세 펼치기</summary>
            {run.calendar ? (
              <p>입력 달력 {run.calendar.source} · 출처 진위·공식 달력 인증 아님</p>
            ) : (
              <p>달력 미제공 · 휴장·상장 전·정지를 판정하지 않습니다.</p>
            )}
            {['passed', 'failed'].includes(run.quality.state) && (
              <>
                <p>입력 달력상 누락: {run.quality.missingDates.map(date).join(', ') || '없음'}</p>
                <p>예상 밖 거래일: {run.quality.unexpectedDates.map(date).join(', ') || '없음'}</p>
              </>
            )}
            {run.quality.state === 'unverified' && (
              <p>평일 누락 후보: {run.quality.candidateMissingDates.map(date).join(', ') || '없음'}</p>
            )}
            <p>
              저장 응답에서 중복 제거 {run.quality.duplicates}건 · 빈 응답 {run.quality.emptyWindows.length}구간
            </p>
            {run.quality.emptyWindows.map(window => (
              <p key={window.from}>
                {date(window.from)} ~ {date(window.to)}
              </p>
            ))}
          </details>
          <details>
            <summary>수집 시각·출처·기록 ID</summary>
            <dl className="data-facts">
              <div>
                <dt>요청 기간</dt>
                <dd>
                  {date(run.from)} ~ {date(run.to)}
                </dd>
              </div>
              <div>
                <dt>응답 저장 구간</dt>
                <dd>
                  {run.status.pages}구간
                  {run.status.pages > 0 && (
                    <>
                      {' '}
                      · {date(run.from)} ~ {date(run.nextDate ? addDays(run.nextDate, -1) : run.to)}
                    </>
                  )}
                  <small>저장 구간 안에도 누락 거래일이 있을 수 있습니다.</small>
                </dd>
              </div>
              <div>
                <dt>최근 수집 시도</dt>
                <dd>{time(run.status.observedAt)}</dd>
              </div>
              <div>
                <dt>이번 기록 전체 성공</dt>
                <dd>{time(run.status.lastSuccessAt)}</dd>
              </div>
              <div>
                <dt>동일 종목·정책 마지막 전체 성공</dt>
                <dd data-testid="daily-last-success">
                  {time(lastSuccess ?? null)}
                  <small>다른 수집 ID·요청 기간의 성공일 수 있습니다.</small>
                </dd>
              </div>
              <div>
                <dt>출처·수집 기준일</dt>
                <dd>
                  <span className="daily-source-row">
                    <span
                      className={`sync-source-chip sync-source-chip--${syncSourceVariant(dailySource)}`}
                      data-testid="daily-source-badge"
                    >
                      {dailySource}
                    </span>
                    <span>
                      KIS 모의 REST · {date(run.captureDate)}
                    </span>
                  </span>
                  <small data-testid="daily-scope-notice">{scopeNotice}</small>
                  <small>현재 시세·PIT 인증 아님</small>
                </dd>
              </div>
              <div>
                <dt>수집 ID</dt>
                <dd>
                  <code>{run.id}</code>
                  {run.syncRunId && <small>동기화 연결 ID: {run.syncRunId}</small>}
                </dd>
              </div>
            </dl>
          </details>
          <details>
            <summary>저장 거래일 펼치기</summary>
            {bars.length ? (
              <div className="ohlcv-section">
                <div className="ohlcv-tools">
                  <span className="muted">
                    총 {bars.length.toLocaleString('ko-KR')}봉 (OHLCV)
                  </span>
                  <button
                    type="button"
                    className="button secondary small-button"
                    onClick={exportOhlcvCsv}
                  >
                    <Download size={12} aria-hidden="true" />
                    OHLCV CSV 내보내기
                  </button>
                </div>
                {exportFeedback && (
                  <p className="data-live-note" role="status" aria-live="polite">
                    {exportFeedback}
                  </p>
                )}
                <div className="table-scroll">
                  <table className="ohlcv-table">
                    <thead>
                      <tr>
                        <th>거래일</th>
                        <th>시가</th>
                        <th>고가</th>
                        <th>저가</th>
                        <th>종가</th>
                        <th>거래량</th>
                        <th>수집 시각 (KST)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleBars.map(bar => (
                        <tr key={bar.date}>
                          <td className="number">{date(bar.date)}</td>
                          <td className="number">{bar.open.toLocaleString('ko-KR')}</td>
                          <td className="number">{bar.high.toLocaleString('ko-KR')}</td>
                          <td className="number">{bar.low.toLocaleString('ko-KR')}</td>
                          <td className="number">{bar.close.toLocaleString('ko-KR')}</td>
                          <td className="number">{bar.volume.toLocaleString('ko-KR')}</td>
                          <td>{time(bar.collectedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {bars.length > BARS_PAGE_SIZE && (
                  <nav className="data-pagination" aria-label="저장 거래일 페이지 이동">
                    <span>
                      {barPageStart + 1}–{Math.min(barPageStart + BARS_PAGE_SIZE, bars.length)} / 총{' '}
                      {bars.length.toLocaleString('ko-KR')}봉
                    </span>
                    <div className="data-page-buttons">
                      <button
                        type="button"
                        className="button secondary small-button"
                        disabled={currentBarPage <= 1}
                        onClick={() => setBarsPage(Math.max(1, currentBarPage - 1))}
                      >
                        이전 페이지
                      </button>
                      <span className="data-page-indicator">
                        {currentBarPage} / {totalBarPages}
                      </span>
                      <button
                        type="button"
                        className="button secondary small-button"
                        disabled={currentBarPage >= totalBarPages}
                        onClick={() => setBarsPage(Math.min(totalBarPages, currentBarPage + 1))}
                      >
                        다음 페이지
                      </button>
                    </div>
                  </nav>
                )}
              </div>
            ) : (
              <p>저장된 거래일이 없습니다. 합성 봉이나 0원으로 채우지 않습니다.</p>
            )}
          </details>
          <p className="inventory-caption">백테스트에서 수집 기록의 종목·기간·정책을 확인하세요.</p>
          <Link className="text-link inventory-next" to={`/backtest?source=stored&run=${run.id}`}>
            백테스트에서 저장 일봉 확인 →
          </Link>
        </>
      )}
    </section>
  );
}

/**
 * `/data` 데이터 상태 관제 화면.
 * 4탭 WAI-ARIA 도움말, 상단 4카드 데이터 건전성 HUD, 4대 저장 자료 섹션 고도화,
 * 하단 3카드 커버리지·건강도·로컬 백업 진단 허브를 완전 읽기 전용(POST 0건)으로 제공한다.
 */
export function DataStatus() {
  const { state, server, available, status, realtime, connection } = useWorkbench();
  const serverNow = useServerNow();
  const location = useLocation();
  const { search, hash } = location;
  const params = new URLSearchParams(search);
  const navigate = useNavigate();
  const helpPanelId = useId();

  const [master, setMaster] = useState<MasterDataSnapshot | null>(null);
  const [runs, setRuns] = useState<DailyRun[] | null>(null);
  const [sync, setSync] = useState<SyncInventoryView | null>(null);
  const [syncClockMeta, setSyncClockMeta] = useState<SyncClockMeta | null>(null);
  const [masterFetchPhase, setMasterFetchPhase] = useState<FetchPhase>('idle');
  const [runsFetchPhase, setRunsFetchPhase] = useState<FetchPhase>('idle');
  const [syncFetchPhase, setSyncFetchPhase] = useState<FetchPhase>('idle');
  const [masterError, setMasterError] = useState('');
  const [runsError, setRunsError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [observedRunBarCounts, setObservedRunBarCounts] = useState<Record<string, ObservedBarCacheEntry>>({});

  const [helpOpen, setHelpOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [exportFeedback, setExportFeedback] = useState('');

  const [privateState, setPrivateState] = useState<DataPrivateState>(() => readDataPrivateState(location.state));
  const privateStateRef = useRef<DataPrivateState>(privateState);
  privateStateRef.current = privateState;

  const validServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0
    ? serverNow
    : null;
  const validServerNowRef = useRef<number | null>(validServerNow);
  validServerNowRef.current = validServerNow;
  const availableRef = useRef<boolean>(available);
  availableRef.current = available;
  const statusPhaseRef = useRef(status.phase);
  statusPhaseRef.current = status.phase;
  const serverRef = useRef(server);
  serverRef.current = server;

  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const dailySearchRef = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const alignedHash = useRef('');
  const copyTimerRef = useRef<number | null>(null);

  const handleBarsObserved = useCallback((observedRun: DailyRun, barCount: number) => {
    const fp = runFingerprint(observedRun);
    setObservedRunBarCounts(prev => {
      const existing = prev[observedRun.id];
      if (existing && existing.count === barCount && existing.fingerprint === fp) return prev;
      return { ...prev, [observedRun.id]: { count: barCount, fingerprint: fp } };
    });
  }, []);

  // 초기 부트스트랩 직후 /api/state 응답이 도착하면 정상 수신 시에만 skew 오프셋을 확정하고, 초기 시계 장애면 장애 수신으로 전환한다.
  useEffect(() => {
    if (!syncClockMeta || !syncClockMeta.awaitingInitialClock) return;
    if (available && validServerNow !== null) {
      setSyncClockMeta(prev => (prev && prev.awaitingInitialClock
        ? {
          ...prev,
          clockSkewOffsetMs: prev.syncServerNowMs !== null ? validServerNow - prev.syncServerNowMs : null,
          receivedDuringClockOutage: false,
          awaitingInitialClock: false,
        }
        : prev));
    } else if (status.phase !== 'loading') {
      setSyncClockMeta(prev => (prev && prev.awaitingInitialClock
        ? {
          ...prev,
          clockSkewOffsetMs: null,
          receivedDuringClockOutage: true,
          awaitingInitialClock: false,
        }
        : prev));
    }
  }, [available, validServerNow, status.phase, syncClockMeta]);

  // 뒤로·앞으로 가기, URL 파라미터 교체, instanceId 리마운트 시 window.history.state 최신값 최우선 복원
  useLayoutEffect(() => {
    const restored = readDataPrivateState(location.state);
    privateStateRef.current = restored;
    setPrivateState(restored);
    const hasAnyNonDefault = Boolean(
      restored.dailySearch
      || restored.dailyQuality !== 'all'
      || restored.dailyAdjustment !== 'all'
      || restored.dailySource !== 'all'
      || restored.dailySort !== 'newest'
      || restored.trackedSyncRunId !== null,
    );
    const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
      ? (history.state as Record<string, unknown>)
      : null;
    const usrObj = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
      ? (histObj.usr as Record<string, unknown>)
      : null;
    const hasExplicitUsrState = Boolean(
      usrObj && (
        hasOwnKey(usrObj, 'dailySearch')
        || hasOwnKey(usrObj, 'dailyQuality')
        || hasOwnKey(usrObj, 'dailyAdjustment')
        || hasOwnKey(usrObj, 'dailySource')
        || hasOwnKey(usrObj, 'dailySort')
        || hasOwnKey(usrObj, 'trackedSyncRunId')
      ),
    );
    if (hasAnyNonDefault || hasExplicitUsrState) {
      persistDataPrivateHistory(restored);
    }
  }, [location.key, location.state]);

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  // 오류 후 재조회(in-flight) 중에는 직전 실패 상태를 유지하고, 성공 완료 시에만 오류 해제·데이터 갱신·ready 전환을 원자적으로 반영한다.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void Promise.allSettled([
      (async () => {
        try {
          const response = await fetch('/api/data/master', { signal });
          if (!response.ok) throw new Error();
          const next = masterDataSchema.parse(await response.json());
          if (!controller.signal.aborted) {
            setMaster(next);
            setMasterError('');
            setMasterFetchPhase('ready');
          }
        } catch {
          if (!controller.signal.aborted) {
            setMasterError('마스터 조회 실패');
            setMasterFetchPhase('error');
          }
        }
      })(),
      (async () => {
        try {
          const response = await fetch('/api/data/daily', { signal });
          if (!response.ok) throw new Error();
          const next = dailyRunsSchema.parse(await response.json());
          if (!controller.signal.aborted) {
            setRuns(next.runs);
            // 목록 새로고침 성공 시 지문이 달라진 과거 상세 관측 캐시는 즉시 제거한다.
            const latestById = new Map(next.runs.map(item => [item.id, runFingerprint(item)]));
            setObservedRunBarCounts(prev => {
              let changed = false;
              const pruned: Record<string, ObservedBarCacheEntry> = {};
              for (const [runId, entry] of Object.entries(prev)) {
                if (latestById.get(runId) === entry.fingerprint) {
                  pruned[runId] = entry;
                } else {
                  changed = true;
                }
              }
              return changed ? pruned : prev;
            });
            setRunsError('');
            setRunsFetchPhase('ready');
          }
        } catch {
          if (!controller.signal.aborted) {
            setRunsError('일봉 목록 조회 실패');
            setRunsFetchPhase('error');
          }
        }
      })(),
      (async () => {
        try {
          const response = await fetch('/api/data/sync?limit=10', { signal });
          if (!response.ok) throw new Error();
          const next = syncInventorySchema.parse(await response.json());
          if (!controller.signal.aborted) {
            const parsedSyncNow = next.serverNow ? Date.parse(next.serverNow) : NaN;
            const syncServerNowMs = Number.isFinite(parsedSyncNow) && parsedSyncNow > 0 ? parsedSyncNow : null;
            const clockHealthy = availableRef.current && validServerNowRef.current !== null;
            const initialBootLoading = !clockHealthy && statusPhaseRef.current === 'loading' && !serverRef.current;
            setSync(next);
            setSyncClockMeta({
              syncServerNowMs,
              clockSkewOffsetMs:
                syncServerNowMs !== null && clockHealthy
                  ? validServerNowRef.current! - syncServerNowMs
                  : null,
              receivedDuringClockOutage: !clockHealthy && !initialBootLoading,
              awaitingInitialClock: initialBootLoading && syncServerNowMs !== null,
            });
            setSyncError('');
            setSyncFetchPhase('ready');
          }
        } catch {
          if (!controller.signal.aborted) {
            setSyncError('시세 동기화 조회 실패');
            setSyncFetchPhase('error');
          }
        }
      })(),
    ]).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [revision]);

  // 마스터 종목 코드 → 종목 정보 맵 (활성 등록 종목과 제외 종목 구분)
  const activeMasterMap = new Map<string, MasterInstrument>();
  const masterMap = new Map<string, MasterInstrument>();
  if (master) {
    for (const item of master.instruments) {
      activeMasterMap.set(item.code, item);
      masterMap.set(item.code, item);
    }
    for (const item of master.removed) {
      if (!masterMap.has(item.code)) masterMap.set(item.code, item);
    }
  }

  const {
    dailySearch,
    dailyQuality,
    dailyAdjustment,
    dailySource,
    dailySort,
    trackedSyncRunId,
  } = privateState;

  const searchTerm = dailySearch.trim().toLowerCase();
  const hasDailyFilterActive = Boolean(
    searchTerm
    || dailyQuality !== 'all'
    || dailyAdjustment !== 'all'
    || dailySource !== 'all'
    || dailySort !== 'newest'
    || trackedSyncRunId !== null,
  );

  // 일봉 다차원 필터 & 정렬 (무필터 기본 newest에서는 원본 순서 tie-breaker 보존)
  const indexedRuns = (runs ?? []).map((item, originalIndex) => ({
    run: item,
    originalIndex,
    timeMs: Date.parse(item.status.observedAt ?? item.startedAt),
  }));

  const filteredIndexedRuns = indexedRuns
    .filter(({ run: item }) => {
      if (trackedSyncRunId !== null && item.syncRunId !== trackedSyncRunId) return false;
      if (dailyQuality === 'problem') {
        if (!isProblemDailyRun(item)) return false;
      } else if (dailyQuality !== 'all' && item.quality.state !== dailyQuality) {
        return false;
      }
      if (dailyAdjustment !== 'all' && item.adjustment !== dailyAdjustment) return false;
      if (dailySource === 'post_close_sync' && item.triggerSource !== 'post_close_sync') return false;
      if (dailySource === 'manual' && item.triggerSource === 'post_close_sync') return false;
      if (searchTerm) {
        const stockName = masterMap.get(item.code)?.name ?? '';
        const haystack = `${item.code} ${stockName} ${item.id} ${item.syncRunId ?? ''}`.toLowerCase();
        if (!haystack.includes(searchTerm)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aTime = Number.isFinite(a.timeMs) ? a.timeMs : 0;
      const bTime = Number.isFinite(b.timeMs) ? b.timeMs : 0;
      if (dailySort === 'oldest') return aTime - bTime || b.originalIndex - a.originalIndex;
      if (dailySort === 'code') {
        const codeCmp = a.run.code.localeCompare(b.run.code, 'ko');
        if (codeCmp !== 0) return codeCmp;
        return bTime - aTime || a.originalIndex - b.originalIndex;
      }
      if (dailySort === 'problem') {
        const diff = dailyProblemRank(b.run) - dailyProblemRank(a.run);
        if (diff !== 0) return diff;
        return bTime - aTime || a.originalIndex - b.originalIndex;
      }
      if (!hasDailyFilterActive) return a.originalIndex - b.originalIndex;
      return bTime - aTime || a.originalIndex - b.originalIndex;
    });

  const filteredRuns = filteredIndexedRuns.map(entry => entry.run);

  const requested = params.get('run');
  const requestedRun = requested !== null ? runs?.find(item => item.id === requested) : undefined;
  const selected = requested !== null ? requestedRun : filteredRuns[0];
  const selectedHiddenByFilter = Boolean(
    requested !== null && selected && !filteredRuns.some(item => item.id === selected.id),
  );

  const [settledDetail, setSettledDetail] = useState<string | null>(null);
  const waitingForDetail = (hash === '#inventory-demo' || hash === '#inventory-hub')
    && Boolean(selected)
    && settledDetail !== selected?.id;

  useEffect(() => {
    if (!hash) {
      alignedHash.current = '';
      return;
    }
    if (
      loading
      || waitingForDetail
      || alignedHash.current === hash
      || !['#inventory-sync', '#inventory-master', '#inventory-daily', '#inventory-demo', '#inventory-hub'].includes(hash)
    ) {
      return;
    }
    const target = document.getElementById(hash.slice(1));
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      alignedHash.current = hash;
      const active = document.activeElement;
      const trigger = active instanceof HTMLAnchorElement && active.hash === hash;
      if (active !== document.body && active !== target && !trigger) return;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash, loading, waitingForDetail]);

  function buildNextUsrState(nextPrivate: DataPrivateState) {
    const existingState = location.state && typeof location.state === 'object'
      ? (location.state as Record<string, unknown>)
      : {};
    return {
      ...existingState,
      dailySearch: nextPrivate.dailySearch,
      dailyQuality: nextPrivate.dailyQuality,
      dailyAdjustment: nextPrivate.dailyAdjustment,
      dailySource: nextPrivate.dailySource,
      dailySort: nextPrivate.dailySort,
      trackedSyncRunId: nextPrivate.trackedSyncRunId,
    };
  }

  function applyPrivateState(patch: Partial<DataPrivateState>): DataPrivateState {
    const next: DataPrivateState = { ...privateStateRef.current, ...patch };
    privateStateRef.current = next;
    setPrivateState(next);
    persistDataPrivateHistory(next);
    return next;
  }

  function resetDailyFilters() {
    applyPrivateState(DEFAULT_DATA_PRIVATE_STATE);
  }

  function choose(id: string, privatePatch?: Partial<DataPrivateState>) {
    const nextPrivate: DataPrivateState = privatePatch
      ? { ...privateStateRef.current, ...privatePatch }
      : privateStateRef.current;
    privateStateRef.current = nextPrivate;
    setPrivateState(nextPrivate);
    const next = new URLSearchParams(params);
    next.set('run', id);
    navigate({ search: next.toString(), hash }, { state: buildNextUsrState(nextPrivate) });
  }

  function scrollToSection(sectionId: string) {
    const el = document.getElementById(sectionId);
    if (el) {
      el.scrollIntoView({ block: 'start' });
      el.focus({ preventScroll: true });
    }
  }

  function filterProblemRuns() {
    applyPrivateState({
      ...DEFAULT_DATA_PRIVATE_STATE,
      dailyQuality: 'problem',
      dailySort: 'problem',
    });
    scrollToSection('inventory-daily');
  }

  function filterBySyncRunId(runId: string) {
    applyPrivateState({
      ...DEFAULT_DATA_PRIVATE_STATE,
      trackedSyncRunId: runId,
    });
    scrollToSection('inventory-daily');
  }

  function selectDailyRunFromHub(runId: string) {
    choose(runId, DEFAULT_DATA_PRIVATE_STATE);
    scrollToSection('inventory-daily');
  }

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  async function copyToClipboard(key: string, text: string, successMessage: string) {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    const result = await copyToClipboardWithResult(text);
    if (result.ok) {
      setCopiedKey(key);
      setCopyFeedback(successMessage);
    } else if (result.reason === 'unavailable') {
      setCopiedKey(null);
      setCopyFeedback('클립보드 접근이 제한된 환경입니다. 내용을 직접 선택해 복사하세요.');
    } else {
      setCopiedKey(null);
      setCopyFeedback('클립보드 복사를 완료하지 못했습니다. 내용을 직접 선택해 복사하세요.');
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      setCopyFeedback('');
    }, 3000);
  }

  // 원천별 최신 확인 상태 (직전 오류 후 재시도 in-flight 동안에는 false 유지)
  const workbenchKnown = Boolean(server && available);
  const masterKnown = master !== null && masterFetchPhase === 'ready' && !masterError;
  const runsKnown = runs !== null && runsFetchPhase === 'ready' && !runsError;
  const syncKnown = sync !== null && syncFetchPhase === 'ready' && !syncError;

  // 동기화 요약 계산
  const displayRun = sync?.active ?? sync?.latest ?? null;
  const displaySource = displayRun ? resolveSyncSource(displayRun) : null;
  const displayWarning = displayRun !== null && syncWarningStatuses.has(displayRun.status);
  const displayTimestamp = displayRun ? (displayRun.finishedAt ?? displayRun.startedAt) : null;
  const displayFreshness = displayRun
    ? syncFreshness(displayTimestamp, syncClockMeta, available, validServerNow)
    : null;
  const displayDuration = displayRun ? formatDuration(displayRun.startedAt, displayRun.finishedAt) : null;
  const displayIssuesCount = displayRun
    ? displayRun.summary.failures.length
      + displayRun.summary.omitted.length
      + displayRun.summary.halted.length
      + displayRun.summary.mismatch.length
    : 0;
  const previousWarningRun =
    sync?.active?.status === 'running'
    && sync.latest !== null
    && sync.latest.runId !== sync.active.runId
    && syncWarningStatuses.has(sync.latest.status)
      ? sync.latest
      : null;
  const previousWarningTimestamp = previousWarningRun
    ? (previousWarningRun.finishedAt ?? previousWarningRun.startedAt)
    : null;
  const morningScan = sync?.morningScan ?? null;
  const recentRuns = sync?.runs.slice(0, 10) ?? [];

  // syncRunId -> 연결 일봉 건수 맵
  const syncRunDailyCountMap = new Map<string, number>();
  if (runs) {
    for (const item of runs) {
      if (item.syncRunId) {
        syncRunDailyCountMap.set(item.syncRunId, (syncRunDailyCountMap.get(item.syncRunId) ?? 0) + 1);
      }
    }
  }

  // 마스터 통계 (최초 수집 실패와 저장 스냅샷, tradingHalted/liquidation 결측을 모두 엄격 분리)
  const hasMasterSnapshot = Boolean(
    masterKnown
    && master !== null
    && (
      master.instruments.length > 0
      || master.sources.some(src => src.lastSuccessAt !== null && src.count > 0)
      || (master.sources.length > 0 && master.sources.every(src => src.phase === 'ready' && src.lastSuccessAt !== null))
    ),
  );
  const masterInitialCollectionFailed = Boolean(
    masterKnown
    && master !== null
    && !hasMasterSnapshot
    && master.sources.length > 0
    && master.sources.some(src => src.phase === 'error'),
  );
  const masterInitialUnconfirmed = Boolean(
    masterKnown
    && master !== null
    && !hasMasterSnapshot
    && master.sources.length > 0,
  );
  const masterTotalCount = hasMasterSnapshot && master
    ? Math.max(
      master.sources.reduce((sum, src) => sum + src.count, 0),
      master.instruments.length,
    )
    : 0;
  const masterStockCount = hasMasterSnapshot && master ? master.instruments.filter(item => item.kind === 'stock').length : 0;
  const masterEtfCount = hasMasterSnapshot && master ? master.instruments.filter(item => item.kind === 'etf').length : 0;
  const masterHaltedItems = hasMasterSnapshot && master ? master.instruments.filter(item => item.tradingHalted === true) : [];
  const masterHaltedUnknownCount = hasMasterSnapshot && master
    ? master.instruments.filter(item => item.tradingHalted === undefined).length
    : 0;
  const masterLiquidationItems = hasMasterSnapshot && master ? master.instruments.filter(item => item.liquidation === true) : [];
  const masterLiquidationUnknownCount = hasMasterSnapshot && master
    ? master.instruments.filter(item => item.liquidation === undefined).length
    : 0;
  // 행 단위 합집합 고유 종목 수(tradingHalted 또는 liquidation 중 하나라도 결측인 고유 종목)
  const masterRiskFlagUnknownCount = hasMasterSnapshot && master
    ? master.instruments.filter(item => item.tradingHalted === undefined || item.liquidation === undefined).length
    : 0;
  const masterRowsMissingForFlags = hasMasterSnapshot && master !== null && masterTotalCount > 0 && master.instruments.length === 0;
  const masterHasUnknownFlags = masterRiskFlagUnknownCount > 0 || masterRowsMissingForFlags;
  // 5중 완결 검증: 양 거래소 ready + 공식 KIS 공개 마스터 출처(SHA-256 포함) + count > 0 + 시장별 실제 행 수 일치
  const kospiSource = master?.sources.find(s => s.exchange === 'KOSPI');
  const kosdaqSource = master?.sources.find(s => s.exchange === 'KOSDAQ');
  const kospiItemsCount = master ? master.instruments.filter(item => item.exchange === 'KOSPI').length : 0;
  const kosdaqItemsCount = master ? master.instruments.filter(item => item.exchange === 'KOSDAQ').length : 0;
  const masterComplete = Boolean(
    masterKnown
    && master !== null
    && kospiSource?.phase === 'ready'
    && kosdaqSource?.phase === 'ready'
    && masterSourceLabel(kospiSource) === 'KIS 공개 종목 마스터'
    && masterSourceLabel(kosdaqSource) === 'KIS 공개 종목 마스터'
    && kospiSource.count > 0
    && kosdaqSource.count > 0
    && kospiItemsCount === kospiSource.count
    && kosdaqItemsCount === kosdaqSource.count,
  );
  const masterMissingExchanges = masterKnown
    ? (['KOSPI', 'KOSDAQ'] as const).filter(ex => !master.sources.some(src => src.exchange === ex))
    : [];
  const masterVerifiedLabels = masterKnown
    ? [...new Set(master.sources.map(src => masterSourceLabel(src)))]
    : [];
  const masterFreshness = summarizeMasterFreshness(
    masterKnown ? master.sources : [],
    available ? validServerNow : null,
  );
  const masterAllVerifiedHealthy = masterComplete
    && masterHaltedItems.length === 0
    && masterLiquidationItems.length === 0
    && !masterHasUnknownFlags
    && !masterFreshness.hasExpired
    && !masterFreshness.hasWarn;

  const masterDisplayHalted = master ? master.instruments.filter(item => item.tradingHalted === true).length : 0;
  const masterDisplayHaltedUnknown = master ? master.instruments.filter(item => item.tradingHalted === undefined).length : 0;
  const masterDisplayLiquidation = master ? master.instruments.filter(item => item.liquidation === true).length : 0;
  const masterDisplayLiquidationUnknown = master ? master.instruments.filter(item => item.liquidation === undefined).length : 0;

  const masterPreviewRows: { code: string; name: string; exchange: string; status: string; tone: 'warn' | 'danger' | 'neutral' }[] = master
    ? [
      ...master.instruments
        .filter(item => item.tradingHalted === true || item.liquidation === true)
        .map(item => ({
          code: item.code,
          name: item.name,
          exchange: item.exchange,
          status: [item.tradingHalted === true ? '거래정지' : '', item.liquidation === true ? '정리매매' : ''].filter(Boolean).join(' · '),
          tone: (item.liquidation === true ? 'danger' : 'warn') as 'warn' | 'danger',
        })),
      ...master.removed.map(item => ({
        code: item.code,
        name: item.name,
        exchange: item.exchange,
        status: '마스터 제외',
        tone: 'neutral' as const,
      })),
    ].slice(0, MASTER_PREVIEW_LIMIT)
    : [];

  // 일봉 품질 통계 (unverified / pending 건수도 건강도 판정에 명시 반영)
  const dailyQualityCounts: Record<DailyRun['quality']['state'], number> = {
    passed: 0,
    failed: 0,
    unverified: 0,
    pending: 0,
  };
  const uniqueDailyCodes = new Set<string>();
  let problemRunCount = 0;
  let totalDuplicates = 0;
  let totalEmptyWindows = 0;
  if (runsKnown) {
    for (const item of runs) {
      dailyQualityCounts[item.quality.state] += 1;
      uniqueDailyCodes.add(item.code);
      if (isProblemDailyRun(item)) problemRunCount += 1;
      totalDuplicates += item.quality.duplicates;
      totalEmptyWindows += item.quality.emptyWindows.length;
    }
  }
  const dailyAllPassedHealthy = runsKnown
    && runs.length > 0
    && problemRunCount === 0
    && dailyQualityCounts.passed > 0
    && dailyQualityCounts.unverified === 0
    && dailyQualityCounts.pending === 0;

  // RealtimeStatus.tsx:8-10과 완전히 동일한 시세 유효기간(quoteSeconds) 기반 주문 허용 판정
  const realtimeQuoteAge = realtime?.lastQuoteAt && validServerNow !== null
    ? validServerNow - Date.parse(realtime.lastQuoteAt)
    : Infinity;
  const realtimeFresh = Boolean(
    available
    && realtime?.fresh
    && realtimeQuoteAge >= 0
    && realtimeQuoteAge <= (realtime.quoteSeconds ?? 5) * 1000,
  );
  const realtimeOrdersAllowed = Boolean(realtimeFresh && realtime?.ordersAllowed);
  const realtimeFreshnessLabel = !available
    ? '미확인'
    : !realtime
      ? '실시간 미연결'
      : validServerNow === null
        ? '시세 신선도 미확인'
        : realtimeFresh
          ? '시세 신선'
          : realtime.fresh && realtime.lastQuoteAt && realtimeQuoteAge > (realtime.quoteSeconds ?? 5) * 1000
            ? '시세 유효기간 만료'
            : '시세 미수신/지연';
  const realtimeOrderGateLabel = !available
    ? '주문 게이트 미확인'
    : !realtime
      ? '실시간 주문 차단'
      : validServerNow === null
        ? '주문 허용 미확인'
        : realtimeOrdersAllowed
          ? '실시간 주문 허용'
          : realtime.ordersAllowed && !realtimeFresh
            ? '실시간 주문 차단 (유효기간 만료)'
            : '실시간 주문 차단';
  const realtimeCodeLabel = !available || !realtime
    ? '상태 미확인'
    : realtime.code
      ? realtime.code
      : '구독 없음';

  // HUD 톤 계산
  const syncPct = displayRun ? formatPct(displayRun.succeededSymbols, displayRun.totalSymbols) : 0;
  const syncHudTone = !syncKnown
    ? ''
    : displayWarning || (morningScan?.incompleteCount ?? 0) > 0
      ? 'tone-warn'
      : '';
  const masterHudTone = resolveMasterHudTone({
    masterKnown,
    hasErrorSource: masterKnown && master.sources.some(src => src.phase === 'error'),
    hasMissingExchanges: masterMissingExchanges.length > 0,
    hasHalted: masterHaltedItems.length > 0,
    hasLiquidation: masterLiquidationItems.length > 0,
    hasRemoved: masterKnown && master.removed.length > 0,
    hasUnknownFlags: masterHasUnknownFlags,
    hasExpiredFreshness: masterFreshness.hasExpired,
    hasWarnFreshness: masterFreshness.hasWarn,
  });
  const dailyHudTone = !runsKnown ? '' : runs.length > 0 && !dailyAllPassedHealthy ? 'tone-warn' : '';
  const realtimeHudTone = !available
    ? ''
    : state.risk.halted
      ? 'tone-danger'
      : realtime && (
        realtime.phase === 'error'
        || realtime.phase === 'disconnected'
        || realtime.phase === 'reconciling'
        || (realtime.required && !realtimeOrdersAllowed)
        || validServerNow === null
      )
        ? 'tone-warn'
        : '';

  // 하단 허브 카드 1: 운용 종목 일봉 커버리지 진단 (workbenchKnown / kisBalanceKnown / runsKnown 엄격 분리)
  const kisBalanceKnown = Boolean(
    workbenchKnown
    && connection.connected
    && connection.balance
    && connection.status.phase === 'ready'
    && connection.status.complete
    && connection.status.lastSuccessAt,
  );
  const coverageTargetsMap = new Map<string, Set<string>>();
  const addCoverageTarget = (code: string, tag: string) => {
    if (!code) return;
    if (!coverageTargetsMap.has(code)) coverageTargetsMap.set(code, new Set());
    coverageTargetsMap.get(code)!.add(tag);
  };
  if (workbenchKnown) {
    for (const code of state.watchlist) addCoverageTarget(code, '관심');
    for (const strat of state.strategies) addCoverageTarget(strat.code, '전략');
    for (const pos of state.positions) {
      if (pos.qty > 0) addCoverageTarget(pos.code, 'DEMO 보유');
    }
    if (kisBalanceKnown && connection.balance) {
      for (const pos of connection.balance.positions) {
        if (pos.qty > 0) addCoverageTarget(pos.code, 'KIS 보유');
      }
    }
  }
  const coverageItems = [...coverageTargetsMap.entries()].map(([code, tags]) => {
    const matching = runsKnown ? runs.filter(item => item.code === code) : [];
    const summary = summarizeSymbolDailyCoverage(matching, observedRunBarCounts);
    const masterRow = masterKnown ? activeMasterMap.get(code) : undefined;
    // 마스터에 실제 존재하는 종목은 등록 상태로 표시하고, 없는 종목은 양 거래소 정상·비빈 완전 마스터일 때만 '마스터 미등록' 확정
    const masterChipStatus: 'master_unknown' | 'master_unregistered' | 'liquidation' | 'halted' | 'registered' =
      masterRow
        ? masterRow.liquidation === true
          ? 'liquidation'
          : masterRow.tradingHalted === true
            ? 'halted'
            : 'registered'
        : masterComplete
          ? 'master_unregistered'
          : 'master_unknown';
    const stockName = masterMap.get(code)?.name
      ?? state.instruments.find(inst => inst.code === code)?.name
      ?? connection.balance?.positions.find(pos => pos.code === code)?.name
      ?? '';
    return {
      code,
      stockName,
      tags: [...tags],
      stored: summary.hasStored,
      passed: summary.hasPassed,
      chipTone: summary.tone,
      recordLabel: summary.label,
      bestRun: summary.bestRun,
      masterChipStatus,
    };
  });
  const coverageStoredCount = coverageItems.filter(item => item.stored).length;
  const coveragePassedCount = coverageItems.filter(item => item.passed).length;
  const coverageStoredPct = formatPct(coverageStoredCount, coverageItems.length);
  const coveragePassedPct = formatPct(coveragePassedCount, coverageItems.length);

  // 하단 허브 카드 2: 4축 파이프라인 건강도 체크리스트
  const healthAxes: { axis: string; status: '정상' | '주의' | '미확인'; tone: 'safe' | 'warn' | 'neutral'; detail: string }[] = [
    {
      axis: '시세 동기화',
      status: !syncKnown
        ? '미확인'
        : displayRun?.status === 'succeeded' && (morningScan?.incompleteCount ?? 0) === 0
          ? '정상'
          : '주의',
      tone: !syncKnown
        ? 'neutral'
        : displayRun?.status === 'succeeded' && (morningScan?.incompleteCount ?? 0) === 0
          ? 'safe'
          : 'warn',
      detail: !syncKnown
        ? '동기화 상태 미확인'
        : displayRun
          ? `${syncStatusLabels[displayRun.status]} · ${displayRun.succeededSymbols}/${displayRun.totalSymbols}종목`
          : '동기화 이력 없음',
    },
    {
      axis: '공개 마스터',
      status: !masterKnown
        ? '미확인'
        : masterAllVerifiedHealthy
          ? '정상'
          : '주의',
      tone: !masterKnown
        ? 'neutral'
        : masterAllVerifiedHealthy
          ? 'safe'
          : 'warn',
      detail: !masterKnown
        ? '마스터 미확인'
        : masterInitialUnconfirmed
          ? masterInitialCollectionFailed
            ? '최초 마스터 수집 실패 · 저장 없음 (마스터 미확인)'
            : '최초 마스터 수집 중 · 저장 없음 (마스터 미확인)'
          : !hasMasterSnapshot
            ? '저장된 마스터 없음'
            : `${masterTotalCount.toLocaleString('ko-KR')}종목 · ${masterVerifiedLabels.join(', ') || '출처 없음'}${
              masterRiskFlagUnknownCount > 0
                ? ` · 정지/정리 미확인 ${masterRiskFlagUnknownCount}종목`
                : masterRowsMissingForFlags
                  ? ' · 종목 상태 미확인'
                  : ''
            }${masterFreshness.healthAxisSuffix}`,
    },
    {
      axis: 'KIS 저장 일봉',
      status: !runsKnown
        ? '미확인'
        : dailyAllPassedHealthy
          ? '정상'
          : '주의',
      tone: !runsKnown
        ? 'neutral'
        : dailyAllPassedHealthy
          ? 'safe'
          : 'warn',
      detail: !runsKnown
        ? '일봉 목록 미확인'
        : `${runs.length}건 · 통과 ${dailyQualityCounts.passed} · 미검증 ${dailyQualityCounts.unverified} · 대기 ${dailyQualityCounts.pending} · 문제 ${problemRunCount}`,
    },
    {
      axis: '실시간 · 시계',
      status: !available || validServerNow === null
        ? '미확인'
        : realtimeOrdersAllowed && !state.risk.halted
          ? '정상'
          : '주의',
      tone: !available || validServerNow === null
        ? 'neutral'
        : realtimeOrdersAllowed && !state.risk.halted
          ? 'safe'
          : 'warn',
      detail: !available
        ? '로컬 서버 미확인'
        : validServerNow === null
          ? '서버 기준 시각 미확인'
          : `${realtimeOrderGateLabel} · ${state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'}`,
    },
  ];

  // 하단 허브 카드 3: 로컬 백업 및 요약 복사 (민감정보 0바이트, POST 0건)
  function exportInventoryJson() {
    const stamp = buildDateStamp(validServerNow);
    const filename = `data-inventory-${stamp}.json`;
    const payload = {
      exportedAt: validServerNow !== null ? formatKstString(new Date(validServerNow).toISOString()) : '기준 시각 미확인',
      serverNowValid: validServerNow !== null,
      scopeNotice: sync?.scopeNotice ?? scopeNotice,
      readOnlyNotice: '로컬 진단 요약 전용 · 계좌번호·토큰·비밀값 0바이트 포함',
      sync: !syncKnown
        ? { status: 'unknown' }
        : {
          active: sync.active
            ? {
              runId: sync.active.runId,
              status: sync.active.status,
              targetDate: sync.active.targetDate,
              succeededSymbols: sync.active.succeededSymbols,
              totalSymbols: sync.active.totalSymbols,
              reasonCode: sync.active.reasonCode,
            }
            : null,
          latest: sync.latest
            ? {
              runId: sync.latest.runId,
              status: sync.latest.status,
              targetDate: sync.latest.targetDate,
              succeededSymbols: sync.latest.succeededSymbols,
              totalSymbols: sync.latest.totalSymbols,
              reasonCode: sync.latest.reasonCode,
            }
            : null,
          morningScan: sync.morningScan ?? null,
        },
      master: !masterKnown
        ? { status: 'unknown' }
        : masterInitialUnconfirmed
          ? {
            status: masterInitialCollectionFailed ? 'failed' : 'unverified',
            totalCount: null,
            stockCount: null,
            etfCount: null,
            haltedCount: null,
            haltedUnknownCount: null,
            liquidationCount: null,
            liquidationUnknownCount: null,
            riskFlagUnknownCount: null,
            removedCount: null,
            missingExchanges: masterMissingExchanges,
            sources: master.sources.map(src => {
              const sourceHasSnapshot =
                src.lastSuccessAt !== null || master.instruments.some(row => row.exchange === src.exchange);
              const srcFreshness = masterFreshness.byExchange[src.exchange];
              return {
                exchange: src.exchange,
                phase: src.phase,
                count: sourceHasSnapshot ? src.count : null,
                verifiedLabel: masterSourceLabel(src),
                sha256Prefix: src.sha256 ? src.sha256.slice(0, 12) : null,
                lastSuccessAt: src.lastSuccessAt,
                freshnessPhase: srcFreshness?.phase ?? 'unknown',
                ageDays: srcFreshness?.ageDays ?? null,
              };
            }),
          }
          : {
            status: masterAllVerifiedHealthy ? 'healthy' : 'warning',
            totalCount: masterTotalCount,
            stockCount: masterStockCount,
            etfCount: masterEtfCount,
            haltedCount: masterRowsMissingForFlags ? null : masterHaltedItems.length,
            haltedUnknownCount: masterRowsMissingForFlags ? masterTotalCount : masterHaltedUnknownCount,
            liquidationCount: masterRowsMissingForFlags ? null : masterLiquidationItems.length,
            liquidationUnknownCount: masterRowsMissingForFlags ? masterTotalCount : masterLiquidationUnknownCount,
            riskFlagUnknownCount: masterRowsMissingForFlags ? masterTotalCount : masterRiskFlagUnknownCount,
            removedCount: master.removed.length,
            missingExchanges: masterMissingExchanges,
            sources: master.sources.map(src => {
              const sourceHasSnapshot =
                src.lastSuccessAt !== null || master.instruments.some(row => row.exchange === src.exchange);
              const srcFreshness = masterFreshness.byExchange[src.exchange];
              return {
                exchange: src.exchange,
                phase: src.phase,
                count: sourceHasSnapshot ? src.count : null,
                verifiedLabel: masterSourceLabel(src),
                sha256Prefix: src.sha256 ? src.sha256.slice(0, 12) : null,
                lastSuccessAt: src.lastSuccessAt,
                freshnessPhase: srcFreshness?.phase ?? 'unknown',
                ageDays: srcFreshness?.ageDays ?? null,
              };
            }),
          },
      daily: !runsKnown
        ? { status: 'unknown' }
        : {
          status: dailyAllPassedHealthy ? 'healthy' : 'warning',
          totalRuns: runs.length,
          uniqueSymbols: uniqueDailyCodes.size,
          qualityCounts: dailyQualityCounts,
          problemRunCount,
          totalDuplicates,
          totalEmptyWindows,
        },
      coverage: !workbenchKnown
        ? {
          status: 'unverified',
          workbenchKnown: false,
          kisBalanceKnown: false,
          basis: '운용 종목 미확인 — 로컬 서버 상태 확인 전',
          dailyKnown: runsKnown,
          targetCount: null,
          storedCount: null,
          passedCount: null,
        }
        : {
          status: runsKnown ? 'verified' : 'unverified',
          workbenchKnown: true,
          kisBalanceKnown,
          basis: kisBalanceKnown
            ? 'KIS 저장 잔고·관심종목·전략·DEMO 기준'
            : 'KIS 저장 잔고 미확인 — 관심종목·전략·DEMO 기준',
          dailyKnown: runsKnown,
          targetCount: coverageItems.length,
          storedCount: runsKnown ? coverageStoredCount : null,
          passedCount: runsKnown ? coveragePassedCount : null,
        },
      realtime: {
        available,
        code: available && realtime ? realtime.code : null,
        phase: available && realtime ? realtime.phase : 'unknown',
        freshness: realtimeFreshnessLabel,
        orderGate: realtimeOrderGateLabel,
        halted: available ? state.risk.halted : null,
      },
    };
    downloadLocalFile(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    setExportFeedback(`진단 요약 JSON(${filename})을 내려받았습니다.`);
  }

  function exportDailyRunsCsv() {
    if (!runsKnown || runs.length === 0) return;
    const stamp = buildDateStamp(validServerNow);
    const filename = `data-daily-runs-${stamp}.csv`;
    const header = [
      '수집 ID',
      '종목코드',
      '종목명',
      '주가정책',
      '출처',
      '요청 시작일',
      '요청 종료일',
      '수집 완료',
      '품질 판정',
      '중복 제거',
      '빈 응답 구간',
      '최근 관측(KST)',
      '연결 동기화 ID',
    ].map(escapeCsvCell).join(',');
    const rows = runs.map(item => [
      item.id,
      item.code,
      masterMap.get(item.code)?.name ?? '',
      policy(item),
      resolveDailySource(item.triggerSource),
      date(item.from),
      date(item.to),
      item.coverageComplete ? '완료' : '미완료',
      qualityLabels[item.quality.state],
      String(item.quality.duplicates),
      String(item.quality.emptyWindows.length),
      formatKstString(item.status.observedAt),
      item.syncRunId ?? '',
    ].map(escapeCsvCell).join(','));
    const csv = `\uFEFF${[header, ...rows].join('\r\n')}`;
    downloadLocalFile(filename, csv, 'text/csv;charset=utf-8');
    setExportFeedback(`일봉 목록 CSV(${runs.length}건 · ${filename})을 내려받았습니다.`);
  }

  function copyDiagnosticSummary() {
    const coverageLine = !workbenchKnown
      ? '- 커버리지 모수: 운용 종목 미확인'
      : `- 커버리지 모수: ${kisBalanceKnown ? 'KIS 저장 잔고 포함' : 'KIS 저장 잔고 미확인 — 관심종목·전략·DEMO 기준'} (${
        runsKnown
          ? `확보 ${coverageStoredCount}/${coverageItems.length}종목 · 달력 대조 통과 ${coveragePassedCount}/${coverageItems.length}종목`
          : '일봉 목록 미확인'
      })`;
    const lines = [
      `[GON Stock 데이터 상태 진단 요약]`,
      `기준 시각: ${validServerNow !== null ? formatKstString(new Date(validServerNow).toISOString()) : '기준 시각 미확인'}`,
      ...healthAxes.map(item => `- ${item.axis}: [${item.status}] ${item.detail}`),
      coverageLine,
    ];
    void copyToClipboard('hub:summary', lines.join('\n'), '데이터 상태 진단 요약을 클립보드에 복사했습니다.');
  }

  const shortcutUsrState = buildNextUsrState(privateState);

  return (
    <div className="data-inventory">
      <div className="inventory-tools">
        <nav aria-label="저장 자료 바로가기">
          {SHORTCUT_LINKS.map(([targetHash, label]) => (
            <Link
              key={targetHash}
              to={{ search, hash: targetHash }}
              state={shortcutUsrState}
              onClick={() => {
                alignedHash.current = '';
                const target = document.getElementById(targetHash.slice(1));
                if (target) {
                  target.focus({ preventScroll: true });
                  target.scrollIntoView({ block: 'start' });
                }
              }}
            >
              {label}
            </Link>
          ))}
        </nav>
        <div className="inventory-tools-actions">
          <button
            type="button"
            className="button secondary"
            disabled={loading}
            onClick={() => setRevision(value => value + 1)}
          >
            저장 상태 새로고침
          </button>
          <button
            ref={helpToggleRef}
            type="button"
            className={`button small-button ${helpOpen ? 'primary' : 'secondary'} data-help-toggle`}
            aria-expanded={helpOpen}
            aria-controls={helpOpen ? helpPanelId : undefined}
            onClick={() => setHelpOpen(open => !open)}
          >
            <BookOpen size={14} aria-hidden="true" />
            사용방법 도움말
          </button>
        </div>
      </div>

      {helpOpen && <DataInventoryHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      <p className="inventory-caption" role="status">
        {loading
          ? master?.sources.length || runs?.length || sync
            ? '저장 상태 조회 중 · 이전 표시는 최신 확인 전입니다.'
            : '저장 상태 조회 중'
          : '새로고침은 저장 자료만 다시 읽습니다.'}
      </p>

      {copyFeedback && (
        <p className="data-live-note" role="status" aria-live="polite">
          {copyFeedback}
        </p>
      )}

      <section
        className="data-hud"
        data-testid="data-hud"
        role="region"
        aria-label="데이터 건전성 관제 요약"
      >
        <article className={`data-hud-card ${syncHudTone}`} data-testid="hud-card-sync">
          <div className="data-hud-label">시세 동기화 · 장전 스캔</div>
          <strong className="data-hud-value">
            {!syncKnown
              ? '동기화 상태 미확인'
              : displayRun
                ? `${syncStatusLabels[displayRun.status]} · ${displayRun.succeededSymbols}/${displayRun.totalSymbols}종목 (${syncPct}%)`
                : '동기화 기록 없음'}
          </strong>
          {syncKnown && displayRun && (
            <div className="data-meter-track" aria-hidden="true">
              <div
                className={`data-meter-fill ${displayWarning ? 'warn' : 'safe'}`}
                style={{ width: `${syncPct}%` }}
              />
            </div>
          )}
          <p className="data-hud-sub">
            {!syncKnown
              ? syncError
                ? '동기화 조회 실패 · 하단에서 이전 확인값 참조'
                : '동기화 이력 확인 중'
              : displayRun
                ? displayFreshness
                  ? `서버 기준 ${displayFreshness.label}${displayFreshness.stale ? ' · 7일 초과' : ''}`
                  : '기준 시각 미확인'
                : '최근 실행 없음'}
          </p>
          <p className="data-hud-sub">
            {!syncKnown
              ? '장전 스캔 미확인'
              : morningScan
                ? `장전 스캔 ${morningScan.passedCount}/${morningScan.targetCount} 통과${morningScan.incompleteCount > 0 ? ` · 미완료 ${morningScan.incompleteCount}` : ''}`
                : '장전 스캔 기록 없음'}
          </p>
        </article>

        <article className={`data-hud-card ${masterHudTone}`} data-testid="hud-card-master">
          <div className="data-hud-label">공개 마스터 무결성</div>
          <strong className="data-hud-value">
            {!masterKnown
              ? '마스터 미확인'
              : masterInitialUnconfirmed
                ? masterInitialCollectionFailed
                  ? '최초 수집 실패 · 저장 없음'
                  : '최초 수집 중 · 저장 없음'
                : master.sources.length === 0
                  ? '저장 마스터 없음'
                  : `${masterTotalCount.toLocaleString('ko-KR')}종목`}
          </strong>
          <p className="data-hud-sub">
            {!masterKnown
              ? masterError
                ? '마스터 조회 실패 · 0종목 단정 안 함'
                : '저장 마스터 확인 중'
              : masterInitialUnconfirmed
                ? '주식·ETF·종목 수 미확인 (저장된 스냅샷 없음)'
                : master.instruments.length > 0
                  ? `주식 ${masterStockCount.toLocaleString('ko-KR')} · ETF ${masterEtfCount.toLocaleString('ko-KR')}`
                  : master.sources.length > 0
                    ? master.sources.map(src => `${src.exchange} ${src.count.toLocaleString('ko-KR')}`).join(' · ')
                    : '시장 탐색에서 공식 마스터 수집 가능'}
          </p>
          <p className="data-hud-sub">
            {!masterKnown
              ? '출처 검증 미확인'
              : masterInitialUnconfirmed
                ? '출처·거래정지·정리매매 미확인'
                : (() => {
                  const warnings: string[] = [];
                  if (master.sources.some(src => src.phase === 'error')) {
                    warnings.push('일부 수집 실패 · 이전 스냅샷 유지');
                  }
                  if (masterRowsMissingForFlags) {
                    warnings.push('거래정지·정리매매 미확인');
                  } else {
                    if (masterRiskFlagUnknownCount > 0) {
                      warnings.push(`위험 플래그 미확인 ${masterRiskFlagUnknownCount}종목`);
                    }
                    if (masterHaltedItems.length > 0) {
                      warnings.push(`거래정지 ${masterHaltedItems.length}`);
                    }
                    if (masterLiquidationItems.length > 0) {
                      warnings.push(`정리매매 ${masterLiquidationItems.length}`);
                    }
                  }
                  if (master.removed.length > 0) warnings.push(`제외 ${master.removed.length}`);
                  if (masterMissingExchanges.length > 0) warnings.push(`${masterMissingExchanges.join('/')} 누락`);
                  warnings.push(...masterFreshness.hudWarnings);
                  return `출처: ${masterVerifiedLabels.join(', ') || '미확인'}${warnings.length ? ` · 주의(${warnings.join(' · ')})` : ''}`;
                })()}
          </p>
        </article>

        <article className={`data-hud-card ${dailyHudTone}`} data-testid="hud-card-daily">
          <div className="data-hud-label">KIS 저장 일봉 품질</div>
          <strong className="data-hud-value">
            {!runsKnown
              ? '일봉 목록 미확인'
              : `${runs.length.toLocaleString('ko-KR')}건 · ${uniqueDailyCodes.size.toLocaleString('ko-KR')}종목`}
          </strong>
          <p className="data-hud-sub">
            {!runsKnown
              ? runsError
                ? '일봉 목록 조회 실패 · 품질 단정 안 함'
                : '일봉 목록 확인 중'
              : `통과 ${dailyQualityCounts.passed} · 불일치 ${dailyQualityCounts.failed} · 미검증 ${dailyQualityCounts.unverified} · 대기 ${dailyQualityCounts.pending}`}
          </p>
          {runsKnown && problemRunCount > 0 && (
            <div className="data-hud-foot">
              <button
                type="button"
                className="data-hud-btn"
                onClick={filterProblemRuns}
              >
                문제 기록만 보기 ({problemRunCount}건)
              </button>
            </div>
          )}
        </article>

        <article className={`data-hud-card ${realtimeHudTone}`} data-testid="hud-card-realtime">
          <div className="data-hud-label">실시간 수신 · 주문 게이트</div>
          <strong className="data-hud-value">
            {!available
              ? '미확인'
              : realtime
                ? `${REALTIME_PHASE_LABELS[realtime.phase]} · ${realtimeFreshnessLabel}`
                : '실시간 미연결'}
          </strong>
          <p className="data-hud-sub" data-testid="hud-realtime-code">
            구독 종목: {realtimeCodeLabel}
          </p>
          <p className="data-hud-sub">
            {!available
              ? '로컬 서버 연결 확인 전'
              : `${realtimeOrderGateLabel} · ${state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'}`}
          </p>
          <div className="data-hud-links">
            <Link className="text-link" to="/paper">실시간 대조</Link>
            <Link className="text-link" to="/risk">위험관리</Link>
          </div>
        </article>
      </section>

      <section id="inventory-sync" tabIndex={-1} aria-label="최근 시세 동기화" data-testid="sync-summary">
        <Panel title="최근 시세 동기화" eyebrow="4304 SINGLE API · KIS PAPER">
          <p className="sync-scope-notice" data-testid="sync-scope-notice">
            {sync?.scopeNotice ?? scopeNotice}
          </p>
          {!sync && loading && !syncError && <p role="status">시세 동기화 이력 확인 중</p>}
          {syncError && (
            <p role="alert" className="soft-note">
              {syncError}
              {sync ? ' · 이전 표시는 최신 확인값이 아닙니다.' : ' · 저장 상태 새로고침으로 다시 확인하세요.'}
            </p>
          )}
          {displayRun && displaySource && (
            <>
              <div className="sync-summary-head">
                <span
                  className={`sync-source-chip sync-source-chip--${syncSourceVariant(displaySource)}`}
                  data-testid="sync-source-badge"
                >
                  {displaySource}
                </span>
                <Badge tone={displayRun.status === 'succeeded' ? 'teal' : 'neutral'}>
                  {syncStatusLabels[displayRun.status]}
                </Badge>
                <span className="muted">기준일 {date(displayRun.targetDate)}</span>
                {displayDuration && <span className="muted">소요 {displayDuration}</span>}
                {displayRun.masterRefreshed && <span className="muted">마스터 갱신</span>}
              </div>
              {displayWarning && displayTimestamp && (
                <div className="sync-warning-badge" data-testid="sync-warning-badge" role="status">
                  <strong>{syncStatusLabels[displayRun.status]}</strong>
                  {displayRun.reasonCode && <code>{displayRun.reasonCode}</code>}
                  <span>
                    발생 시각{' '}
                    <time dateTime={displayTimestamp} data-testid="sync-warning-time">
                      {kst.format(new Date(displayTimestamp))} KST
                    </time>
                  </span>
                  {displayRun.summary.message && (
                    <span className="sync-warning-message">{displayRun.summary.message}</span>
                  )}
                </div>
              )}
              {previousWarningRun && previousWarningTimestamp && (
                <div className="sync-previous-warning" data-testid="sync-previous-warning" role="status">
                  <span className="sync-previous-label">직전 실행</span>
                  <strong>{syncStatusLabels[previousWarningRun.status]}</strong>
                  {previousWarningRun.reasonCode && <code>{previousWarningRun.reasonCode}</code>}
                  <span>발생 시각 {time(previousWarningTimestamp)}</span>
                  {previousWarningRun.summary.message && (
                    <span className="sync-warning-message">{previousWarningRun.summary.message}</span>
                  )}
                </div>
              )}
              <dl className="data-facts sync-facts">
                <div>
                  <dt>대상·통과 종목</dt>
                  <dd data-testid="sync-symbol-counts">
                    <strong>
                      {displayRun.totalSymbols}종목 중 {displayRun.succeededSymbols}종목 통과
                    </strong>
                    <small>
                      상한 {displayRun.scopeLimit}종목
                      {displayRun.failedSymbols > 0 ? ` · 실패 ${displayRun.failedSymbols}종목` : ''}
                      {displayRun.summary.tier1Truncated ? ` · Tier 1 제외 ${displayRun.summary.omitted.length}종목` : ''}
                    </small>
                  </dd>
                </div>
                <div>
                  <dt>{displayRun.finishedAt ? '완료·기록 시각' : '시작 시각'}</dt>
                  <dd>
                    {time(displayTimestamp)}
                    <small>
                      {displayFreshness
                        ? `서버 기준 ${displayFreshness.label}${displayFreshness.stale ? ' · 7일 신선도 초과' : ''}`
                        : '기준 시각 미확인'}
                      {displayDuration ? ` · 소요 ${displayDuration}` : ''}
                    </small>
                  </dd>
                </div>
                <div>
                  <dt>달력 검증</dt>
                  <dd>
                    {displayRun.calendarVerified ? '공식 달력 교차검증 통과' : '달력 미검증'}
                    {displayRun.summary.mismatch.length > 0 && (
                      <small>불일치 {displayRun.summary.mismatch.length}일</small>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>수집 구성</dt>
                  <dd>
                    Tier 1 {displayRun.summary.tier1}종목 · Tier 2 {displayRun.summary.tier2}종목
                    <small>{displayRun.masterRefreshed ? '마스터 원자적 갱신 포함' : '마스터 미갱신'}</small>
                  </dd>
                </div>
              </dl>
              {displayIssuesCount > 0 && (
                <details className="sync-issues-details" data-testid="sync-issues-details">
                  <summary>
                    동기화 이상·제외 상세 (실패 {displayRun.summary.failures.length} · 제외{' '}
                    {displayRun.summary.omitted.length} · 거래정지 {displayRun.summary.halted.length} · 불일치{' '}
                    {displayRun.summary.mismatch.length})
                  </summary>
                  <div className="sync-issues-body">
                    {displayRun.summary.failures.length > 0 && (
                      <div>
                        <strong>수집 실패 종목</strong>
                        <ul>
                          {displayRun.summary.failures.map(item => {
                            const name = masterMap.get(item.code)?.name;
                            return (
                              <li key={`${item.code}-${item.reason}`}>
                                <code>{item.code}</code>
                                {name && <span> ({name})</span>} — {item.reason}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                    {displayRun.summary.omitted.length > 0 && (
                      <div>
                        <strong>상한 제외 종목</strong>
                        <p>
                          {displayRun.summary.omitted
                            .map(code => {
                              const name = masterMap.get(code)?.name;
                              return name ? `${code} (${name})` : code;
                            })
                            .join(', ')}
                        </p>
                      </div>
                    )}
                    {displayRun.summary.halted.length > 0 && (
                      <div>
                        <strong>거래정지 종목</strong>
                        <p>
                          {displayRun.summary.halted
                            .map(code => {
                              const name = masterMap.get(code)?.name;
                              return name ? `${code} (${name})` : code;
                            })
                            .join(', ')}
                        </p>
                      </div>
                    )}
                    {displayRun.summary.mismatch.length > 0 && (
                      <div>
                        <strong>달력 불일치 내역</strong>
                        <p>{displayRun.summary.mismatch.join(', ')}</p>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </>
          )}
          {morningScan && (
            <div className="morning-scan-summary" data-testid="morning-scan-summary">
              <div className="morning-scan-head">
                <span
                  className="sync-source-chip sync-source-chip--morning-scan"
                  data-testid="morning-scan-source-badge"
                >
                  장전 스캔
                </span>
                <span className="muted">기준일 {date(morningScan.targetDate)}</span>
              </div>
              <div className="morning-scan-meta">
                <strong>
                  {morningScan.targetCount}종목 중 {morningScan.passedCount}종목 통과
                </strong>
                {morningScan.incompleteCount > 0 && (
                  <span className="morning-scan-incomplete">미완료 {morningScan.incompleteCount}종목</span>
                )}
                <span className="muted">확인 시각 {time(morningScan.checkedAt)}</span>
              </div>
            </div>
          )}
          {sync && !displayRun && !syncError && !loading && (
            morningScan ? (
              <p className="sync-empty-note" role="status">
                기록된 시세 동기화가 없습니다. 수동 또는 장후 동기화를 실행하면 최근 실행 요약이 함께 표시됩니다.
              </p>
            ) : (
              <Empty title="기록된 시세 동기화가 없습니다">
                4304 서버에서 수동 또는 장후 동기화를 실행하면 최근 실행 요약과 출처가 표시됩니다.
              </Empty>
            )
          )}
          {recentRuns.length > 0 && (
            <details className="sync-runs-details">
              <summary>최근 동기화 이력 ({recentRuns.length}건)</summary>
              <ul className="sync-runs-list" data-testid="sync-runs-list">
                {recentRuns.map(item => {
                  const itemSource = resolveSyncSource(item);
                  const itemTime = item.finishedAt ?? item.startedAt;
                  const linkedCount = syncRunDailyCountMap.get(item.runId) ?? 0;
                  return (
                    <li key={item.runId}>
                      <span
                        className={`sync-source-chip sync-source-chip--${syncSourceVariant(itemSource)}`}
                        data-testid="sync-run-source-badge"
                      >
                        {itemSource}
                      </span>
                      <strong>{syncStatusLabels[item.status]}</strong>
                      {item.reasonCode && <code>{item.reasonCode}</code>}
                      <span>기준일 {date(item.targetDate)}</span>
                      <span>
                        {item.totalSymbols}종목 중 {item.succeededSymbols}종목 통과
                      </span>
                      <span className="muted">{time(itemTime)}</span>
                      {linkedCount > 0 && (
                        <button
                          type="button"
                          className="data-inline-btn"
                          onClick={() => filterBySyncRunId(item.runId)}
                        >
                          수집 일봉 {linkedCount}건 보기
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </Panel>
      </section>

      <div className="inventory-layout">
        <section id="inventory-master" tabIndex={-1} aria-label="공개 마스터 상태">
          <Panel title="국내 주식·ETF 마스터" eyebrow="KIS PUBLIC MASTER">
            {!master && loading && !masterError && <p role="status">저장 마스터 확인 중</p>}
            {masterError && (
              <p role="alert" className="soft-note">
                {masterError}
                {master?.sources.length
                  ? ' · 이전 표시는 최신 확인값이 아닙니다.'
                  : ' · 저장 상태 새로고침으로 다시 확인하세요.'}
              </p>
            )}
            {master?.sources.map(source => {
              const verifiedLabel = masterSourceLabel(source);
              const sourceHasSnapshot =
                source.lastSuccessAt !== null || master.instruments.some(row => row.exchange === source.exchange);
              return (
                <div className="inventory-source" key={source.exchange}>
                  <h3>
                    {source.exchange} · {sourceHasSnapshot ? `${source.count.toLocaleString('ko-KR')}종목` : '종목 수 미확인'}{' '}
                    <Badge>
                      {(
                        {
                          ready: '저장 스냅샷',
                          loading: '수집 중',
                          error: source.lastSuccessAt ? '수집 실패 · 이전 목록' : '수집 실패 · 저장 없음',
                        } as const
                      )[source.phase]}
                    </Badge>
                  </h3>
                  <p>마지막 성공 {time(source.lastSuccessAt)}</p>
                  <div className="master-meta-row">
                    <span
                      className={`data-pill ${
                        verifiedLabel === 'KIS 공개 종목 마스터'
                          ? 'data-pill--teal'
                          : verifiedLabel === '합성 예시 목록'
                            ? 'data-pill--warn'
                            : ''
                      }`}
                    >
                      {verifiedLabel}
                    </span>
                    <MasterFreshnessBadge
                      exchange={source.exchange}
                      freshness={masterFreshness.byExchange[source.exchange]}
                    />
                    {source.sha256 && (
                      <span className="master-hash-group">
                        <code title={source.sha256}>SHA-256 {source.sha256.slice(0, 12)}</code>
                        <button
                          type="button"
                          className="data-inline-btn"
                          aria-label={`${source.exchange} SHA-256 지문 복사`}
                          onClick={() =>
                            void copyToClipboard(
                              `sha:${source.exchange}`,
                              source.sha256!,
                              `${source.exchange} SHA-256 지문을 클립보드에 복사했습니다.`,
                            )
                          }
                        >
                          <Copy size={11} aria-hidden="true" />
                          {copiedKey === `sha:${source.exchange}` ? '복사됨' : '지문 복사'}
                        </button>
                      </span>
                    )}
                  </div>
                  {source.error && (
                    <p role="alert" className="inventory-warning">
                      {source.error}
                    </p>
                  )}
                </div>
              );
            })}
            {master && master.sources.length > 0 && (
              <>
                {(['KOSPI', 'KOSDAQ'] as const)
                  .filter(exchange => !master.sources.some(source => source.exchange === exchange))
                  .map(exchange => (
                    <p key={exchange} className="inventory-warning">
                      {exchange} · 저장 상태 미확인
                    </p>
                  ))}
                {(master.instruments.length > 0 || master.removed.length > 0) && (
                  <div className="master-summary-bar" data-testid="master-summary-bar">
                    <span>주식 {master.instruments.filter(i => i.kind === 'stock').length.toLocaleString('ko-KR')}</span>
                    <span>ETF {master.instruments.filter(i => i.kind === 'etf').length.toLocaleString('ko-KR')}</span>
                    <span>
                      {masterDisplayHaltedUnknown > 0
                        ? `거래정지 ${masterDisplayHalted} (미확인 ${masterDisplayHaltedUnknown}종목)`
                        : `거래정지 ${masterDisplayHalted}`}
                    </span>
                    <span>
                      {masterDisplayLiquidationUnknown > 0
                        ? `정리매매 ${masterDisplayLiquidation} (미확인 ${masterDisplayLiquidationUnknown}종목)`
                        : `정리매매 ${masterDisplayLiquidation}`}
                    </span>
                    <span>마스터 제외 {master.removed.length}</span>
                  </div>
                )}
                {masterPreviewRows.length > 0 && (
                  <details className="master-preview-details" data-testid="master-preview-details">
                    <summary>
                      거래정지·정리매매·제외 미리보기 ({masterPreviewRows.length}건
                      {master.instruments.filter(i => i.tradingHalted === true || i.liquidation === true).length + master.removed.length > MASTER_PREVIEW_LIMIT
                        ? ' / 상위 20건'
                        : ''})
                    </summary>
                    <ul className="master-preview-list">
                      {masterPreviewRows.map(row => (
                        <li key={`${row.exchange}-${row.code}-${row.status}`}>
                          <code>{row.code}</code>
                          <strong>{row.name}</strong>
                          <span className="muted">{row.exchange}</span>
                          <span className={`data-pill ${row.tone === 'danger' ? 'data-pill--danger' : row.tone === 'warn' ? 'data-pill--warn' : ''}`}>
                            {row.status}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <p className="muted">전체 목록과 검색은 시장 탐색 화면에서 확인하세요.</p>
                  </details>
                )}
                <details>
                  <summary>최근 시도·출처</summary>
                  {master.sources.map(source => (
                    <p key={source.exchange}>
                      {source.exchange} · {time(source.observedAt)}
                      <br />
                      {source.source}
                    </p>
                  ))}
                  <p>기준 거래일 미확인 · 수집 시각은 거래일이 아닙니다.</p>
                </details>
              </>
            )}
            {master && !master.sources.length && !masterError && !loading && (
              <Empty title="저장된 마스터가 없습니다">시장 탐색에서 공식 마스터를 수집할 수 있습니다.</Empty>
            )}
            <Link className="text-link inventory-next" to="/market">
              시장 탐색에서 마스터 확인 →
            </Link>
          </Panel>
        </section>

        <section id="inventory-daily" tabIndex={-1} aria-label="KIS 저장 일봉">
          <Panel title="기간별 일봉 수집 기록" eyebrow="KIS PAPER · REST · KRX">
            {!runs && loading && !runsError && <p role="status">일봉 목록 확인 중</p>}
            {runsError && (
              <p role="alert" className="soft-note">
                {runsError}
                {runs?.length
                  ? ' · 이전 표시는 최신 확인값이 아닙니다.'
                  : ' · 저장 상태 새로고침으로 다시 확인하세요.'}
              </p>
            )}
            {requested !== null && runs && !requestedRun && !runsError && !loading && (
              <p role="status" className="inventory-warning">
                요청한 수집 기록을 찾을 수 없습니다.{' '}
                {runs[0] && (
                  <button
                    type="button"
                    className="text-link"
                    onClick={() => {
                      choose(runs[0].id);
                      picker.current?.focus();
                    }}
                  >
                    최근 기록 보기
                  </button>
                )}
              </p>
            )}
            {runs && runs.length > 0 && (
              <>
                <div className="daily-explorer" data-testid="daily-explorer">
                  <div className="daily-search-row">
                    <div className="daily-search-box">
                      <Search size={14} className="daily-search-icon" aria-hidden="true" />
                      <input
                        ref={dailySearchRef}
                        type="search"
                        aria-label="일봉 수집 기록 검색"
                        placeholder="코드·종목명·수집 ID 검색"
                        value={dailySearch}
                        onChange={event => applyPrivateState({ dailySearch: event.target.value })}
                      />
                      {dailySearch && (
                        <button
                          type="button"
                          className="daily-search-clear"
                          onClick={() => {
                            applyPrivateState({ dailySearch: '' });
                            dailySearchRef.current?.focus();
                          }}
                        >
                          검색 지우기
                        </button>
                      )}
                    </div>
                    {hasDailyFilterActive && (
                      <button
                        type="button"
                        className="text-link daily-reset-btn"
                        onClick={resetDailyFilters}
                      >
                        필터 초기화
                      </button>
                    )}
                  </div>

                  <div className="daily-filter-grid">
                    <select
                      aria-label="일봉 품질 필터"
                      value={dailyQuality}
                      onChange={event => applyPrivateState({ dailyQuality: event.target.value as DailyQualityFilter })}
                    >
                      <option value="all">품질: 전체</option>
                      <option value="passed">품질: 통과</option>
                      <option value="failed">품질: 불일치</option>
                      <option value="unverified">품질: 미검증</option>
                      <option value="pending">품질: 대기</option>
                      <option value="problem">품질: 문제만</option>
                    </select>
                    <select
                      aria-label="주가 정책 필터"
                      value={dailyAdjustment}
                      onChange={event =>
                        applyPrivateState({ dailyAdjustment: event.target.value as DailyAdjustmentFilter })
                      }
                    >
                      <option value="all">정책: 전체</option>
                      <option value="adjusted">정책: 수정주가</option>
                      <option value="raw">정책: 원주가</option>
                    </select>
                    <select
                      aria-label="수집 출처 필터"
                      value={dailySource}
                      onChange={event => applyPrivateState({ dailySource: event.target.value as DailySourceFilter })}
                    >
                      <option value="all">출처: 전체</option>
                      <option value="post_close_sync">출처: 장후 동기화</option>
                      <option value="manual">출처: 수동 수집</option>
                    </select>
                    <select
                      aria-label="일봉 정렬 기준"
                      value={dailySort}
                      onChange={event => applyPrivateState({ dailySort: event.target.value as DailySortKey })}
                    >
                      <option value="newest">정렬: 최신순</option>
                      <option value="oldest">정렬: 오래된순</option>
                      <option value="code">정렬: 종목코드순</option>
                      <option value="problem">정렬: 문제 우선</option>
                    </select>
                  </div>

                  {trackedSyncRunId !== null && (
                    <div className="daily-tracked-banner" role="status" aria-live="polite" data-testid="sync-trace-banner">
                      <span>
                        동기화 추적 ID: <code>{trackedSyncRunId}</code>
                      </span>
                      <button
                        type="button"
                        className="data-inline-btn"
                        onClick={() => applyPrivateState({ trackedSyncRunId: null })}
                      >
                        추적 해제
                      </button>
                    </div>
                  )}

                  <div className="daily-filter-count" role="status">
                    전체 {runs.length.toLocaleString('ko-KR')}건 중 표시 {filteredRuns.length.toLocaleString('ko-KR')}건
                  </div>
                </div>

                {selectedHiddenByFilter && selected && (
                  <div className="data-filter-notice" role="status" data-testid="daily-hidden-notice">
                    <span>
                      현재 선택된 수집 기록(<code>{selected.code}</code>)이 적용된 필터 조건에서 숨겨져 있습니다.
                    </span>
                    <button type="button" className="text-link" onClick={resetDailyFilters}>
                      필터 초기화
                    </button>
                  </div>
                )}

                {requested === null && filteredRuns.length === 0 && (
                  <div className="data-filter-notice" role="status" data-testid="daily-empty-filter-notice">
                    <span>조건에 맞는 일봉 수집 기록이 없습니다.</span>
                    <button type="button" className="text-link" onClick={resetDailyFilters}>
                      필터 초기화
                    </button>
                  </div>
                )}

                <label className="field">
                  일봉 수집 기록
                  <select
                    ref={picker}
                    value={selected?.id ?? ''}
                    onChange={event => choose(event.target.value)}
                  >
                    {!selected && (
                      <option disabled value="">
                        기록 선택
                      </option>
                    )}
                    {selectedHiddenByFilter && selected && (
                      <option value={selected.id}>
                        현재 선택(필터 숨김) · {selected.code} · {policy(selected)} · {date(selected.from)} ~{' '}
                        {date(selected.to)}
                      </option>
                    )}
                    {filteredIndexedRuns.map(({ run: item, originalIndex }) => {
                      const stockName = masterMap.get(item.code)?.name;
                      return (
                        <option key={item.id} value={item.id}>
                          기록 {runs.length - originalIndex} · {item.code}
                          {stockName ? ` (${stockName})` : ''} · {policy(item)} · {date(item.from)} ~ {date(item.to)}
                        </option>
                      );
                    })}
                  </select>
                </label>

                {selected && (
                  <DailyDetail
                    key={selected.id}
                    id={selected.id}
                    revision={revision}
                    runs={runs}
                    masterMap={masterMap}
                    onSettled={setSettledDetail}
                    onBarsObserved={handleBarsObserved}
                  />
                )}
              </>
            )}
            {runs?.length === 0 && !runsError && !loading && (
              <Empty title="저장된 KIS 일봉이 없습니다">
                합성 봉은 여기에 포함하지 않습니다. 기존 수집 API로 저장한 기록이 표시됩니다.
              </Empty>
            )}
          </Panel>
        </section>

        <section id="inventory-demo" tabIndex={-1} aria-label="DEMO 합성 데이터">
          <Panel title="합성 데이터 인벤토리" eyebrow="DEMO · 실제 과거 아님">
            <p className="demo-boundary-banner">
              실제 과거 시세 아님 · 로컬 시뮬레이션 전용(KIS 저장 일봉과 분리)
            </p>
            {!server ? (
              <p role="status">
                {status.phase === 'loading' ? '로컬 합성 자료 확인 중' : '로컬 합성 자료 미확인'}
              </p>
            ) : (
              <>
                {!available && (
                  <p role="status" className="inventory-warning">
                    로컬 합성 자료 재확인 전 · 이전 저장 상태
                  </p>
                )}
                <p>
                  <strong>예시 {state.instruments.length}종목</strong> · 추가 재생 {state.tick}회
                </p>
                <details>
                  <summary>종목별 합성 봉 보기</summary>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>예시 종목</th>
                          <th>코드</th>
                          <th>합성 봉 수</th>
                          <th>최신 합성 종가</th>
                          <th>KIS 일봉 대조</th>
                        </tr>
                      </thead>
                      <tbody>
                        {state.instruments.map(instrument => {
                          const latestClose = instrument.history.at(-1) ?? instrument.price;
                          const matchingRuns = runsKnown
                            ? runs.filter(item => item.code === instrument.code)
                            : null;
                          const kisCompare = matchingRuns === null
                            ? '일봉 미확인'
                            : summarizeSymbolDailyCoverage(matchingRuns, observedRunBarCounts).label;
                          return (
                            <tr key={instrument.code}>
                              <td>{instrument.name}</td>
                              <td className="number">{instrument.code}</td>
                              <td className="number">{instrument.history.length}</td>
                              <td className="number">{latestClose.toLocaleString('ko-KR')}원</td>
                              <td>{kisCompare}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </details>
              </>
            )}
            <p className="inventory-caption">
              실제 거래일·수정주가 미부여. 백테스트의 데이터 출처에서 DEMO 합성을 선택하세요.
            </p>
            <div className="inventory-links">
              <Link className="text-link inventory-next" to="/backtest?source=demo">
                백테스트에서 합성 출처 확인 →
              </Link>
              <Link className="text-link inventory-next" to="/market">
                시장 탐색에서 공식 종목 대조 →
              </Link>
            </div>
          </Panel>
        </section>
      </div>

      <section
        id="inventory-hub"
        tabIndex={-1}
        className="data-hub"
        data-testid="data-diagnostic-hub"
        role="region"
        aria-label="데이터 커버리지 및 진단 허브"
      >
        <div className="data-hub-grid">
          <article className="data-hub-card" data-testid="hub-card-coverage">
            <h3>운용 종목 일봉 커버리지 진단</h3>
            {!workbenchKnown ? (
              <p className="data-hub-muted" data-testid="coverage-workbench-unknown">
                운용 종목 미확인 — 로컬 서버 최신 상태 확인 후 커버리지를 진단합니다.
              </p>
            ) : (
              <>
                <p
                  className={`data-hub-basis ${kisBalanceKnown ? 'known' : 'unknown'}`}
                  data-testid="coverage-basis-note"
                >
                  {kisBalanceKnown
                    ? 'KIS 저장 잔고 포함 — 보유·관심종목·전략·DEMO 기준'
                    : 'KIS 저장 잔고 미확인 — 관심종목·전략·DEMO 기준'}
                </p>
                {!runsKnown ? (
                  <p className="data-hub-muted" data-testid="coverage-runs-unknown">
                    일봉 목록 미확인 — 확인 후 커버리지 진단 가능
                  </p>
                ) : coverageItems.length === 0 ? (
                  <p className="data-hub-muted">점검 대상 운용 종목이 없습니다.</p>
                ) : (
                  <>
                    <div className="data-cov-metrics">
                      <div>
                        <span>일봉 확보율</span>
                        <strong>
                          {coverageStoredCount}/{coverageItems.length} ({coverageStoredPct}%)
                        </strong>
                      </div>
                      <div>
                        <span>달력 대조 통과율</span>
                        <strong>
                          {coveragePassedCount}/{coverageItems.length} ({coveragePassedPct}%)
                        </strong>
                      </div>
                    </div>
                    <div className="data-meter-track" aria-hidden="true">
                      <div
                        className={`data-meter-fill ${coverageStoredCount === coverageItems.length ? 'safe' : 'warn'}`}
                        style={{ width: `${coverageStoredPct}%` }}
                      />
                    </div>
                    <div className="data-cov-chips">
                      {coverageItems.map(item => {
                        const masterTag = item.masterChipStatus === 'master_unknown'
                          ? '마스터 미확인'
                          : item.masterChipStatus === 'master_unregistered'
                            ? '마스터 미등록'
                            : item.masterChipStatus === 'liquidation'
                              ? '정리매매'
                              : item.masterChipStatus === 'halted'
                                ? '거래정지'
                                : null;
                        const chipToneClass = item.chipTone;
                        const masterClass = item.masterChipStatus === 'master_unknown'
                          ? ' data-cov-chip--master-unknown'
                          : item.masterChipStatus === 'master_unregistered'
                            ? ' data-cov-chip--unregistered'
                            : item.masterChipStatus === 'liquidation'
                              ? ' data-cov-chip--liquidation'
                              : item.masterChipStatus === 'halted'
                                ? ' data-cov-chip--halted'
                                : '';
                        const chipBody = (
                          <>
                            <span>
                              {item.code}
                              {item.stockName ? ` ${item.stockName}` : ''}
                            </span>
                            {masterTag && <em className="data-cov-master-tag">{masterTag}</em>}
                            <strong>{item.recordLabel}</strong>
                          </>
                        );
                        return item.bestRun ? (
                          <button
                            key={item.code}
                            type="button"
                            className={`data-cov-chip ${chipToneClass}${masterClass}`}
                            onClick={() => selectDailyRunFromHub(item.bestRun!.id)}
                          >
                            {chipBody}
                          </button>
                        ) : (
                          <span key={item.code} className={`data-cov-chip ${chipToneClass}${masterClass}`}>
                            {chipBody}
                          </span>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}
          </article>

          <article className="data-hub-card" data-testid="hub-card-health">
            <h3>데이터 파이프라인 4축 건강도 체크리스트</h3>
            <ul className="data-health-list">
              {healthAxes.map(item => (
                <li key={item.axis}>
                  <div className="data-health-head">
                    <strong>{item.axis}</strong>
                    <span className={`data-health-badge ${item.tone}`}>{item.status}</span>
                  </div>
                  <p>{item.detail}</p>
                </li>
              ))}
            </ul>
            <dl className="data-hub-list">
              <div>
                <dt>일봉 응답 이상 집계</dt>
                <dd>
                  {runsKnown
                    ? `중복 제거 ${totalDuplicates.toLocaleString('ko-KR')}건 · 빈 응답 ${totalEmptyWindows.toLocaleString('ko-KR')}구간`
                    : '일봉 목록 미확인'}
                </dd>
              </div>
              <div>
                <dt>마스터 특이·제외 종목</dt>
                <dd>
                  {!masterKnown
                    ? '마스터 미확인'
                    : masterInitialUnconfirmed
                      ? masterInitialCollectionFailed
                        ? '거래정지·정리매매·제외 미확인 (최초 수집 실패 · 저장 없음)'
                        : '거래정지·정리매매·제외 미확인 (최초 수집 중 · 저장 없음)'
                      : !hasMasterSnapshot
                        ? '저장된 마스터 없음'
                        : masterRowsMissingForFlags
                          ? `거래정지·정리매매 미확인 (상세 행 미포함) · 제외 ${master.removed.length}`
                          : masterRiskFlagUnknownCount > 0
                            ? `위험 플래그 미확인 ${masterRiskFlagUnknownCount}종목 (거래정지 ${masterHaltedItems.length}·미확인 ${masterHaltedUnknownCount} / 정리매매 ${masterLiquidationItems.length}·미확인 ${masterLiquidationUnknownCount}) · 제외 ${master.removed.length}`
                            : `거래정지 ${masterHaltedItems.length} · 정리매매 ${masterLiquidationItems.length} · 제외 ${master.removed.length}`}
                </dd>
              </div>
              <div>
                <dt>서버 기준 시각(serverNow) 유효성</dt>
                <dd>
                  {validServerNow !== null
                    ? '유효 (서버 기준 시각 확인됨)'
                    : '기준 시각 미확인 (기기 시계 대체 차단)'}
                </dd>
              </div>
            </dl>
          </article>

          <article className="data-hub-card" data-testid="hub-card-backup">
            <h3>읽기 전용 진단 스냅샷 로컬 백업</h3>
            <dl className="data-hub-list">
              <div>
                <dt>보안·읽기 전용 경계</dt>
                <dd>
                  브라우저 내부에서만 생성하며 계좌번호·토큰·비밀값은 0바이트 포함합니다. 서버 <code>POST</code>{' '}
                  요청은 발생하지 않습니다.
                </dd>
              </div>
              <div>
                <dt>백업 파일명 날짜 기준</dt>
                <dd>
                  {validServerNow !== null
                    ? `서버 기준 KST (${buildDateStamp(validServerNow)})`
                    : '서버 기준 시각 미확인 — undated 파일명 사용'}
                </dd>
              </div>
            </dl>
            <div className="data-export-actions">
              <button
                type="button"
                className="button secondary small-button"
                onClick={exportInventoryJson}
              >
                <Download size={13} aria-hidden="true" />
                진단 요약 JSON
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!runsKnown || runs.length === 0}
                onClick={exportDailyRunsCsv}
              >
                <Download size={13} aria-hidden="true" />
                일봉 목록 CSV
              </button>
              <button
                type="button"
                className="button secondary small-button"
                onClick={copyDiagnosticSummary}
              >
                <Copy size={13} aria-hidden="true" />
                {copiedKey === 'hub:summary' ? '복사됨' : '요약 텍스트 복사'}
              </button>
            </div>
            {exportFeedback && (
              <p className="data-live-note" role="status" aria-live="polite">
                {exportFeedback}
              </p>
            )}
            <div className="data-hub-links">
              <Link className="text-link" to="/market">시장 탐색</Link>
              <Link className="text-link" to="/backtest">백테스트</Link>
              <Link className="text-link" to="/settings">연결·설정</Link>
              <Link className="text-link" to="/alerts">알림·이벤트</Link>
              <Link className="text-link" to="/paper">KIS 모의 매매</Link>
            </div>
          </article>
        </div>
      </section>

      <details className="inventory-reference">
        <summary>수집 기준과 검증 한계</summary>
        <p>
          공개 마스터로 종목을 확인하고, 기간·수정주가 정책을 고정해 수집한 일봉을 입력 달력과 대조합니다. 달력 대조
          통과만으로 가격 정확성·과거 시점 데이터를 인증할 수 없습니다. KIS 당일 분봉은 전일 데이터를 제공하지 않습니다.
        </p>
        <Link className="text-link" to="/design?tab=screens&screen=data">
          데이터 화면 계약 보기 →
        </Link>{' '}
        ·{' '}
        <Link className="text-link" to="/design?tab=sources">
          공식 근거와 제약 보기 →
        </Link>
      </details>

      <RealtimeStatus />
    </div>
  );
}
