/**
 * 전략 스튜디오 v2 ④ 가드레일 Ablation(Guardrails) 탭 컴포넌트.
 * - `GET /api/research/ablation/:genomeId` 실측 데이터로 U(무제한) vs H(수동 프리셋) vs E(자율 가드레일)
 *   3팔 비교표, 쌍체 블록 부트스트랩 95% CI, 인라인 SVG 자산곡선 겹침 차트,
 *   자율 발견 근거(실패 군집 배지 + LOO 기여도 막대 SVG + Progressive Disclosure `<details>`)를 표시한다.
 */
import { useEffect, useRef, useState } from 'react';
import { RefreshCw, Shield } from 'lucide-react';
import type { BootstrapCi } from '../../../shared/quant/types';
import { Badge, Panel } from '../ui';
import {
  ResearchApiError,
  fetchGenomeAblation,
  isAbortError,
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
  const [ablationData, setAblationData] = useState<ResearchAblationResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ code: string; message: string; missingCodes?: string[] } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // 게놈 전환 시 stale Ablation 응답 차단용 세대 카운터 및 최신 게놈 ID ref
  const requestGenRef = useRef(0);
  const activeGenomeIdRef = useRef(effectiveGenomeId);
  activeGenomeIdRef.current = effectiveGenomeId;

  useEffect(() => {
    const reqGen = ++requestGenRef.current;
    // 게놈 전환 즉시 이전 게놈의 Ablation 데이터를 비워 오표시를 원천 차단한다
    setAblationData(null);
    setErrorInfo(null);

    if (!effectiveGenomeId) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    void fetchGenomeAblation(effectiveGenomeId, controller.signal)
      .then(res => {
        if (
          controller.signal.aborted ||
          reqGen !== requestGenRef.current ||
          activeGenomeIdRef.current !== effectiveGenomeId ||
          res.genomeId !== effectiveGenomeId
        ) {
          return;
        }
        setAblationData(res);
        setLoading(false);
      })
      .catch(err => {
        if (
          controller.signal.aborted ||
          isAbortError(err) ||
          reqGen !== requestGenRef.current ||
          activeGenomeIdRef.current !== effectiveGenomeId
        ) {
          return;
        }
        setAblationData(null);
        if (err instanceof ResearchApiError) {
          const missing = Array.isArray(err.details.missingCodes)
            ? err.details.missingCodes.map(String)
            : undefined;
          setErrorInfo({ code: err.code, message: err.message, missingCodes: missing });
        } else {
          setErrorInfo({
            code: 'FETCH_ERROR',
            message: err instanceof Error ? err.message : 'Ablation 데이터를 불러오지 못했습니다.',
          });
        }
        setLoading(false);
      });
    return () => controller.abort();
  }, [effectiveGenomeId, reloadNonce]);

  const ablation =
    ablationData && ablationData.genomeId === effectiveGenomeId ? ablationData.ablation : null;
  const rules = selectedRecord?.genome.risk.rules ?? [];
  const guardrailEvidence =
    ablationData && ablationData.genomeId === effectiveGenomeId
      ? ablationData.guardrailEvidence
      : (selectedRecord?.guardrailEvidence ?? []);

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
              disabled={loading || !effectiveGenomeId}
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

        {loading && (
          <p className="sv2-status-note info" role="status">
            U / H / E 3팔 Paired Ablation 및 블록 부트스트랩 95% CI를 조회하는 중입니다...
          </p>
        )}

        {errorInfo && (
          <div className="sv2-status-note warn" role="status" data-testid="ablation-error">
            <strong>
              Ablation 조회 불가 (<code>{errorInfo.code}</code>)
            </strong>
            <p>{errorInfo.message}</p>
            {errorInfo.missingCodes && errorInfo.missingCodes.length > 0 && (
              <p className="sv2-muted">
                유니버스 미포함 종목: <code>{errorInfo.missingCodes.join(', ')}</code>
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
