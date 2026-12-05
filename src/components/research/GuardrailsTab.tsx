/**
 * 전략 스튜디오 v2 ④ 가드레일 Ablation(Guardrails) 탭 컴포넌트.
 * - `GET /api/research/ablation/:genomeId` 순수 읽기 조회와 `POST /api/research/ablation/:genomeId`
 *   명시적 계산 트리거 계약을 따른다.
 * - 보수적 기본값: 미산출(`404 idle`) 시 자동 CPU 연산을 유발하지 않고 수동 `기여도(Ablation) 계산 실행` 버튼을 표시한다.
 * - 최초 자동 `GET`과 수동 `POST`/폴링 `GET` 모두 요청/세대별 로컬 핸들(`ActiveRequestHandle`)에
 *   고유 `AbortController`와 60초 절대 마감 타이머를 귀속시켜:
 *   1) 이전 세대 A의 뒤늦은 `finally`가 새 세대 B의 마감 타이머를 절대 삭제하지 못한다.
 *   2) 최초 `GET` 및 폴링 `GET`/수동 `POST`가 60초 이상 지연되면 진행 중 `fetch`를 즉시 `abort()`하고 `POLL_TIMEOUT`을 표시한다.
 *   3) 언마운트·게놈 전환 시 현재 활성 핸들의 요청과 타이머를 즉시 취소한다.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, RefreshCw, Shield } from 'lucide-react';
import type { BootstrapCi } from '../../../shared/quant/types';
import { Badge, Panel } from '../ui';
import {
  ResearchApiError,
  fetchGenomeAblation,
  isAbortError,
  isRetryableResearchPollError,
  triggerGenomeAblation,
  type GenomeAblationFetchResult,
  type ResearchAblationResponse,
  type ResearchGenomeRecord,
} from './research-api';
import {
  FAILURE_CLUSTER_META,
  FAMILY_LABELS,
  SIGNAL_KIND_LABELS,
  fmtNum,
  fmtPctFromRatio,
  fmtSignedPct,
  formatGuardrailParams,
  shortHash,
} from './research-helpers';
import { AblationEquityCurvesSvg, LooContributionSvg } from './ResearchCharts';

const INITIAL_POLL_INTERVAL_MS = 300;
const MAX_POLL_INTERVAL_MS = 2_000;
const POLL_BACKOFF_FACTOR = 1.5;
export const MAX_ABLATION_POLL_WAIT_MS = 60_000;

type AblationViewState =
  | { kind: 'empty' }
  | { kind: 'loading' }
  | { kind: 'ready'; data: ResearchAblationResponse }
  | { kind: 'idle'; message?: string }
  | { kind: 'running'; jobId?: string }
  | { kind: 'failed'; jobId?: string; code?: string; message: string }
  | { kind: 'error'; code: string; message: string; missingCodes?: string[] };

/** 요청·세대별 독립 AbortController 및 60초 절대 마감 타이머 핸들. */
interface ActiveRequestHandle {
  readonly gen: number;
  readonly genomeId: string;
  readonly controller: AbortController;
  readonly deadlineMs: number;
  timerId: number | null;
  timedOut: boolean;
  jobId: string | undefined;
  clearTimer(): void;
  abort(): void;
}

/** 가드레일 Ablation 탭 속성. */
export interface GuardrailsTabProps {
  genomes: ResearchGenomeRecord[];
  genomesError?: string;
  onRetryCollections?: () => void;
  selectedGenomeId: string | null;
  onSelectGenomeId: (genomeId: string) => void;
}

/** Paired Bootstrap 95% CI 문자열 포맷터 (`Δmean [ciLow, ciHigh]`). */
function formatBootstrapCi(ci: BootstrapCi, scale = 1, unit = ''): string {
  const mean = ci.mean * scale;
  const low = ci.ciLow * scale;
  const high = ci.ciHigh * scale;
  if (!Number.isFinite(mean) || !Number.isFinite(low) || !Number.isFinite(high)) {
    return '계산 불가';
  }
  const sign = mean > 0 ? '+' : '';
  return `${sign}${mean.toFixed(2)}${unit} [${low.toFixed(2)}${unit}, ${high.toFixed(2)}${unit}]`;
}

/** `AbortSignal` 취소 시 즉시 타이머를 해제하는 대기 헬퍼. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timerId);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timerId = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function toErrorViewState(err: unknown): Extract<AblationViewState, { kind: 'error' }> {
  if (err instanceof ResearchApiError) {
    const missing = Array.isArray(err.details.missingCodes)
      ? err.details.missingCodes.map(String)
      : undefined;
    return { kind: 'error', code: err.code, message: err.message, missingCodes: missing };
  }
  return {
    kind: 'error',
    code: 'FETCH_ERROR',
    message: err instanceof Error ? err.message : 'Ablation 데이터를 불러오지 못했습니다.',
  };
}

/** ④ 가드레일 Ablation 본문. */
export function GuardrailsTab({
  genomes,
  genomesError = '',
  onRetryCollections,
  selectedGenomeId,
  onSelectGenomeId,
}: GuardrailsTabProps) {
  const effectiveGenomeId =
    selectedGenomeId && genomes.some(g => g.genomeId === selectedGenomeId)
      ? selectedGenomeId
      : (genomes.find(g => !g.unconstrained && g.ablation !== null)?.genomeId ??
        genomes.find(g => g.ablation !== null)?.genomeId ??
        genomes[0]?.genomeId ??
        '');

  const selectedRecord = genomes.find(g => g.genomeId === effectiveGenomeId) ?? null;
  const [viewState, setViewState] = useState<AblationViewState>(
    effectiveGenomeId ? { kind: 'loading' } : { kind: 'empty' },
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  // 세대 카운터와 현재 활성 요청 핸들(개별 마감 타이머는 각 핸들 내부에 귀속)
  const requestGenRef = useRef(0);
  const activeGenomeIdRef = useRef(effectiveGenomeId);
  activeGenomeIdRef.current = effectiveGenomeId;
  const activeHandleRef = useRef<ActiveRequestHandle | null>(null);

  const isHandleCurrent = useCallback(
    (handle: ActiveRequestHandle): boolean =>
      !handle.controller.signal.aborted &&
      !handle.timedOut &&
      handle.gen === requestGenRef.current &&
      activeGenomeIdRef.current === handle.genomeId,
    [],
  );

  const cancelActiveHandle = useCallback(() => {
    requestGenRef.current += 1;
    const prev = activeHandleRef.current;
    activeHandleRef.current = null;
    if (prev) {
      prev.abort();
    }
  }, []);

  /**
   * 신규 세대 요청 핸들을 생성하고 fetch 시작 전에 60초 절대 마감 타이머를 핸들 자체에 귀속·설정한다.
   */
  const createArmedRequestHandle = useCallback(
    (genomeId: string): ActiveRequestHandle => {
      cancelActiveHandle();
      const gen = requestGenRef.current;
      const controller = new AbortController();
      const deadlineMs = Date.now() + MAX_ABLATION_POLL_WAIT_MS;

      const handle: ActiveRequestHandle = {
        gen,
        genomeId,
        controller,
        deadlineMs,
        timerId: null,
        timedOut: false,
        jobId: undefined,
        clearTimer() {
          if (handle.timerId !== null) {
            window.clearTimeout(handle.timerId);
            handle.timerId = null;
          }
        },
        abort() {
          handle.clearTimer();
          if (!handle.controller.signal.aborted) {
            handle.controller.abort();
          }
        },
      };

      handle.timerId = window.setTimeout(() => {
        handle.timerId = null;
        if (handle.gen !== requestGenRef.current || activeGenomeIdRef.current !== handle.genomeId) {
          return;
        }
        handle.timedOut = true;
        if (!handle.controller.signal.aborted) {
          handle.controller.abort();
        }
        setViewState({
          kind: 'failed',
          jobId: handle.jobId,
          code: 'POLL_TIMEOUT',
          message:
            'Ablation 계산 대기 시간 상한(60초)을 초과했습니다. 잠시 후 재조회하거나 다시 계산해 주세요.',
        });
      }, MAX_ABLATION_POLL_WAIT_MS);

      activeHandleRef.current = handle;
      return handle;
    },
    [cancelActiveHandle],
  );

  const pollUntilReady = useCallback(
    async (handle: ActiveRequestHandle, initialJobId?: string): Promise<void> => {
      let delayMs = INITIAL_POLL_INTERVAL_MS;
      handle.jobId = initialJobId;

      if (isHandleCurrent(handle)) {
        setViewState({ kind: 'running', jobId: handle.jobId });
      }

      try {
        while (isHandleCurrent(handle)) {
          const remainingMs = handle.deadlineMs - Date.now();
          if (remainingMs <= 0) {
            handle.timedOut = true;
            handle.abort();
            if (handle.gen === requestGenRef.current && activeGenomeIdRef.current === handle.genomeId) {
              setViewState({
                kind: 'failed',
                jobId: handle.jobId,
                code: 'POLL_TIMEOUT',
                message:
                  'Ablation 계산 대기 시간 상한(60초)을 초과했습니다. 잠시 후 재조회하거나 다시 계산해 주세요.',
              });
            }
            return;
          }

          try {
            await sleepAbortable(Math.min(delayMs, remainingMs), handle.controller.signal);
          } catch (err) {
            if (isAbortError(err) || handle.controller.signal.aborted || handle.timedOut) {
              return;
            }
            throw err;
          }

          if (!isHandleCurrent(handle)) {
            return;
          }

          try {
            const polled = await fetchGenomeAblation(handle.genomeId, handle.controller.signal);
            if (!isHandleCurrent(handle)) {
              return;
            }

            if (polled.kind === 'ready') {
              if (polled.data.genomeId === handle.genomeId) {
                setViewState({ kind: 'ready', data: polled.data });
              }
              return;
            }

            if (polled.kind === 'pending') {
              handle.jobId = polled.jobId || handle.jobId;
              setViewState({ kind: 'running', jobId: handle.jobId });
            } else if (polled.status === 'running') {
              handle.jobId = polled.jobId || handle.jobId;
              setViewState({ kind: 'running', jobId: handle.jobId });
            } else if (polled.status === 'failed') {
              setViewState({
                kind: 'failed',
                jobId: polled.jobId ?? handle.jobId,
                code: polled.errorCode ?? 'ABLATION_COMPUTE_FAILED',
                message: polled.message ?? 'Ablation 계산에 실패했습니다. 다시 시도해 주세요.',
              });
              return;
            } else {
              // 서버 재시작 등으로 인메모리 작업 상태가 초기화된 경우 안전 수렴
              setViewState({
                kind: 'idle',
                message:
                  polled.message ??
                  '백그라운드 계산 상태가 초기화되었습니다. 버튼을 눌러 계산을 다시 시작하세요.',
              });
              return;
            }
          } catch (err) {
            if (handle.timedOut || !isHandleCurrent(handle) || isAbortError(err)) {
              return;
            }
            if (!isRetryableResearchPollError(err)) {
              setViewState(toErrorViewState(err));
              return;
            }
          }

          delayMs = Math.min(MAX_POLL_INTERVAL_MS, Math.round(delayMs * POLL_BACKOFF_FACTOR));
        }
      } finally {
        // 이 세대(handle) 고유의 타이머만 해제하며, 이후 세대(B)의 타이머는 절대 건드리지 않는다.
        handle.clearTimer();
      }
    },
    [isHandleCurrent],
  );

  const applyInitialOrTriggerResult = useCallback(
    async (handle: ActiveRequestHandle, res: GenomeAblationFetchResult): Promise<void> => {
      if (!isHandleCurrent(handle)) {
        handle.clearTimer();
        return;
      }
      if (res.kind === 'ready') {
        handle.clearTimer();
        if (res.data.genomeId === handle.genomeId) {
          setViewState({ kind: 'ready', data: res.data });
        }
        return;
      }
      if (res.kind === 'pending') {
        await pollUntilReady(handle, res.jobId);
        return;
      }
      if (res.status === 'running') {
        await pollUntilReady(handle, res.jobId);
        return;
      }
      handle.clearTimer();
      if (res.status === 'failed') {
        setViewState({
          kind: 'failed',
          jobId: res.jobId,
          code: res.errorCode ?? 'ABLATION_COMPUTE_FAILED',
          message: res.message ?? 'Ablation 계산에 실패했습니다. 다시 시도해 주세요.',
        });
        return;
      }
      setViewState({ kind: 'idle', message: res.message });
    },
    [isHandleCurrent, pollUntilReady],
  );

  // 컴포넌트 언마운트 시 현재 활성 요청 핸들(최초 GET·수동 POST·폴링 GET)과 타이머를 즉시 취소
  useEffect(() => {
    return () => {
      cancelActiveHandle();
    };
  }, [cancelActiveHandle]);

  useEffect(() => {
    if (!effectiveGenomeId) {
      cancelActiveHandle();
      setViewState({ kind: 'empty' });
      return;
    }

    // 최초 자동 GET도 fetch 시작 전에 60초 절대 마감 타이머를 설정
    const handle = createArmedRequestHandle(effectiveGenomeId);
    setViewState({ kind: 'loading' });

    void fetchGenomeAblation(effectiveGenomeId, handle.controller.signal)
      .then(res => applyInitialOrTriggerResult(handle, res))
      .catch(err => {
        handle.clearTimer();
        if (handle.timedOut || !isHandleCurrent(handle) || isAbortError(err)) {
          return;
        }
        setViewState(toErrorViewState(err));
      });

    return () => {
      cancelActiveHandle();
    };
  }, [
    effectiveGenomeId,
    reloadNonce,
    applyInitialOrTriggerResult,
    cancelActiveHandle,
    createArmedRequestHandle,
    isHandleCurrent,
  ]);

  const handleTriggerAblation = () => {
    if (!effectiveGenomeId) return;
    const handle = createArmedRequestHandle(effectiveGenomeId);
    setViewState({ kind: 'running' });

    void triggerGenomeAblation(effectiveGenomeId, handle.controller.signal)
      .then(res => applyInitialOrTriggerResult(handle, res))
      .catch(err => {
        handle.clearTimer();
        if (handle.timedOut || !isHandleCurrent(handle) || isAbortError(err)) {
          return;
        }
        setViewState(toErrorViewState(err));
      });
  };

  const ablationData =
    viewState.kind === 'ready' && viewState.data.genomeId === effectiveGenomeId
      ? viewState.data
      : null;
  const ablation = ablationData ? ablationData.ablation : null;
  const rules = selectedRecord?.genome.risk.rules ?? [];
  const guardrailEvidence = ablationData
    ? ablationData.guardrailEvidence
    : (selectedRecord?.guardrailEvidence ?? []);
  const isBusy = viewState.kind === 'loading' || viewState.kind === 'running';

  return (
    <div className="sv2-stack">
      <Panel
        eyebrow="PAIRED 3-ARM ABLATION"
        title="가드레일 Ablation · U(무제한) vs H(수동 프리셋) vs E(자율 가드레일)"
        action={
          <div className="sv2-inline-actions">
            <label className="sv2-inline-select">
              <span>대상 게놈</span>
              <select
                aria-label="Ablation 대상 게놈"
                value={effectiveGenomeId}
                onChange={e => onSelectGenomeId(e.target.value)}
              >
                {genomes.map(g => (
                  <option key={g.genomeId} value={g.genomeId}>
                    {shortHash(g.genomeId, 10)} · {g.genome.signal.kind} ({g.unconstrained ? 'U' : `E:${g.genome.risk.rules.length}`})
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary sv2-btn-sm"
              onClick={() => setReloadNonce(n => n + 1)}
              disabled={isBusy || !effectiveGenomeId}
            >
              <RefreshCw size={14} aria-hidden="true" />
              재조회
            </button>
          </div>
        }
      >
        {genomesError && (
          <div className="sv2-status-note warn sv2-error-row sv2-mb-sm" role="alert" data-testid="guardrails-genomes-error">
            <span>게놈 목록 조회 실패: {genomesError}</span>
            {onRetryCollections && (
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={onRetryCollections}
              >
                다시 시도
              </button>
            )}
          </div>
        )}

        {selectedRecord && (
          <div className="sv2-chip-row sv2-mb-sm">
            <code>{selectedRecord.genomeId}</code>
            <Badge tone="teal">{FAMILY_LABELS[selectedRecord.family]}</Badge>
            <Badge tone="neutral">{SIGNAL_KIND_LABELS[selectedRecord.genome.signal.kind]}</Badge>
            <Badge tone={selectedRecord.unconstrained ? 'amber' : 'teal'}>
              {selectedRecord.unconstrained
                ? '무제한(U) 기준선'
                : `적응형 가드레일 ${selectedRecord.genome.risk.rules.length}종 적용`}
            </Badge>
          </div>
        )}

        {viewState.kind === 'loading' && (
          <p className="sv2-status-note info" role="status">
            U / H / E 3팔 Paired Ablation 저장 상태를 조회하는 중입니다...
          </p>
        )}

        {viewState.kind === 'idle' && (
          <div className="sv2-status-note info" role="status" data-testid="ablation-idle">
            <p>
              <strong>Ablation 미산출 상태</strong> — 이 게놈의 U / H / E 3팔 기여도 분석이 아직 계산되지 않았습니다.
            </p>
            <p className="sv2-muted">
              탭 진입 시 자동 연산을 유발하지 않습니다. 아래 버튼을 눌러 백그라운드 격리 워커에서 계산을 실행하세요.
            </p>
            <div className="sv2-inline-actions">
              <button
                type="button"
                className="button primary sv2-btn-sm"
                data-testid="ablation-compute-btn"
                onClick={handleTriggerAblation}
                disabled={!effectiveGenomeId}
              >
                <Play size={14} aria-hidden="true" />
                기여도(Ablation) 계산 실행
              </button>
            </div>
          </div>
        )}

        {viewState.kind === 'running' && (
          <div className="sv2-status-note info" role="status" data-testid="ablation-running">
            <p>
              <strong>백그라운드 워커에서 U / H / E 3팔 Paired Ablation 계산 중...</strong>
              {viewState.jobId ? (
                <>
                  {' '}
                  (<code>{viewState.jobId}</code>)
                </>
              ) : null}
            </p>
            <p className="sv2-muted">
              계산이 끝나면 결과가 자동으로 표시됩니다. 다른 탭으로 이동하거나 게놈을 바꾸면 폴링이 즉시 취소됩니다.
            </p>
          </div>
        )}

        {viewState.kind === 'failed' && (
          <div className="sv2-status-note warn" role="alert" data-testid="ablation-failed">
            <p>
              <strong>
                Ablation 계산 실패
                {viewState.code ? (
                  <>
                    {' '}
                    (<code>{viewState.code}</code>)
                  </>
                ) : null}
              </strong>
            </p>
            <p>{viewState.message}</p>
            <div className="sv2-inline-actions">
              <button
                type="button"
                className="button primary sv2-btn-sm"
                data-testid="ablation-retry-btn"
                onClick={handleTriggerAblation}
                disabled={!effectiveGenomeId}
              >
                <RefreshCw size={14} aria-hidden="true" />
                기여도(Ablation) 다시 계산
              </button>
            </div>
          </div>
        )}

        {viewState.kind === 'error' && (
          <div className="sv2-status-note warn" role="status" data-testid="ablation-error">
            <strong>
              Ablation 조회 불가 (<code>{viewState.code}</code>)
            </strong>
            <p>{viewState.message}</p>
            {viewState.missingCodes && viewState.missingCodes.length > 0 && (
              <p className="sv2-muted">
                유니버스 미포함 종목: <code>{viewState.missingCodes.join(', ')}</code>
              </p>
            )}
          </div>
        )}

        {ablation && (
          <div className="sv2-stack">
            {/* U / H / E 3팔 비교표 */}
            <div className="sv2-table-scroll">
              <table className="sv2-table" data-testid="ablation-3arm-table">
                <caption>
                  U(무제한) vs H(수동 프리셋) vs E(자율 발견 가드레일) 3팔 실측 성과 비교 (B={ablation.bootstrapB}, 블록 길이 {ablation.avgBlockLength}봉)
                </caption>
                <thead>
                  <tr>
                    <th scope="col">비교 팔 (Arm)</th>
                    <th scope="col">규칙 수</th>
                    <th scope="col">DSR (누적)</th>
                    <th scope="col">Calmar</th>
                    <th scope="col">CVaR95</th>
                    <th scope="col">MDD</th>
                    <th scope="col">순수익</th>
                    <th scope="col">회전율</th>
                    <th scope="col">독립 왕복</th>
                  </tr>
                </thead>
                <tbody>
                  {(['U', 'H', 'E'] as const).map(armKey => {
                    const arm = ablation.arms[armKey];
                    const m = arm.evaluation.metrics;
                    const armLabel =
                      armKey === 'U'
                        ? 'U · 무제한 (Unconstrained)'
                        : armKey === 'H'
                          ? 'H · 수동 프리셋 (Manual)'
                          : 'E · 자율 가드레일 (Evolved)';
                    return (
                      <tr key={armKey} data-arm-row={armKey} className={armKey === 'E' ? 'sv2-row-selected' : ''}>
                        <td>
                          <strong>{armLabel}</strong>
                        </td>
                        <td className="number">{arm.unconstrained ? '0 (무제한)' : `${arm.ruleCount}종`}</td>
                        <td className="number">{fmtPctFromRatio(m.dsrCumulative, 2)}</td>
                        <td className="number">{fmtNum(m.calmar, 3)}</td>
                        <td className="number">{fmtPctFromRatio(m.cvar95, 2)}</td>
                        <td className="number">{fmtPctFromRatio(m.maxDrawdown, 2)}</td>
                        <td className={`number ${m.totalReturnPct >= 0 ? 'up' : 'down'}`}>
                          {fmtSignedPct(m.totalReturnPct, 2)}
                        </td>
                        <td className="number">{fmtNum(m.turnover, 2)}×</td>
                        <td className="number">{m.independentRoundTrips}회</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* 쌍체 블록 부트스트랩 95% CI 비교표 */}
            <div className="sv2-table-scroll">
              <table className="sv2-table" data-testid="ablation-ci-table">
                <caption>쌍체 블록 부트스트랩 95% 신뢰구간 (Δmean [ciLow, ciHigh])</caption>
                <thead>
                  <tr>
                    <th scope="col">지표</th>
                    <th scope="col">E − U (무제한 대비 95% CI)</th>
                    <th scope="col">단측 p (E−U)</th>
                    <th scope="col">E − H (수동 프리셋 대비 95% CI)</th>
                    <th scope="col">단측 p (E−H)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>CVaR95 개선 (양수=위험 감소)</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusU.cvar95Improvement, 100, '%p')}</td>
                    <td className="number">{ablation.eMinusU.cvar95Improvement.pValueOneSided.toFixed(3)}</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusH.cvar95Improvement, 100, '%p')}</td>
                    <td className="number">{ablation.eMinusH.cvar95Improvement.pValueOneSided.toFixed(3)}</td>
                  </tr>
                  <tr>
                    <td>MDD 개선 (양수=낙폭 축소)</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusU.mddImprovement, 100, '%p')}</td>
                    <td className="number">{ablation.eMinusU.mddImprovement.pValueOneSided.toFixed(3)}</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusH.mddImprovement, 100, '%p')}</td>
                    <td className="number">{ablation.eMinusH.mddImprovement.pValueOneSided.toFixed(3)}</td>
                  </tr>
                  <tr>
                    <td>Calmar 차이</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusU.calmar, 1, '')}</td>
                    <td className="number">{ablation.eMinusU.calmar.pValueOneSided.toFixed(3)}</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusH.calmar, 1, '')}</td>
                    <td className="number">{ablation.eMinusH.calmar.pValueOneSided.toFixed(3)}</td>
                  </tr>
                  <tr>
                    <td>DSR 차이</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusU.dsr, 1, '')}</td>
                    <td className="number">{ablation.eMinusU.dsr.pValueOneSided.toFixed(3)}</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusH.dsr, 1, '')}</td>
                    <td className="number">{ablation.eMinusH.dsr.pValueOneSided.toFixed(3)}</td>
                  </tr>
                  <tr>
                    <td>순수익 차이 (%p)</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusU.netReturn, 1, '%p')}</td>
                    <td className="number">{ablation.eMinusU.netReturn.pValueOneSided.toFixed(3)}</td>
                    <td className="number">{formatBootstrapCi(ablation.eMinusH.netReturn, 1, '%p')}</td>
                    <td className="number">{ablation.eMinusH.netReturn.pValueOneSided.toFixed(3)}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* 인라인 SVG 3팔 자산곡선 겹침 + LOO 기여도 */}
            <div className="sv2-grid-2">
              <Panel eyebrow="3-ARM EQUITY CURVES" title="U vs H vs E 3팔 자산곡선 겹침 차트">
                <AblationEquityCurvesSvg ablation={ablation} />
              </Panel>

              <Panel eyebrow="LEAVE-ONE-OUT CONTRIBUTION" title="LOO 기여도 & 95% CI 막대">
                <LooContributionSvg
                  rules={rules}
                  ablation={ablation}
                  guardrailEvidence={guardrailEvidence}
                />
              </Panel>
            </div>

            {/* 자율 발견 가드레일 발견 근거 + Progressive Disclosure */}
            <Panel
              eyebrow="DISCOVERY PROVENANCE"
              title="자율 발견 가드레일 발견 근거 · 실패 군집 진단"
              action={<Shield size={16} aria-hidden="true" />}
            >
              {rules.length === 0 ? (
                <div className="sv2-empty-inline" data-testid="guardrail-evidence-panel">
                  <p>
                    <strong>발견 근거 요약:</strong> 현재 선택된 게놈은 무제한(U) 기준선 또는 규칙 0종 상태입니다.
                  </p>
                  <p className="sv2-muted">
                    가드레일 없이도 기준선(U)이 우세하거나 아직 실패 기반 가드레일 유도가 적용되지 않은 상태이며, 위 3팔 비교표에서 수동 프리셋(H) 대비 실제 손익·낙폭 차이를 확인할 수 있습니다.
                  </p>
                  <details className="sv2-details">
                    <summary>Ablation 통계 상세 펼치기 (B · 블록 길이 · 시드 · 마찰 버전)</summary>
                    <dl className="sv2-dl-grid">
                      <div>
                        <dt>부트스트랩 표본 B</dt>
                        <dd className="number">{ablation.bootstrapB}</dd>
                      </div>
                      <div>
                        <dt>평균 블록 길이</dt>
                        <dd className="number">{ablation.avgBlockLength}봉</dd>
                      </div>
                      <div>
                        <dt>결정론 시드</dt>
                        <dd><code>{ablation.seed}</code></dd>
                      </div>
                      <div>
                        <dt>적용 마찰 버전</dt>
                        <dd><code>{ablation.arms.E.simulation.frictionVersion}</code></dd>
                      </div>
                    </dl>
                  </details>
                </div>
              ) : (
                <div className="sv2-evidence-grid" data-testid="guardrail-evidence-panel">
                  {rules.map((rule, idx) => {
                    const cluster = rule.provenance.failureClusterId
                      ? FAILURE_CLUSTER_META[rule.provenance.failureClusterId]
                      : null;
                    const ev = rule.provenance.evidence ?? guardrailEvidence[idx];
                    return (
                      <article key={`${rule.kind}-${idx}`} className="sv2-evidence-card">
                        <div className="sv2-chip-row">
                          <strong>{rule.kind}</strong>
                          <Badge tone="teal">{rule.provenance.origin}</Badge>
                          {rule.provenance.failureClusterId && (
                            <Badge tone="amber">{rule.provenance.failureClusterId}</Badge>
                          )}
                        </div>
                        <p className="sv2-muted">
                          파라미터: <code>{formatGuardrailParams(rule)}</code>
                        </p>
                        {cluster && (
                          <p className="sv2-muted">
                            <strong>{cluster.label}:</strong> {cluster.description}
                          </p>
                        )}
                        <details className="sv2-details">
                          <summary>통계 근거 상세 (95% CI · 폴드 · B · datasetSha)</summary>
                          {ev ? (
                            <dl className="sv2-dl-grid">
                              <div>
                                <dt>검증 지표</dt>
                                <dd><code>{ev.metric}</code> ({ev.split ?? 'selection_oos'})</dd>
                              </div>
                              <div>
                                <dt>Δmean [95% CI]</dt>
                                <dd className="number">
                                  {ev.deltaMean.toFixed(4)} [{ev.ciLow.toFixed(4)}, {ev.ciHigh.toFixed(4)}]
                                </dd>
                              </div>
                              <div>
                                <dt>폴드 수 / 표본 B</dt>
                                <dd className="number">{ev.folds}폴드 · B={ev.bootstrapB}</dd>
                              </div>
                              <div>
                                <dt>datasetSha</dt>
                                <dd><code>{ev.datasetSha}</code></dd>
                              </div>
                            </dl>
                          ) : (
                            <p className="sv2-muted">
                              수동 또는 변이로 추가된 규칙입니다(개별 LOO 근거 미기록 · 전체 3팔 Paired Ablation B={ablation.bootstrapB} 적용).
                            </p>
                          )}
                        </details>
                      </article>
                    );
                  })}
                </div>
              )}
            </Panel>
          </div>
        )}
      </Panel>
    </div>
  );
}
