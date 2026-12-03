/**
 * 전략 스튜디오 v2 ⑥ 아레나·승격(Arena & Promotion) 탭 컴포넌트.
 * - DEMO Shadow Arena 토너먼트(최대 6개 게놈 동시 실행·스텝·중단·리더보드·finalLedgerHash)
 * - 5단계 승격 파이프라인 스테퍼 (`Live 🔒` 영구 잠금: `aria-disabled="true"` + 이유 텍스트)
 * - `POST /api/research/runs/:id/candidates` PromotionGuard 심사·사유 코드 정직 표시·Candidate 0건 빈 상태
 * - 호환 DTO(`compatibleContractDto`) 읽기 전용 미리보기 + `/settings/trading` 이동 링크 (주문 버튼 0건!)
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Lock, Play, ShieldAlert, SkipForward, Square, XCircle } from 'lucide-react';
import { Badge, Panel } from '../ui';
import {
  cancelArenaSession,
  evaluateRunCandidate,
  startArenaSession,
  stepArenaSession,
  type ArenaSpeedMode,
  type ResearchArenaSessionRecord,
  type ResearchCandidateRecord,
  type ResearchDatasetId,
  type ResearchDatasetSummary,
  type ResearchGenomeRecord,
  type ResearchRunRecord,
} from './research-api';
import {
  ARENA_SPEED_LABELS,
  ARENA_STATE_LABELS,
  FAMILY_LABELS,
  PROMOTION_REASON_LABELS,
  STAGE_LABELS,
  canonicalizeJsonDisplay,
  fmtNum,
  fmtPctFromRatio,
  fmtSignedPct,
  shortHash,
} from './research-helpers';

/** 아레나·승격 탭 속성. */
export interface ArenaTabProps {
  datasets: ResearchDatasetSummary[];
  genomes: ResearchGenomeRecord[];
  runs: ResearchRunRecord[];
  arenaSessions: ResearchArenaSessionRecord[];
  candidates: ResearchCandidateRecord[];
  candidatesLoading?: boolean;
  candidatesLoaded?: boolean;
  arenasError?: string;
  candidatesError?: string;
  runsError?: string;
  genomesError?: string;
  onRetryCollections?: () => void;
  isRiskHalted: boolean;
  onDataMutated: () => Promise<void> | void;
}

const STANDARD_PROMOTION_CHECKS: ReadonlyArray<{ label: string; codes: readonly string[] }> = [
  {
    label: '수정주가 756거래일 이상 (합성·원주가 차단)',
    codes: [
      'SYNTHETIC_NOT_PROMOTABLE',
      'RAW_NOT_PROMOTABLE',
      'DEMO_FIXTURE_NOT_PROMOTABLE',
      'INSUFFICIENT_DATA',
      'INSUFFICIENT_FOR_PROMOTION',
    ],
  },
  {
    label: '실행일 원가격 · KRX 호가/가격제한/세금 대조',
    codes: ['MISSING_RAW_EXECUTION_BASIS'],
  },
  {
    label: '누적 시행 반영 DSR & WFO OOS 양수 폴드',
    codes: ['LOW_DSR_CUMULATIVE', 'LOW_OOS_POSITIVE_FOLD_RATIO'],
  },
  {
    label: '독립 왕복·거래일·노출 비중 & ×2 비용 생존',
    codes: [
      'MIN_ROUND_TRIPS',
      'MIN_TRADE_DAYS',
      'MIN_EXPOSURE',
      'FAILED_2X_COST_STRESS',
      'HARD_GATES_FAILED',
    ],
  },
  {
    label: '전역 긴급정지 해제 (Fail-Closed)',
    codes: ['HALTED_BLOCKED'],
  },
];

const MAPPED_PROMOTION_CODES = new Set<string>(
  STANDARD_PROMOTION_CHECKS.flatMap(group => [...group.codes]),
);

/** ⑥ 아레나·승격 본문. */
export function ArenaTab({
  datasets,
  genomes,
  runs,
  arenaSessions,
  candidates,
  candidatesLoading = false,
  candidatesLoaded = true,
  arenasError = '',
  candidatesError = '',
  runsError = '',
  genomesError = '',
  onRetryCollections,
  isRiskHalted,
  onDataMutated,
}: ArenaTabProps) {
  const [selectedGenomeIds, setSelectedGenomeIds] = useState<string[]>([]);
  const participantsInitializedRef = useRef(false);
  const [datasetId, setDatasetId] = useState<ResearchDatasetId>('synthetic-regime-benchmark');
  const [speedMode, setSpeedMode] = useState<ArenaSpeedMode>('batch');
  const [activeArena, setActiveArena] = useState<ResearchArenaSessionRecord | null>(
    arenaSessions[0] ?? null,
  );
  const [arenaBusy, setArenaBusy] = useState(false);
  const [arenaFeedback, setArenaFeedback] = useState('');

  const completedRuns = useMemo(
    () => runs.filter(r => r.state === 'completed' && r.summary?.status === 'ok'),
    [runs],
  );
  const [candidateRunId, setCandidateRunId] = useState<string>('');
  const [candidateBusy, setCandidateBusy] = useState(false);
  const [candidateFeedback, setCandidateFeedback] = useState('');
  const [latestCandidate, setLatestCandidate] = useState<ResearchCandidateRecord | null>(null);

  // 참가자 기본 선택은 최초 1회만 수행해 마지막 참가자 해제 후 자동 재선택을 방지한다
  useEffect(() => {
    if (participantsInitializedRef.current || genomes.length === 0) return;
    participantsInitializedRef.current = true;
    setSelectedGenomeIds(genomes.slice(0, Math.min(3, genomes.length)).map(g => g.genomeId));
  }, [genomes]);

  useEffect(() => {
    if (!activeArena && arenaSessions.length > 0) {
      setActiveArena(arenaSessions[0]);
    }
  }, [arenaSessions, activeArena]);

  useEffect(() => {
    if ((!candidateRunId || !completedRuns.some(r => r.id === candidateRunId)) && completedRuns.length > 0) {
      setCandidateRunId(completedRuns[0].id);
    }
  }, [completedRuns, candidateRunId]);

  function toggleGenomeSelection(genomeId: string) {
    setSelectedGenomeIds(prev => {
      if (prev.includes(genomeId)) {
        return prev.filter(id => id !== genomeId);
      }
      if (prev.length >= 6) {
        setArenaFeedback('Shadow Arena 토너먼트는 최대 6개 게놈까지 동시 참가할 수 있습니다.');
        return prev;
      }
      setArenaFeedback('');
      return [...prev, genomeId];
    });
  }

  /** DEMO Shadow Arena 시작 (`POST /api/research/arena/start`) + batch 모드 시 즉시 스텝 완주. */
  async function handleStartArena() {
    if (isRiskHalted) {
      setArenaFeedback('전역 긴급정지 활성 중에는 Shadow Arena를 시작할 수 없습니다.');
      return;
    }
    if (selectedGenomeIds.length === 0) {
      setArenaFeedback('최소 1개 이상의 게놈을 선택하세요.');
      return;
    }
    setArenaBusy(true);
    setArenaFeedback('');
    try {
      const started = await startArenaSession({
        genomeIds: selectedGenomeIds,
        datasetId,
        speedMode,
      });
      let current = started.arena;
      if (speedMode === 'batch') {
        const stepped = await stepArenaSession(current.id, {
          expectedRevision: current.revision,
        });
        current = stepped.arena;
      }
      setActiveArena(current);
      await onDataMutated();
      setArenaFeedback(
        current.state === 'completed'
          ? `Shadow Arena 완주 완료 · finalLedgerHash ${shortHash(current.finalLedgerHash, 14)}`
          : `Shadow Arena 세션 준비 완료 (${current.tapeCursor}/${current.totalBars}봉).`,
      );
    } catch (err) {
      setArenaFeedback(err instanceof Error ? err.message : 'Arena 시작에 실패했습니다.');
    } finally {
      setArenaBusy(false);
    }
  }

  /** Arena 테이프 1스텝 전진 (`POST /api/research/arena/:id/step`). */
  async function handleStepArena() {
    if (!activeArena || isRiskHalted) return;
    setArenaBusy(true);
    setArenaFeedback('');
    try {
      const res = await stepArenaSession(activeArena.id, {
        expectedRevision: activeArena.revision,
      });
      setActiveArena(res.arena);
      await onDataMutated();
      setArenaFeedback(
        `스텝 진행 완료: ${res.arena.tapeCursor} / ${res.arena.totalBars}봉 (${ARENA_STATE_LABELS[res.arena.state]}).`,
      );
    } catch (err) {
      setArenaFeedback(err instanceof Error ? err.message : 'Arena 스텝 진행에 실패했습니다.');
    } finally {
      setArenaBusy(false);
    }
  }

  /** Arena 중단 (`POST /api/research/arena/:id/cancel`). */
  async function handleCancelArena() {
    if (!activeArena) return;
    setArenaBusy(true);
    setArenaFeedback('');
    try {
      const res = await cancelArenaSession(activeArena.id, activeArena.revision);
      setActiveArena(res.arena);
      await onDataMutated();
      setArenaFeedback('Shadow Arena 세션을 중단했습니다.');
    } catch (err) {
      setArenaFeedback(err instanceof Error ? err.message : 'Arena 중단에 실패했습니다.');
    } finally {
      setArenaBusy(false);
    }
  }

  /** 완료 라운드에 대한 승격 후보 판정 (`POST /api/research/runs/:id/candidates`). */
  async function handleEvaluateCandidate() {
    if (isRiskHalted || !candidateRunId) return;
    setCandidateBusy(true);
    setCandidateFeedback('');
    try {
      const res = await evaluateRunCandidate(candidateRunId);
      setLatestCandidate(res.candidate);
      await onDataMutated();
      setCandidateFeedback(
        res.candidate.eligible
          ? `승격 후보 적격 판정 완료 (${res.candidate.recommendedStage}).`
          : `승격 거부 판정 기록 완료 — 주요 사유: ${res.candidate.primaryReason ?? 'UNKNOWN'}`,
      );
    } catch (err) {
      setCandidateFeedback(err instanceof Error ? err.message : '승격 후보 판정에 실패했습니다.');
    } finally {
      setCandidateBusy(false);
    }
  }

  const displayedCandidates = useMemo(() => {
    if (!latestCandidate) return candidates;
    const exists = candidates.some(c => c.id === latestCandidate.id);
    return exists ? candidates : [latestCandidate, ...candidates];
  }, [candidates, latestCandidate]);

  const canStep = Boolean(
    activeArena &&
      !isRiskHalted &&
      (activeArena.state === 'ready' || activeArena.state === 'running' || activeArena.state === 'paused'),
  );
  const canCancelArena = Boolean(
    activeArena &&
      (activeArena.state === 'ready' || activeArena.state === 'running' || activeArena.state === 'paused'),
  );

  return (
    <div className="sv2-stack">
      {/* 승격 파이프라인 5단계 스테퍼 (Plane L 영구 잠금) */}
      <Panel eyebrow="PROMOTION PIPELINE" title="5단계 승격 파이프라인 · Plane L 실거래 영구 잠금">
        <ol className="sv2-stepper" aria-label="전략 승격 파이프라인 단계">
          <li className="sv2-step active">
            <span className="sv2-step-num">1</span>
            <div>
              <strong>Research</strong>
              <small>Plane R · 무제한 탐색 · 자본 0</small>
            </div>
          </li>
          <li className={`sv2-step ${arenaSessions.length > 0 ? 'active' : ''}`}>
            <span className="sv2-step-num">2</span>
            <div>
              <strong>DEMO Arena</strong>
              <small>Plane A · Shadow 토너먼트</small>
            </div>
          </li>
          <li className={`sv2-step ${displayedCandidates.length > 0 ? 'active' : ''}`}>
            <span className="sv2-step-num">3</span>
            <div>
              <strong>Candidate</strong>
              <small>PromotionGuard 756일·원가격 심사</small>
            </div>
          </li>
          <li className="sv2-step">
            <span className="sv2-step-num">4</span>
            <div>
              <strong>KIS Paper Probation</strong>
              <small>Plane P · 소유자 Arm 필수 (별도 계약)</small>
            </div>
          </li>
          <li
            className="sv2-step locked"
            aria-disabled="true"
            data-testid="live-stage-locked"
          >
            <span className="sv2-step-num">
              <Lock size={13} aria-hidden="true" />
            </span>
            <div>
              <strong>Live 🔒 (영구 잠금)</strong>
              <small>영구 잠금 — 실거래(Plane L) 주문 코드 경로 부재</small>
            </div>
          </li>
        </ol>
      </Panel>

      {/* DEMO Shadow Arena 토너먼트 */}
      <Panel
        eyebrow="PLANE A · DEMO SHADOW ARENA"
        title="DEMO Shadow Arena 토너먼트 (최대 6개 게놈 동시 경쟁)"
        action={
          arenaSessions.length > 0 && (
            <label className="sv2-inline-select">
              <span>세션 기록</span>
              <select
                aria-label="Arena 세션 선택"
                value={activeArena?.id ?? ''}
                onChange={e => {
                  const found = arenaSessions.find(s => s.id === e.target.value) ?? null;
                  setActiveArena(found);
                }}
              >
                {arenaSessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {shortHash(s.id, 12)} · {ARENA_STATE_LABELS[s.state]} ({s.tapeCursor}/{s.totalBars})
                  </option>
                ))}
              </select>
            </label>
          )
        }
      >
        {isRiskHalted && (
          <p className="sv2-status-note warn" role="status" data-testid="arena-halt-block">
            <ShieldAlert size={15} aria-hidden="true" />
            전역 긴급정지 활성 중 — Shadow Arena 시작 및 테이프 진행이 차단되었습니다.
          </p>
        )}

        {(arenasError || genomesError) && (
          <div className="sv2-status-note warn sv2-error-row sv2-mb-sm" role="alert" data-testid="arena-fetch-error">
            <span>
              Shadow Arena 데이터 조회 실패: {[arenasError, genomesError].filter(Boolean).join(' · ')}
            </span>
            {onRetryCollections && (
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRetryCollections}>
                다시 시도
              </button>
            )}
          </div>
        )}

        <div className="sv2-form-grid-3">
          <label className="field">
            Arena 데이터셋
            <select
              aria-label="Arena 데이터셋"
              value={datasetId}
              onChange={e => setDatasetId(e.target.value as ResearchDatasetId)}
            >
              {datasets.length > 0 ? (
                datasets.map(ds => (
                  <option key={ds.id} value={ds.id}>
                    {ds.id} ({ds.tradingDays}일)
                  </option>
                ))
              ) : (
                <>
                  <option value="synthetic-regime-benchmark">synthetic-regime-benchmark</option>
                  <option value="observed-daily-local">observed-daily-local</option>
                </>
              )}
            </select>
          </label>
          <label className="field">
            재생 배속 모드
            <select
              aria-label="Arena 배속 모드"
              value={speedMode}
              onChange={e => setSpeedMode(e.target.value as ArenaSpeedMode)}
            >
              {(Object.keys(ARENA_SPEED_LABELS) as ArenaSpeedMode[]).map(k => (
                <option key={k} value={k}>
                  {ARENA_SPEED_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <div className="sv2-field-info">
            <span>참가 게놈 선택 ({selectedGenomeIds.length} / 6)</span>
            <p className="sv2-muted">동일 시장 테이프 · 전략별 독립 Shadow Book</p>
          </div>
        </div>

        <div className="sv2-genome-picker" role="group" aria-label="Arena 참가 게놈 선택">
          {genomes.slice(0, 12).map(g => {
            const checked = selectedGenomeIds.includes(g.genomeId);
            return (
              <label key={g.genomeId} className={`sv2-pick-chip ${checked ? 'checked' : ''}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleGenomeSelection(g.genomeId)}
                />
                <code>{shortHash(g.genomeId, 8)}</code>
                <span>{g.genome.signal.kind}</span>
              </label>
            );
          })}
        </div>

        <div className="sv2-action-bar">
          <button
            type="button"
            className="button primary sv2-btn"
            onClick={() => void handleStartArena()}
            disabled={isRiskHalted || arenaBusy || selectedGenomeIds.length === 0}
          >
            <Play size={14} aria-hidden="true" />
            {arenaBusy ? '아레나 처리 중...' : '아레나 시작'}
          </button>
          <button
            type="button"
            className="button secondary sv2-btn"
            onClick={() => void handleStepArena()}
            disabled={!canStep || arenaBusy}
          >
            <SkipForward size={14} aria-hidden="true" />
            다음 스텝 실행
          </button>
          <button
            type="button"
            className="button danger sv2-btn"
            onClick={() => void handleCancelArena()}
            disabled={!canCancelArena || arenaBusy}
          >
            <Square size={14} aria-hidden="true" />
            아레나 중단
          </button>
        </div>

        {arenaFeedback && (
          <p className="sv2-status-note info" role="status">
            {arenaFeedback}
          </p>
        )}

        {activeArena && (
          <div className="sv2-stack-sm sv2-mt-sm" data-testid="arena-leaderboard-section">
            <div className="sv2-chip-row">
              <strong>세션 <code>{shortHash(activeArena.id, 14)}</code></strong>
              <Badge tone={activeArena.state === 'completed' ? 'teal' : 'amber'}>
                {ARENA_STATE_LABELS[activeArena.state]}
              </Badge>
              <span className="number">
                진행 {activeArena.tapeCursor} / {activeArena.totalBars}봉 (rev.{activeArena.revision})
              </span>
              {activeArena.finalLedgerHash && (
                <span>
                  finalLedgerHash: <code data-testid="arena-final-hash">{activeArena.finalLedgerHash}</code>
                </span>
              )}
            </div>

            <div className="sv2-table-scroll">
              <table className="sv2-table">
                <caption>DEMO Shadow Arena 토너먼트 리더보드</caption>
                <thead>
                  <tr>
                    <th scope="col">순위</th>
                    <th scope="col">게놈 ID</th>
                    <th scope="col">패밀리</th>
                    <th scope="col">현재 자산 (원)</th>
                    <th scope="col">수익률</th>
                    <th scope="col">MDD</th>
                    <th scope="col">CVaR95</th>
                    <th scope="col">샤프</th>
                    <th scope="col">체결</th>
                    <th scope="col">총비용</th>
                    <th scope="col">종합점수</th>
                  </tr>
                </thead>
                <tbody>
                  {activeArena.standings.map(row => (
                    <tr key={row.genomeId}>
                      <td className="number">#{row.rank}</td>
                      <td><code>{shortHash(row.genomeId, 10)}</code></td>
                      <td>{FAMILY_LABELS[row.family]}</td>
                      <td className="number">{Math.round(row.currentEquity).toLocaleString()}</td>
                      <td className={`number ${row.totalReturnPct >= 0 ? 'up' : 'down'}`}>
                        {fmtSignedPct(row.totalReturnPct, 2)}
                      </td>
                      <td className="number">{fmtPctFromRatio(row.maxDrawdown, 2)}</td>
                      <td className="number">{fmtPctFromRatio(row.cvar95, 2)}</td>
                      <td className="number">{fmtNum(row.sharpe, 3)}</td>
                      <td className="number">{row.tradeCount}</td>
                      <td className="number">{Math.round(row.totalCost).toLocaleString()}</td>
                      <td className="number">{fmtNum(row.totalScore, 4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Panel>

      {/* PromotionGuard 승격 후보 판정 & 읽기 전용 호환 DTO */}
      <Panel
        eyebrow="PROMOTION GUARD"
        title="승격 후보(Candidate) 심사 · 호환 계약 DTO 확인"
        action={
          <Link className="button secondary sv2-btn-sm" to="/settings/trading">
            매매 설정(/settings/trading)으로 이동 <ArrowRight size={14} aria-hidden="true" />
          </Link>
        }
      >
        {isRiskHalted && (
          <p className="sv2-status-note warn" role="status" data-testid="promotion-halt-block">
            <ShieldAlert size={15} aria-hidden="true" />
            전역 긴급정지 활성 중 — 승격 후보 생성 및 판정이 Fail-Closed 차단되었습니다.
          </p>
        )}

        <div className="sv2-form-grid-2">
          <label className="field">
            완료된 연구 라운드 선택
            <select
              aria-label="승격 판정 대상 완료 라운드"
              value={candidateRunId}
              onChange={e => setCandidateRunId(e.target.value)}
              disabled={completedRuns.length === 0}
            >
              {completedRuns.length === 0 ? (
                <option value="">완료된 연구 라운드가 없습니다</option>
              ) : (
                completedRuns.map(r => (
                  <option key={r.id} value={r.id}>
                    {shortHash(r.id, 14)} · {r.datasetId} (seed:{r.seed})
                  </option>
                ))
              )}
            </select>
          </label>
          <div className="sv2-builder-submit">
            <button
              type="button"
              className="button primary sv2-btn"
              onClick={() => void handleEvaluateCandidate()}
              disabled={isRiskHalted || candidateBusy || !candidateRunId}
            >
              {candidateBusy ? 'PromotionGuard 판정 중...' : '승격 후보 판정 실행'}
            </button>
          </div>
        </div>

        {candidateFeedback && (
          <p className="sv2-status-note info" role="status">
            {candidateFeedback}
          </p>
        )}

        {runsError && (
          <div className="sv2-status-note warn sv2-error-row sv2-mt-sm" role="alert" data-testid="promotion-runs-error">
            <span>완료 라운드 목록 조회 실패: {runsError}</span>
            {onRetryCollections && (
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRetryCollections}>
                다시 시도
              </button>
            )}
          </div>
        )}

        {candidatesError ? (
          <div className="sv2-status-note warn sv2-error-row sv2-mt-sm" role="alert" data-testid="candidates-fetch-error">
            <span>승격 후보 목록 조회 실패: {candidatesError}</span>
            {onRetryCollections && (
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRetryCollections}>
                다시 시도
              </button>
            )}
          </div>
        ) : (candidatesLoading || !candidatesLoaded) && displayedCandidates.length === 0 ? (
          <p className="sv2-status-note info sv2-mt-sm" role="status" data-testid="candidates-loading-state">
            후보 판정 목록을 불러오는 중입니다…
          </p>
        ) : displayedCandidates.length === 0 ? (
          <div className="sv2-empty-inline sv2-mt-sm" data-testid="candidates-empty-state">
            <p>
              <strong>승격 후보 0건</strong> — 아직 승격 심사를 통과하거나 기록된 Candidate가 없습니다.
            </p>
            <p className="sv2-muted">
              완료된 연구 라운드를 선택해 PromotionGuard 심사를 실행하면 데이터셋 등급(756일 수정주가)·원가격 대조·누적 DSR·거래수·긴급정지 6대 관문 판정과 거부 사유 코드가 정직하게 기록됩니다.
            </p>
          </div>
        ) : (
          <div className="sv2-stack-sm sv2-mt-sm" data-testid="candidates-list">
            {displayedCandidates.map(cand => {
              const reasons = cand.reasons ?? [];
              const checks: Array<{ label: string; passed: boolean }> = STANDARD_PROMOTION_CHECKS.map(group => ({
                label: group.label,
                passed: !reasons.some(r => group.codes.includes(r)),
              }));

              // 기본 5항목에 매핑되지 않은 거부 사유 코드를 동적 실패 항목으로 추가(모순 제거)
              const unmappedReasons = reasons.filter(r => !MAPPED_PROMOTION_CODES.has(r));
              for (const code of unmappedReasons) {
                checks.push({
                  label: `기타 검증 사유 (${code})`,
                  passed: false,
                });
              }
              if (!cand.eligible && checks.every(chk => chk.passed)) {
                checks.push({
                  label: `기타 검증 사유 (${cand.primaryReason ?? 'UNKNOWN'})`,
                  passed: false,
                });
              }

              return (
                <article key={cand.id} className="sv2-candidate-card">
                  <div className="sv2-chip-row">
                    <strong><code>{shortHash(cand.id, 14)}</code></strong>
                    <Badge tone={cand.eligible ? 'teal' : 'amber'}>
                      {cand.eligible ? '승격 적격 (Candidate)' : '승격 거부'}
                    </Badge>
                    <Badge tone="neutral">권장 단계: {STAGE_LABELS[cand.recommendedStage]}</Badge>
                    {cand.primaryReason && (
                      <Badge tone="amber">주요 사유: {cand.primaryReason}</Badge>
                    )}
                  </div>
                  <p className="sv2-muted">
                    게놈 <code>{shortHash(cand.genomeId, 12)}</code> · 라운드 <code>{shortHash(cand.runId, 12)}</code> · 아티팩트 해시{' '}
                    <code>{shortHash(cand.artifactHash, 14)}</code>
                  </p>

                  {/* PromotionGuard 체크리스트 (시각·스크린리더 공용 명시적 통과/미충족 판정 텍스트 포함) */}
                  <ul className="sv2-checklist">
                    {checks.map(chk => (
                      <li key={chk.label} className={chk.passed ? 'ok' : 'fail'}>
                        {chk.passed ? (
                          <CheckCircle2 size={14} aria-hidden="true" />
                        ) : (
                          <XCircle size={14} aria-hidden="true" />
                        )}
                        <span className={`sv2-check-verdict ${chk.passed ? 'ok' : 'fail'}`}>
                          {chk.passed ? '통과' : '미충족'}
                        </span>
                        <span>{chk.label}</span>
                      </li>
                    ))}
                  </ul>

                  {/* 거부 사유 코드 전체 정직 표시 */}
                  {reasons.length > 0 && (
                    <div className="sv2-rejection-box">
                      <strong>거부 사유 코드 ({reasons.length}건):</strong>
                      <ul>
                        {reasons.map(code => (
                          <li key={code}>
                            <code>{code}</code> — {PROMOTION_REASON_LABELS[code] ?? code}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* 읽기 전용 호환 계약 DTO 미리보기 + /settings/trading 이동 링크 (주문 버튼 0건) */}
                  <details className="sv2-details">
                    <summary>
                      {cand.compatibleContractDto
                        ? '호환 계약 DTO 미리보기 (읽기 전용 · 주문 전송 없음)'
                        : '레거시 계약 호환 여부: research_only (읽기 전용)'}
                    </summary>
                    {cand.compatibleContractDto ? (
                      <div className="sv2-stack-xs">
                        <p className="sv2-muted">
                          이 미리보기는 읽기 전용입니다. 모의 실행 계약 작성·승인은 반드시{' '}
                          <Link className="text-link" to="/settings/trading">
                            매매 설정(/settings/trading)
                          </Link>
                          에서 소유자가 직접 수행해야 합니다.
                        </p>
                        <div className="sv2-code-scroll">
                          <pre className="sv2-code-block">
                            {canonicalizeJsonDisplay(cand.compatibleContractDto)}
                          </pre>
                        </div>
                      </div>
                    ) : (
                      <p className="sv2-muted">
                        신규 P1 알파·앙상블·다중 적응형 가드레일 게놈은 연구 전용(`research_only`)입니다.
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
  );
}
