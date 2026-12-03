/**
 * 전략 스튜디오 v2 ⑤ 검증 랩(Validation) 탭 컴포넌트.
 * - Purged Expanding Walk-Forward 폴드별 OOS 성과 표
 * - CPCV 진단 표 (`진단 전용` 명시 — 승격 기준 아님)
 * - PSR / DSR 민감도 비교 (`N_budget` vs `N_cumulative`)
 * - 인라인 SVG 블록 부트스트랩 분포 히스토그램
 * - 비용·슬리피지 스트레스 매트릭스 (`×0.5` / `×1` / `×2` / `×3`)
 */
import { useMemo, useState } from 'react';
import { Badge, Panel } from '../ui';
import type { ResearchGenomeRecord } from './research-api';
import {
  FAMILY_LABELS,
  SIGNAL_KIND_LABELS,
  computeBlockBootstrapHistogram,
  fmtNum,
  fmtPctFromRatio,
  fmtSignedPct,
  shortHash,
} from './research-helpers';
import { BootstrapHistogramSvg } from './ResearchCharts';

/** 검증 랩 탭 속성. */
export interface ValidationTabProps {
  genomes: ResearchGenomeRecord[];
  genomesError?: string;
  onRetryCollections?: () => void;
  selectedGenomeId: string | null;
  onSelectGenomeId: (genomeId: string) => void;
}

/** ⑤ 검증 랩 본문. */
export function ValidationTab({
  genomes,
  genomesError = '',
  onRetryCollections,
  selectedGenomeId,
  onSelectGenomeId,
}: ValidationTabProps) {
  const [histMode, setHistMode] = useState<'single' | 'paired'>('single');

  const effectiveGenomeId =
    selectedGenomeId && genomes.some(g => g.genomeId === selectedGenomeId)
      ? selectedGenomeId
      : (genomes.find(g => g.wfo !== null && g.latestMetrics !== null)?.genomeId ??
        genomes[0]?.genomeId ??
        '');

  const rec = genomes.find(g => g.genomeId === effectiveGenomeId) ?? null;
  const evalRes = rec?.latestMetrics ?? null;
  const wfo = rec?.wfo ?? null;
  const cpcv = rec?.cpcv ?? null;
  const stress = rec?.stress ?? null;
  const ablation = rec?.ablation ?? null;

  const histogram = useMemo(() => {
    if (!rec) return null;
    if (histMode === 'paired' && ablation) {
      return computeBlockBootstrapHistogram({
        returnsA: ablation.arms.E.simulation.dailyReturns,
        returnsB: ablation.arms.U.simulation.dailyReturns,
        seed: `${ablation.seed}::hist-paired`,
        bootstrapB: Math.max(60, ablation.bootstrapB),
        avgBlockLength: ablation.avgBlockLength,
      });
    }
    const returns =
      ablation?.arms.E.simulation.dailyReturns ??
      wfo?.combinedOosReturns ??
      [];
    if (returns.length < 5) return null;
    return computeBlockBootstrapHistogram({
      returnsA: returns,
      seed: `val-hist::${rec.genomeId}`,
      bootstrapB: ablation?.bootstrapB ?? 100,
      avgBlockLength: ablation?.avgBlockLength,
    });
  }, [rec, ablation, wfo, histMode]);

  return (
    <div className="sv2-stack">
      <Panel
        eyebrow="QUANTITATIVE VALIDATION LAB"
        title="과적합·통계·비용 강건성 검증 랩"
        action={
          <label className="sv2-inline-select">
            <span>검증 대상 게놈</span>
            <select
              aria-label="검증 대상 게놈"
              value={effectiveGenomeId}
              onChange={e => onSelectGenomeId(e.target.value)}
            >
              {genomes.map(g => (
                <option key={g.genomeId} value={g.genomeId}>
                  {shortHash(g.genomeId, 10)} · {g.genome.signal.kind} {g.wfo ? '(채점됨)' : '(미채점)'}
                </option>
              ))}
            </select>
          </label>
        }
      >
        {genomesError && (
          <div className="sv2-status-note warn sv2-error-row sv2-mb-sm" role="alert" data-testid="validation-genomes-error">
            <span>검증 대상 게놈 목록 조회 실패: {genomesError}</span>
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

        {rec && (
          <div className="sv2-chip-row sv2-mb-sm">
            <code>{rec.genomeId}</code>
            <Badge tone="teal">{FAMILY_LABELS[rec.family]}</Badge>
            <Badge tone="neutral">{SIGNAL_KIND_LABELS[rec.genome.signal.kind]}</Badge>
            {evalRes && (
              <Badge tone={evalRes.hardGatesPassed ? 'teal' : 'amber'}>
                Hard Gates: {evalRes.hardGatesPassed ? 'PASS' : `FAIL (${evalRes.gateFailures.join(', ')})`}
              </Badge>
            )}
          </div>
        )}

        {!evalRes && (
          <p className="sv2-status-note info" role="status">
            선택된 게놈은 아직 진화 라운드 채점이 실행되지 않았습니다. 진화 랩에서 라운드를 1회 실행하면 WFO·CPCV·이중 DSR·비용 스트레스 실측 데이터가 채워집니다.
          </p>
        )}

        {/* PSR / DSR 민감도 비교 (N_budget vs N_cumulative) */}
        {evalRes && (
          <section className="sv2-kpi-row-3 sv2-mb-md" aria-label="PSR 및 이중 DSR 민감도 비교">
            <div className="sv2-kpi-card">
              <span className="sv2-kpi-label">확률적 샤프 비율 (PSR)</span>
              <strong className="sv2-kpi-value number">{fmtPctFromRatio(evalRes.metrics.psr, 2)}</strong>
              <span className="sv2-kpi-sub">
                연율화 샤프 {fmtNum(evalRes.metrics.sharpe, 3)} · 왜도 {fmtNum(evalRes.metrics.skewness, 2)} · 첨도 {fmtNum(evalRes.metrics.kurtosis, 2)}
              </span>
            </div>
            <div className="sv2-kpi-card">
              <span className="sv2-kpi-label">DSR · 탐색 예산 기준 (N_budget = {evalRes.nBudget})</span>
              <strong className="sv2-kpi-value number">{fmtPctFromRatio(evalRes.metrics.dsrBudget, 2)}</strong>
              <span className="sv2-kpi-sub">
                기대 최대 샤프 E[max SR] = {fmtNum(evalRes.metrics.expectedMaxSharpeBudget, 3)}
              </span>
            </div>
            <div className="sv2-kpi-card">
              <span className="sv2-kpi-label">DSR · 누적 전체 시행 (N_cumulative = {evalRes.nCumulative})</span>
              <strong className="sv2-kpi-value number">{fmtPctFromRatio(evalRes.metrics.dsrCumulative, 2)}</strong>
              <span className="sv2-kpi-sub">
                기대 최대 샤프 E[max SR] = {fmtNum(evalRes.metrics.expectedMaxSharpeCumulative, 3)} · 분산 출처: {evalRes.trialsVarianceSource}
              </span>
            </div>
          </section>
        )}

        {/* Purged Expanding Walk-Forward 표 */}
        <div className="sv2-mb-md">
          <div className="sv2-section-head">
            <h3>Purged Expanding Walk-Forward 폴드별 OOS 성과</h3>
            {wfo && (
              <div className="sv2-chip-row">
                <Badge tone="teal">양수 폴드 비율 {fmtPctFromRatio(wfo.oosPositiveFoldRatio, 1)}</Badge>
                <Badge tone="neutral">평균 OOS {fmtSignedPct(wfo.meanOosReturnPct, 2)}</Badge>
                <Badge tone="neutral">중앙값 OOS {fmtSignedPct(wfo.medianOosReturnPct, 2)}</Badge>
              </div>
            )}
          </div>
          {!wfo || wfo.folds.length === 0 ? (
            <p className="sv2-muted">Walk-Forward OOS 폴드 실측 데이터가 아직 없습니다.</p>
          ) : (
            <div className="sv2-table-scroll">
              <table className="sv2-table">
                <caption>Purged Expanding Walk-Forward 폴드별 OOS 성과표</caption>
                <thead>
                  <tr>
                    <th scope="col">폴드</th>
                    <th scope="col">학습 구간 (Train)</th>
                    <th scope="col">검증 구간 (OOS Test)</th>
                    <th scope="col">OOS 수익률</th>
                    <th scope="col">OOS 샤프</th>
                    <th scope="col">OOS MDD</th>
                    <th scope="col">OOS CVaR95</th>
                    <th scope="col">체결 수</th>
                    <th scope="col">판정</th>
                  </tr>
                </thead>
                <tbody>
                  {wfo.folds.map(f => (
                    <tr key={f.fold.foldIndex}>
                      <td className="number">#{f.fold.foldIndex + 1}</td>
                      <td>{f.fold.trainStartDate} ~ {f.fold.trainEndDate}</td>
                      <td>{f.fold.testStartDate} ~ {f.fold.testEndDate}</td>
                      <td className={`number ${f.oosReturnPct >= 0 ? 'up' : 'down'}`}>
                        {fmtSignedPct(f.oosReturnPct, 2)}
                      </td>
                      <td className="number">{fmtNum(f.oosSharpe, 3)}</td>
                      <td className="number">{fmtPctFromRatio(f.oosMaxDrawdown, 2)}</td>
                      <td className="number">{fmtPctFromRatio(f.oosCvar95, 2)}</td>
                      <td className="number">{f.oosTrades}</td>
                      <td>
                        <Badge tone={f.positive ? 'teal' : 'amber'}>
                          {f.positive ? '양수' : '음수/0'}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 블록 부트스트랩 분포 히스토그램 + 비용 스트레스 매트릭스 */}
        <div className="sv2-grid-2 sv2-mb-md">
          <Panel
            eyebrow="BLOCK BOOTSTRAP DISTRIBUTION"
            title="블록 부트스트랩 분포 히스토그램"
            action={
              ablation && (
                <div className="sv2-seg" role="group" aria-label="히스토그램 분포 대상">
                  <button
                    type="button"
                    className={histMode === 'single' ? 'active' : ''}
                    onClick={() => setHistMode('single')}
                  >
                    전략 수익 분포
                  </button>
                  <button
                    type="button"
                    className={histMode === 'paired' ? 'active' : ''}
                    onClick={() => setHistMode('paired')}
                  >
                    E−U 차이 분포
                  </button>
                </div>
              )
            }
          >
            <p className="sv2-muted sv2-mb-xs" data-testid="client-bootstrap-disclaimer">
              <Badge tone="neutral">클라이언트 재표본 분포 (참고용 — 공식 승격 CI는 서버 Ablation 기준)</Badge>
            </p>
            {histogram ? (
              <BootstrapHistogramSvg
                histogram={histogram}
                title={
                  histMode === 'paired'
                    ? 'E−U 쌍체 블록 부트스트랩 수익률 차이(%p) 분포'
                    : 'Politis-Romano 블록 부트스트랩 누적 수익률(%) 분포'
                }
              />
            ) : (
              <p className="sv2-muted" role="status">
                블록 부트스트랩 분포를 계산할 수 없습니다 (유효한 실측 일간 수익률 표본 부족 또는 비유한 수치 포함).
              </p>
            )}
          </Panel>

          <Panel eyebrow="FRICTION STRESS MATRIX" title="비용·슬리피지 스트레스 매트릭스 (×0.5 / ×1 / ×2 / ×3)">
            {!stress ? (
              <p className="sv2-muted">비용 스트레스 실측 데이터가 아직 없습니다.</p>
            ) : (
              <div className="sv2-table-scroll">
                <table className="sv2-table">
                  <caption>마찰 배수별(×0.5 / ×1 / ×2 / ×3) 수익률·MDD·샤프 스트레스 매트릭스</caption>
                  <thead>
                    <tr>
                      <th scope="col">비용 배수</th>
                      <th scope="col">누적 수익률</th>
                      <th scope="col">최대 낙폭 (MDD)</th>
                      <th scope="col">샤프 비율</th>
                      <th scope="col">생존 판정</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><strong>×0.5 (완화 차단)</strong></td>
                      <td className="sv2-muted">미산출</td>
                      <td className="sv2-muted">미산출</td>
                      <td className="sv2-muted">미산출</td>
                      <td>
                        <Badge tone="neutral">FRICTION_RELAXED 차단 (×1부터 실측)</Badge>
                      </td>
                    </tr>
                    <tr>
                      <td><strong>×1 (KRX 기준 마찰)</strong></td>
                      <td className={`number ${stress.cost1xReturnPct >= 0 ? 'up' : 'down'}`}>
                        {fmtSignedPct(stress.cost1xReturnPct, 2)}
                      </td>
                      <td className="number">{fmtPctFromRatio(stress.cost1xMaxDrawdown, 2)}</td>
                      <td className="number">{fmtNum(stress.cost1xSharpe, 3)}</td>
                      <td><Badge tone="teal">기준선</Badge></td>
                    </tr>
                    <tr>
                      <td><strong>×2 (2배 스트레스)</strong></td>
                      <td className={`number ${stress.cost2xReturnPct >= 0 ? 'up' : 'down'}`}>
                        {fmtSignedPct(stress.cost2xReturnPct, 2)}
                      </td>
                      <td className="number">{fmtPctFromRatio(stress.cost2xMaxDrawdown, 2)}</td>
                      <td className="number">{fmtNum(stress.cost2xSharpe, 3)}</td>
                      <td>
                        <Badge tone={stress.survived2x ? 'teal' : 'amber'}>
                          {stress.survived2x ? '통과' : '탈락'}
                        </Badge>
                      </td>
                    </tr>
                    <tr>
                      <td><strong>×3 (3배 극한 스트레스)</strong></td>
                      <td className={`number ${stress.cost3xReturnPct >= 0 ? 'up' : 'down'}`}>
                        {fmtSignedPct(stress.cost3xReturnPct, 2)}
                      </td>
                      <td className="number">{fmtPctFromRatio(stress.cost3xMaxDrawdown, 2)}</td>
                      <td className="number">{fmtNum(stress.cost3xSharpe, 3)}</td>
                      <td>
                        <Badge tone={stress.survived3x ? 'teal' : 'amber'}>
                          {stress.survived3x ? '통과' : '탈락'}
                        </Badge>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        {/* CPCV 진단 표 (진단 전용 명시) */}
        <Panel
          eyebrow="COMBINATORIAL PURGED CV"
          title="CPCV 과적합 진단 표 (진단 전용 · 승격 판정 미사용)"
          action={<Badge tone="amber">진단 전용</Badge>}
        >
          {!cpcv || cpcv.status !== 'ok' ? (
            <p className="sv2-muted">
              CPCV 진단 데이터가 없거나 표본이 부족합니다({cpcv?.status ?? '미실행'}).
            </p>
          ) : (
            <>
              <dl className="sv2-dl-grid sv2-mb-sm">
                <div>
                  <dt>분할 설정 (N / k / 경로)</dt>
                  <dd className="number">
                    {cpcv.nGroups}그룹 중 {cpcv.kTestGroups}검증 · 총 {cpcv.totalPaths}경로 (Purge {cpcv.purgeBars} / Embargo {cpcv.embargoBars})
                  </dd>
                </div>
                <div>
                  <dt>평균 Train / OOS 샤프</dt>
                  <dd className="number">
                    {fmtNum(cpcv.meanTrainSharpe, 3)} / {fmtNum(cpcv.meanOosSharpe, 3)}
                  </dd>
                </div>
                <div>
                  <dt>OOS 샤프 ≤ 0 경로 비율</dt>
                  <dd className="number">{fmtPctFromRatio(cpcv.negativeOosPathRatio, 1)}</dd>
                </div>
              </dl>
              <div className="sv2-table-scroll">
                <table className="sv2-table">
                  <caption>CPCV 조합 경로별 과적합 진단 표 (진단 전용)</caption>
                  <thead>
                    <tr>
                      <th scope="col">경로</th>
                      <th scope="col">검증 그룹</th>
                      <th scope="col">Train 표본</th>
                      <th scope="col">OOS 표본</th>
                      <th scope="col">Purge / Embargo</th>
                      <th scope="col">Train 샤프</th>
                      <th scope="col">OOS 샤프</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cpcv.pathDetails.slice(0, 15).map((p, idx) => (
                      <tr key={idx}>
                        <td className="number">#{idx + 1}</td>
                        <td><code>[{p.testGroups.join(', ')}]</code></td>
                        <td className="number">{p.trainCount}</td>
                        <td className="number">{p.oosCount}</td>
                        <td className="number">{p.purgedCount} / {p.embargoedCount}</td>
                        <td className="number">{fmtNum(p.trainSharpe, 3)}</td>
                        <td className={`number ${p.oosSharpe > 0 ? 'up' : 'down'}`}>{fmtNum(p.oosSharpe, 3)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Panel>
      </Panel>
    </div>
  );
}
