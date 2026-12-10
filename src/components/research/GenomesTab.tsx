/**
 * 전략 스튜디오 v2 ③ 게놈 빌더(Genomes) 탭 컴포넌트.
 * - 게놈 카탈로그(패밀리·단계·무제한 필터, research_only vs legacy_compatible 배지)
 * - 인터랙티브 전략·리스크 게놈 빌더(20종 신호·5종 사이징·무제한 토글↔15종 적응형 가드레일 CRUD)
 * - 정규화 JSON 뷰어 + 2개 게놈 선택 Diff 비교 뷰어를 제공한다.
 */
import { useEffect, useMemo, useState } from 'react';
import { GitCompare, Plus, Save, Trash2 } from 'lucide-react';
import type {
  AdaptiveGuardrailRule,
  GuardrailKind,
  PromotionStage,
  RiskPolicyGenome,
  SignalSpec,
  SizingSpec,
  StrategyFamily,
  StrategyGenomeV1,
} from '../../../shared/quant/types';
import { StrategyAnalystVisualizer } from '../charts/StrategyAnalystVisualizer';
import { Badge, Panel } from '../ui';
import { saveResearchGenome, type ResearchGenomeRecord } from './research-api';
import {
  FAMILY_LABELS,
  GUARDRAIL_CATALOG,
  SIGNAL_KIND_LABELS,
  SIGNALS_BY_FAMILY,
  SIZING_KIND_LABELS,
  STAGE_LABELS,
  buildDefaultSignal,
  buildDefaultSizing,
  canonicalizeJsonDisplay,
  checkGenomeLegacyCompatibility,
  diffGenomes,
  fmtNum,
  formatGuardrailParams,
  getGuardrailMeta,
  shortHash,
} from './research-helpers';

/** 게놈 빌더 탭 속성. */
export interface GenomesTabProps {
  genomes: ResearchGenomeRecord[];
  genomesError?: string;
  onRetryCollections?: () => void;
  onGenomeSaved: (saved: ResearchGenomeRecord) => Promise<void> | void;
  onInspectGenome: (tab: 'guardrails' | 'validation', genomeId: string) => void;
}

const DEFAULT_CODES = ['900001', '900002', '900003'];

/** ③ 게놈 빌더 본문. */
export function GenomesTab({
  genomes,
  genomesError = '',
  onRetryCollections,
  onGenomeSaved,
  onInspectGenome,
}: GenomesTabProps) {
  // 카탈로그 필터
  const [familyFilter, setFamilyFilter] = useState<'all' | StrategyFamily>('all');
  const [stageFilter, setStageFilter] = useState<'all' | PromotionStage>('all');
  const [policyFilter, setPolicyFilter] = useState<'all' | 'unconstrained' | 'guarded'>('all');
  const [selectedId, setSelectedId] = useState<string>(genomes[0]?.genomeId ?? '');

  // Diff 비교 대상 A / B
  const [diffLeftId, setDiffLeftId] = useState<string>(genomes[0]?.genomeId ?? '');
  const [diffRightId, setDiffRightId] = useState<string>(genomes[1]?.genomeId ?? genomes[0]?.genomeId ?? '');

  // 빌더 상태
  const [family, setFamily] = useState<StrategyFamily>('single_rule');
  const [signal, setSignal] = useState<SignalSpec>(() => buildDefaultSignal('ma_crossover', DEFAULT_CODES));
  const [codesText, setCodesText] = useState('900001, 900002, 900003');
  const [safeAssetText, setSafeAssetText] = useState('');
  const [timing, setTiming] = useState<'next_open' | 'intraday_breakout' | 'next_close'>('next_open');
  const [sizing, setSizing] = useState<SizingSpec>(() => buildDefaultSizing('vol_target'));
  const [unconstrained, setUnconstrained] = useState(true);
  const [rules, setRules] = useState<AdaptiveGuardrailRule[]>([]);
  const [newGuardrailKind, setNewGuardrailKind] = useState<GuardrailKind>('stop_pct');
  const [notes, setNotes] = useState('전략 스튜디오 v2 빌더에서 생성');
  const [saving, setSaving] = useState(false);
  const [builderFeedback, setBuilderFeedback] = useState('');

  useEffect(() => {
    if (genomes.length === 0) return;
    if (!selectedId || !genomes.some(g => g.genomeId === selectedId)) {
      setSelectedId(genomes[0].genomeId);
    }
    if (!diffLeftId || !genomes.some(g => g.genomeId === diffLeftId)) {
      setDiffLeftId(genomes[0].genomeId);
    }
    if (!diffRightId || !genomes.some(g => g.genomeId === diffRightId)) {
      setDiffRightId(genomes[1]?.genomeId ?? genomes[0].genomeId);
    }
  }, [genomes, selectedId, diffLeftId, diffRightId]);

  const filteredGenomes = useMemo(() => {
    return genomes.filter(g => {
      if (familyFilter !== 'all' && g.family !== familyFilter) return false;
      if (stageFilter !== 'all' && g.stage !== stageFilter) return false;
      if (policyFilter === 'unconstrained' && !g.unconstrained) return false;
      if (policyFilter === 'guarded' && g.unconstrained) return false;
      return true;
    });
  }, [genomes, familyFilter, stageFilter, policyFilter]);

  const selectedRecord = genomes.find(g => g.genomeId === selectedId) ?? genomes[0] ?? null;
  const diffLeft = genomes.find(g => g.genomeId === diffLeftId)?.genome ?? null;
  const diffRight = genomes.find(g => g.genomeId === diffRightId)?.genome ?? null;
  const diffRows = useMemo(
    () => (diffLeft && diffRight ? diffGenomes(diffLeft, diffRight) : []),
    [diffLeft, diffRight],
  );

  const builderRisk = useMemo<RiskPolicyGenome>(
    () => ({
      unconstrained,
      rules: unconstrained ? [] : rules,
    }),
    [unconstrained, rules],
  );

  const builderPreview = useMemo<{ signal: SignalSpec; warning?: string }>(() => {
    if (family !== 'portfolio_allocation' || !('assets' in signal)) {
      return { signal };
    }
    const rawCodes = codesText
      .split(/[,\s]+/)
      .map(s => s.trim().toUpperCase())
      .filter(Boolean);
    const validCodes = rawCodes.filter(c => /^[0-9A-Z]{6}$/.test(c));
    const uniqueCodes = [...new Set(validCodes)];
    const cleanSafe = safeAssetText.trim().toUpperCase();
    const validSafe =
      cleanSafe && /^[0-9A-Z]{6}$/.test(cleanSafe) && !uniqueCodes.includes(cleanSafe)
        ? cleanSafe
        : null;

    if (uniqueCodes.length < 2 || uniqueCodes.length > 6 || validCodes.length !== rawCodes.length) {
      return {
        signal: {
          ...signal,
          assets: DEFAULT_CODES,
          safeAsset: validSafe,
        },
        warning: '바스켓은 중복 없는 6자리 종목코드 2~6개가 필요합니다.',
      };
    }
    return {
      signal: {
        ...signal,
        assets: uniqueCodes,
        safeAsset: validSafe,
      },
    };
  }, [family, signal, codesText, safeAssetText]);

  function parsedCodes(): string[] {
    return codesText
      .split(/[,\s]+/)
      .map(s => s.trim().toUpperCase())
      .filter(Boolean);
  }

  function handleFamilyChange(nextFamily: StrategyFamily) {
    setFamily(nextFamily);
    const defaultKind = SIGNALS_BY_FAMILY[nextFamily][0];
    const codes = parsedCodes();
    const nextSignal = buildDefaultSignal(defaultKind, codes);
    setSignal(nextSignal);
    setTiming(defaultKind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open');
    setBuilderFeedback('');
  }

  function handleSignalKindChange(kind: SignalSpec['kind']) {
    const nextSignal = buildDefaultSignal(kind, parsedCodes());
    setSignal(nextSignal);
    setTiming(kind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open');
    setBuilderFeedback('');
  }

  function updateSignalField(key: string, value: number | string | boolean | null) {
    setSignal(prev => ({ ...prev, [key]: value }) as SignalSpec);
  }

  function updateSizingField(key: string, value: number) {
    setSizing(prev => ({ ...prev, [key]: value }) as SizingSpec);
  }

  function handleAddGuardrail() {
    if (rules.length >= 8) {
      setBuilderFeedback('적응형 가드레일은 최대 8개까지 추가할 수 있습니다.');
      return;
    }
    const meta = getGuardrailMeta(newGuardrailKind);
    setUnconstrained(false);
    setRules(prev => [
      ...prev,
      {
        kind: meta.kind,
        params: { ...meta.defaultParams },
        provenance: { origin: 'manual_preset', failureClusterId: meta.clusterHint },
      },
    ]);
    setBuilderFeedback('');
  }

  function handleRemoveGuardrail(index: number) {
    setRules(prev => prev.filter((_, i) => i !== index));
  }

  function handleGuardrailParamChange(index: number, key: string, value: number | boolean) {
    setRules(prev =>
      prev.map((rule, i) =>
        i === index ? { ...rule, params: { ...rule.params, [key]: value } } : rule,
      ),
    );
  }

  /** 기존 게놈을 빌더 편집기로 불러온다. */
  function loadIntoBuilder(rec: ResearchGenomeRecord) {
    setFamily(rec.family);
    setSignal(structuredClone(rec.genome.signal));
    setCodesText(rec.genome.universe.codes.join(', '));
    setSafeAssetText(rec.genome.universe.safeAsset ?? '');
    setTiming(rec.genome.execution.timing);
    setSizing(structuredClone(rec.genome.sizing));
    setUnconstrained(rec.genome.risk.unconstrained);
    setRules(structuredClone(rec.genome.risk.rules));
    setNotes(rec.genome.provenance.notes ?? '');
    setBuilderFeedback(`게놈 ${shortHash(rec.genomeId, 10)} 설정을 빌더에 불러왔습니다.`);
  }

  /** 빌더 상태를 StrategyGenomeV1 초안으로 조립해 저장한다 (`POST /api/research/genomes`). */
  async function handleSaveGenome() {
    const codes = parsedCodes();
    if (codes.length === 0 || codes.some(c => !/^[0-9A-Z]{6}$/.test(c))) {
      setBuilderFeedback('유니버스 종목코드는 6자리 영숫자(예: 900001)를 쉼표로 구분해 입력하세요.');
      return;
    }
    const cleanSafe = safeAssetText.trim().toUpperCase();
    if (cleanSafe && !/^[0-9A-Z]{6}$/.test(cleanSafe)) {
      setBuilderFeedback('안전자산 코드는 6자리 영숫자이거나 비워야 합니다.');
      return;
    }

    let finalSignal: SignalSpec = structuredClone(signal);
    if (family === 'portfolio_allocation' && 'assets' in finalSignal) {
      if (codes.length < 2 || codes.length > 6) {
        setBuilderFeedback('다종목 자산배분 패밀리는 2~6개의 종목코드가 필요합니다.');
        return;
      }
      finalSignal = {
        ...finalSignal,
        assets: codes,
        safeAsset: cleanSafe || null,
      };
    }

    const effectiveTiming =
      finalSignal.kind === 'volatility_breakout'
        ? 'intraday_breakout'
        : timing === 'intraday_breakout'
          ? 'next_open'
          : timing;

    const draft: Omit<StrategyGenomeV1, 'id'> = {
      schemaVersion: 'strategy-genome/1',
      parentId: null,
      family,
      signal: finalSignal,
      universe: {
        codes,
        ...(cleanSafe ? { safeAsset: cleanSafe } : {}),
      },
      execution: {
        timing: effectiveTiming,
        ...('rebalanceDays' in finalSignal ? { rebalanceDays: finalSignal.rebalanceDays } : {}),
      },
      sizing: structuredClone(sizing),
      risk: {
        unconstrained,
        rules: unconstrained ? [] : structuredClone(rules),
      },
      parents: [],
      provenance: {
        origin: 'studio_v2_builder',
        notes: notes.trim() || '전략 스튜디오 v2 빌더 생성',
        tags: ['studio-v2', family, unconstrained ? 'unconstrained' : 'guarded'],
      },
    };

    setSaving(true);
    setBuilderFeedback('');
    try {
      const res = await saveResearchGenome({ genome: draft });
      await onGenomeSaved(res.genome);
      setSelectedId(res.genome.genomeId);
      setDiffRightId(res.genome.genomeId);
      setBuilderFeedback(`게놈 저장 완료: ${res.genome.genomeId}`);
    } catch (err) {
      setBuilderFeedback(err instanceof Error ? err.message : '게놈 저장에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  /** 현재 신호의 편집 가능 숫자/불리언 파라미터 필드 목록을 렌더링한다. */
  function renderSignalParamInputs() {
    if (signal.kind === 'ensemble') {
      return (
        <div className="sv2-form-grid-3">
          <label className="field">
            합산 진입 임계값 (0.05~1)
            <input
              type="number"
              step="0.05"
              min="0.05"
              max="1"
              value={signal.threshold}
              onChange={e => updateSignalField('threshold', Number(e.target.value))}
            />
          </label>
          <div className="sv2-field-info">
            <span>구성원 ({signal.members.length}개)</span>
            <p className="sv2-muted">
              {signal.members.map(m => `${m.signal.kind}(${(m.weight * 100).toFixed(0)}%)`).join(' + ')}
            </p>
          </div>
        </div>
      );
    }

    const entries = Object.entries(signal).filter(
      ([k]) => k !== 'kind' && k !== 'assets' && k !== 'safeAsset',
    );
    return (
      <div className="sv2-form-grid-3">
        {entries.map(([key, val]) => {
          if (key === 'maType') {
            return (
              <label key={key} className="field">
                이동평균 방식
                <select
                  value={String(val)}
                  onChange={e => updateSignalField(key, e.target.value)}
                >
                  <option value="ema">EMA</option>
                  <option value="sma">SMA</option>
                </select>
              </label>
            );
          }
          if (typeof val === 'boolean') {
            return (
              <label key={key} className="sv2-check-field">
                <input
                  type="checkbox"
                  checked={val}
                  onChange={e => updateSignalField(key, e.target.checked)}
                />
                <span>{key}</span>
              </label>
            );
          }
          return (
            <label key={key} className="field">
              {key}
              <input
                type="number"
                step="any"
                value={val === null || val === undefined ? '' : Number(val)}
                onChange={e => {
                  if (key === 'regimePeriod' && e.target.value === '') {
                    updateSignalField(key, null);
                    return;
                  }
                  const num = Number(e.target.value);
                  if (Number.isFinite(num)) updateSignalField(key, num);
                }}
              />
            </label>
          );
        })}
      </div>
    );
  }

  return (
    <div className="sv2-stack">
      {/* 상단: 게놈 카탈로그 */}
      <Panel
        eyebrow="GENOME CATALOG"
        title={`게놈 카탈로그 (${filteredGenomes.length} / ${genomes.length}건)`}
        action={
          <div className="sv2-filter-row">
            <select
              aria-label="패밀리 필터"
              value={familyFilter}
              onChange={e => setFamilyFilter(e.target.value as 'all' | StrategyFamily)}
            >
              <option value="all">전체 패밀리</option>
              {(Object.keys(FAMILY_LABELS) as StrategyFamily[]).map(k => (
                <option key={k} value={k}>
                  {FAMILY_LABELS[k]}
                </option>
              ))}
            </select>
            <select
              aria-label="단계 필터"
              value={stageFilter}
              onChange={e => setStageFilter(e.target.value as 'all' | PromotionStage)}
            >
              <option value="all">전체 단계</option>
              {(Object.keys(STAGE_LABELS) as PromotionStage[]).map(k => (
                <option key={k} value={k}>
                  {STAGE_LABELS[k]}
                </option>
              ))}
            </select>
            <select
              aria-label="가드레일 정책 필터"
              value={policyFilter}
              onChange={e => setPolicyFilter(e.target.value as 'all' | 'unconstrained' | 'guarded')}
            >
              <option value="all">전체 정책</option>
              <option value="unconstrained">무제한(unconstrained)</option>
              <option value="guarded">적응형 가드레일 적용</option>
            </select>
          </div>
        }
      >
        {genomesError ? (
          <div className="sv2-status-note warn sv2-error-row sv2-mb-sm" role="alert" data-testid="genomes-fetch-error">
            <span>게놈 카탈로그 조회 실패: {genomesError}</span>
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
        ) : (
          <div className="sv2-table-scroll">
            <table className="sv2-table">
            <caption>등록된 전략·리스크 게놈 카탈로그</caption>
            <thead>
              <tr>
                <th scope="col">게놈 ID</th>
                <th scope="col">패밀리 · 신호</th>
                <th scope="col">호환성</th>
                <th scope="col">리스크 정책</th>
                <th scope="col">점수</th>
                <th scope="col">작업</th>
              </tr>
            </thead>
            <tbody>
              {filteredGenomes.map(rec => {
                const compat = checkGenomeLegacyCompatibility(rec.genome);
                const isSelected = rec.genomeId === selectedId;
                return (
                  <tr key={rec.genomeId} className={isSelected ? 'sv2-row-selected' : ''}>
                    <td>
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => setSelectedId(rec.genomeId)}
                      >
                        <code>{shortHash(rec.genomeId, 12)}</code>
                      </button>
                    </td>
                    <td>
                      <strong>{SIGNAL_KIND_LABELS[rec.genome.signal.kind]}</strong>
                      <span className="cell-small">{FAMILY_LABELS[rec.family]} · {rec.stage}</span>
                    </td>
                    <td>
                      <Badge tone={compat.compatible ? 'teal' : 'neutral'}>{compat.label}</Badge>
                    </td>
                    <td>
                      <Badge tone={rec.unconstrained ? 'amber' : 'teal'}>
                        {rec.unconstrained ? 'unconstrained' : `가드레일 ${rec.genome.risk.rules.length}종`}
                      </Badge>
                    </td>
                    <td className="number">{fmtNum(rec.latestMetrics?.totalScore, 4)}</td>
                    <td>
                      <div className="sv2-inline-actions">
                        <button
                          type="button"
                          className="button secondary sv2-btn-sm"
                          onClick={() => loadIntoBuilder(rec)}
                        >
                          빌더로 복사
                        </button>
                        <button
                          type="button"
                          className="button secondary sv2-btn-sm"
                          onClick={() => onInspectGenome('guardrails', rec.genomeId)}
                        >
                          Ablation
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredGenomes.length === 0 && (
                <tr>
                  <td colSpan={6} className="sv2-muted">
                    조건에 일치하는 게놈이 없습니다.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        )}
      </Panel>

      {/* 중단: 인터랙티브 전략·리스크 게놈 빌더 */}
      <Panel eyebrow="INTERACTIVE GENOME BUILDER" title="전략·리스크 게놈 빌더 (20종 신호 · 5종 사이징 · 15종 가드레일)">
        <div className="sv2-form-grid-3">
          <label className="field">
            게놈 패밀리
            <select
              aria-label="게놈 패밀리"
              value={family}
              onChange={e => handleFamilyChange(e.target.value as StrategyFamily)}
            >
              {(Object.keys(FAMILY_LABELS) as StrategyFamily[]).map(k => (
                <option key={k} value={k}>
                  {FAMILY_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            게놈 신호 유형
            <select
              aria-label="게놈 신호 유형"
              value={signal.kind}
              onChange={e => handleSignalKindChange(e.target.value as SignalSpec['kind'])}
            >
              {SIGNALS_BY_FAMILY[family].map(kind => (
                <option key={kind} value={kind}>
                  {SIGNAL_KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            체결 타이밍
            <select
              aria-label="체결 타이밍"
              value={signal.kind === 'volatility_breakout' ? 'intraday_breakout' : timing}
              disabled={signal.kind === 'volatility_breakout'}
              onChange={e => setTiming(e.target.value as 'next_open' | 'intraday_breakout' | 'next_close')}
            >
              <option value="next_open">익일 시가 (next_open)</option>
              <option value="next_close">익일 종가 (next_close)</option>
              {signal.kind === 'volatility_breakout' && (
                <option value="intraday_breakout">장중 돌파 (intraday_breakout)</option>
              )}
            </select>
          </label>
        </div>

        {renderSignalParamInputs()}

        <div className="sv2-form-grid-3">
          <label className="field">
            유니버스 종목코드 (쉼표 구분)
            <input
              aria-label="유니버스 종목코드"
              type="text"
              value={codesText}
              onChange={e => setCodesText(e.target.value)}
            />
          </label>
          <label className="field">
            대피 안전자산 (선택)
            <input
              aria-label="대피 안전자산"
              type="text"
              value={safeAssetText}
              onChange={e => setSafeAssetText(e.target.value)}
              placeholder="비우면 현금 보유"
            />
          </label>
          <label className="field">
            포지션 사이징 (5종)
            <select
              aria-label="포지션 사이징"
              value={sizing.kind}
              onChange={e => setSizing(buildDefaultSizing(e.target.value as SizingSpec['kind']))}
            >
              {(Object.keys(SIZING_KIND_LABELS) as SizingSpec['kind'][]).map(k => (
                <option key={k} value={k}>
                  {SIZING_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* 사이징 세부 파라미터 */}
        <div className="sv2-form-grid-4">
          {Object.entries(sizing)
            .filter(([k]) => k !== 'kind')
            .map(([key, val]) => (
              <label key={key} className="field">
                사이징 · {key}
                <input
                  type="number"
                  step="any"
                  value={Number(val)}
                  onChange={e => {
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) updateSizingField(key, num);
                  }}
                />
              </label>
            ))}
        </div>

        {/* 무제한 탐색 토글 ↔ 15종 적응형 가드레일 CRUD */}
        <div className="sv2-guardrail-builder">
          <div className="sv2-guardrail-builder-head">
            <label className="sv2-check-field">
              <input
                type="checkbox"
                aria-label="무제한 탐색(unconstrained) 모드"
                checked={unconstrained}
                onChange={e => setUnconstrained(e.target.checked)}
              />
              <strong>무제한 탐색 (unconstrained: true · Plane R A군 선택 리스크 전면 해제)</strong>
            </label>
            <div className="sv2-inline-actions">
              <select
                aria-label="추가할 적응형 가드레일"
                value={newGuardrailKind}
                onChange={e => setNewGuardrailKind(e.target.value as GuardrailKind)}
              >
                {GUARDRAIL_CATALOG.map(g => (
                  <option key={g.kind} value={g.kind}>
                    {g.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={handleAddGuardrail}
              >
                <Plus size={14} aria-hidden="true" />
                가드레일 추가
              </button>
            </div>
          </div>

          {unconstrained ? (
            <p className="sv2-muted">
              현재 무제한(U) 탐색 모드입니다. 가드레일을 추가하거나 위 체크를 해제하면 15종 적응형 리스크 규칙을 직접 조합할 수 있습니다.
            </p>
          ) : rules.length === 0 ? (
            <p className="sv2-muted">
              적응형 가드레일이 0개입니다. 위 선택 상자에서 15종 중 원하는 가드레일을 추가하세요.
            </p>
          ) : (
            <ul className="sv2-rule-editor-list">
              {rules.map((rule, idx) => {
                const meta = getGuardrailMeta(rule.kind);
                return (
                  <li key={`${rule.kind}-${idx}`} className="sv2-rule-editor-row">
                    <div className="sv2-rule-editor-title">
                      <strong>{meta.label}</strong>
                      <Badge tone="neutral">{meta.clusterHint}</Badge>
                      <button
                        type="button"
                        className="button quiet sv2-btn-sm"
                        aria-label={`${rule.kind} 가드레일 삭제`}
                        onClick={() => handleRemoveGuardrail(idx)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        삭제
                      </button>
                    </div>
                    <div className="sv2-form-grid-3">
                      {meta.fields.map(field => {
                        const rawVal = rule.params[field.key];
                        if (field.type === 'boolean') {
                          return (
                            <label key={field.key} className="sv2-check-field">
                              <input
                                type="checkbox"
                                checked={Boolean(rawVal)}
                                onChange={e => handleGuardrailParamChange(idx, field.key, e.target.checked)}
                              />
                              <span>{field.label}</span>
                            </label>
                          );
                        }
                        return (
                          <label key={field.key} className="field">
                            {field.label}
                            <input
                              type="number"
                              min={field.min}
                              max={field.max}
                              step={field.step}
                              value={Number(rawVal ?? meta.defaultParams[field.key])}
                              onChange={e => {
                                const parsed = field.integer
                                  ? Math.round(Number(e.target.value))
                                  : Number(e.target.value);
                                if (Number.isFinite(parsed)) {
                                  handleGuardrailParamChange(idx, field.key, parsed);
                                }
                              }}
                            />
                          </label>
                        );
                      })}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="sv2-form-grid-2 sv2-mt-sm">
          <label className="field">
            게놈 메모 (provenance.notes)
            <input
              aria-label="게놈 메모"
              type="text"
              value={notes}
              onChange={e => setNotes(e.target.value)}
            />
          </label>
          <div className="sv2-builder-submit">
            <button
              type="button"
              className="button primary sv2-btn"
              onClick={() => void handleSaveGenome()}
              disabled={saving}
            >
              <Save size={14} aria-hidden="true" />
              {saving ? '검증·저장 중...' : '게놈 저장'}
            </button>
          </div>
        </div>

        {builderFeedback && (
          <p className="sv2-status-note info" role="status">
            {builderFeedback}
          </p>
        )}

        <StrategyAnalystVisualizer
          signal={builderPreview.signal}
          sizing={sizing}
          risk={builderRisk}
          preferredCode={parsedCodes()[0]}
          paramWarning={builderPreview.warning}
          dataTestId="genome-builder-visualizer"
        />
      </Panel>

      {selectedRecord && (
        <Panel
          eyebrow="GENOME ANALYST PREVIEW"
          title={`선택 게놈 원리 도해 · ${SIGNAL_KIND_LABELS[selectedRecord.genome.signal.kind]} (${shortHash(selectedRecord.genomeId, 10)})`}
        >
          <StrategyAnalystVisualizer
            signal={selectedRecord.genome.signal}
            sizing={selectedRecord.genome.sizing}
            risk={selectedRecord.genome.risk}
            preferredCode={selectedRecord.genome.universe.codes[0]}
            dataTestId="genome-selected-visualizer"
          />
        </Panel>
      )}

      {/* 하단: 정규화 JSON 뷰어 + 2개 게놈 Diff 비교 */}
      <div className="sv2-grid-2">
        <Panel eyebrow="CANONICAL JSON" title="정규화 게놈 JSON 뷰어">
          {!selectedRecord ? (
            <p className="sv2-muted">선택된 게놈이 없습니다.</p>
          ) : (
            <>
              <div className="sv2-chip-row sv2-mb-xs">
                <code>{selectedRecord.genomeId}</code>
                <Badge tone="teal">{FAMILY_LABELS[selectedRecord.family]}</Badge>
                <Badge tone="neutral">
                  {selectedRecord.unconstrained
                    ? 'unconstrained'
                    : selectedRecord.genome.risk.rules.map(r => `${r.kind}(${formatGuardrailParams(r)})`).join(' · ')}
                </Badge>
              </div>
              <div className="sv2-code-scroll">
                <pre className="sv2-code-block">{canonicalizeJsonDisplay(selectedRecord.genome)}</pre>
              </div>
            </>
          )}
        </Panel>

        <Panel
          eyebrow="GENOME DIFF"
          title="2개 게놈 구조 Diff 비교"
          action={<GitCompare size={16} aria-hidden="true" />}
        >
          <div className="sv2-form-grid-2">
            <label className="field">
              기준 게놈 A
              <select
                aria-label="비교 기준 게놈 A"
                value={diffLeftId}
                onChange={e => setDiffLeftId(e.target.value)}
              >
                {genomes.map(g => (
                  <option key={g.genomeId} value={g.genomeId}>
                    {shortHash(g.genomeId, 10)} · {g.genome.signal.kind}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              비교 게놈 B
              <select
                aria-label="비교 대상 게놈 B"
                value={diffRightId}
                onChange={e => setDiffRightId(e.target.value)}
              >
                {genomes.map(g => (
                  <option key={g.genomeId} value={g.genomeId}>
                    {shortHash(g.genomeId, 10)} · {g.genome.signal.kind}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {diffRows.length === 0 ? (
            <p className="sv2-muted">선택한 두 게놈의 전략·사이징·리스크 구성이 동일합니다.</p>
          ) : (
            <div className="sv2-table-scroll">
              <table className="sv2-table">
                <caption>선택 게놈 A/B 필드 차이 비교</caption>
                <thead>
                  <tr>
                    <th scope="col">경로</th>
                    <th scope="col">유형</th>
                    <th scope="col">게놈 A</th>
                    <th scope="col">게놈 B</th>
                  </tr>
                </thead>
                <tbody>
                  {diffRows.map(row => (
                    <tr key={row.path}>
                      <td><code>{row.path}</code></td>
                      <td>
                        <Badge tone={row.kind === 'added' ? 'teal' : row.kind === 'removed' ? 'amber' : 'neutral'}>
                          {row.kind}
                        </Badge>
                      </td>
                      <td><code>{row.left}</code></td>
                      <td><code>{row.right}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
