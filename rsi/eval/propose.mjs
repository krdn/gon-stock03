#!/usr/bin/env node
/**
 * gon-stock03 RSI `patch-json` 변이 제안기 (`rsi/eval/propose.mjs`).
 *
 * 동작 프로토콜 (`gon-orca-bots` `src/rsi-exec.mjs` `createPatchJsonAdapter` 100% 호환):
 * - 입력(`stdin`): `{ v: 1, iteration, baselineTrainScore, lowestComponents, history, instructions, files: [{ path, sha256, utf8 }] }`
 * - 출력(`stdout`):
 *   - 단일 가설 제안: `{ kind: "patch", hypothesis, edits: [{ path: "rsi/candidate.json", beforeSha256, utf8 }] }`
 *   - 모든 가설 소진 시: `{ kind: "stop", hypothesis: null }`
 * - 진화 3축 (1회 1가설, 무상태 결정론, 중복 가설·무변화 자동 회피):
 *   1. 무제한(`unconstrained: true`) → 적응형 리스크 가드레일 발견(`vol_target`, `trailing_chandelier`,
 *      `stop_atr`, `drawdown_throttle`, `regime_block`, `max_weight`, `loss_streak_cooldown`,
 *      `liquidity_cap`, `gap_block`, `provenance.origin: 'induced'`)
 *   2. 포지션 사이징 진화(`all_in` → `vol_target` / `atr_risk` / `fixed_fraction`)
 *   3. 동결 시드 카탈로그(`rsi/seeds/*.json`) 기반 전략 패밀리 탐색 및 파라미터 미세 조정
 */

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeGenomeId, validateStrategyGenome } from '../../shared/quant/genome.ts';
import seedDonchian from '../seeds/seed-donchian.json' with { type: 'json' };
import seedEnsemble from '../seeds/seed-ensemble.json' with { type: 'json' };
import seedIbs from '../seeds/seed-ibs.json' with { type: 'json' };
import seedRsi2 from '../seeds/seed-rsi2.json' with { type: 'json' };
import seedTsMomentum from '../seeds/seed-ts-momentum.json' with { type: 'json' };
import seedUnconstrainedBaseline from '../seeds/seed-unconstrained-baseline.json' with { type: 'json' };
import seedZscore from '../seeds/seed-zscore.json' with { type: 'json' };

/** 변이 허용 단일 타깃 경로 */
export const TARGET_CANDIDATE_PATH = 'rsi/candidate.json';

/** 가드레일 간결성 유지 상한 (StrategyGenomeV1 최대 8개 이내에서 보수적으로 4개 상한 적용) */
const MAX_PROPOSED_GUARDRAILS = 4;

/** 동결 시드 카탈로그 */
export const FROZEN_SEED_CATALOG = Object.freeze([
  { tag: 'seed-ts-momentum', label: '시계열 모멘텀(ts_momentum) 전략 패밀리 탐색', genome: seedTsMomentum },
  { tag: 'seed-donchian', label: '돈치안 채널 돌파(20/10) 전략 패밀리 탐색', genome: seedDonchian },
  { tag: 'seed-ensemble', label: '레짐 가중 3종 앙상블 전략 패밀리 탐색', genome: seedEnsemble },
  { tag: 'seed-zscore', label: 'Z-Score 평균회귀 전략 패밀리 탐색', genome: seedZscore },
  { tag: 'seed-ibs', label: 'IBS 단기 평균회귀 전략 패밀리 탐색', genome: seedIbs },
  { tag: 'seed-rsi2', label: 'RSI(2) 눌림목 평균회귀 전략 패밀리 탐색', genome: seedRsi2 },
  { tag: 'seed-baseline', label: '무제한 EMA 교차 기준선 복귀 탐색', genome: seedUnconstrainedBaseline },
]);

/**
 * 가설 태그(`[h:<tag>]`)를 포함한 한 줄 안전 가설 문구를 생성한다.
 * @param {string} description
 * @param {string} tag
 * @returns {string}
 */
function formatHypothesis(description, tag) {
  const suffix = ` [h:${tag}]`;
  const cleaned = String(description || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[`@]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const maxBodyLen = Math.max(16, 118 - suffix.length);
  return `${cleaned.slice(0, maxBodyLen).trim()}${suffix}`;
}

/**
 * 비식별 `history` 배열에서 이미 시도한 가설 태그 집합을 추출한다.
 * @param {unknown} history
 * @returns {Set<string>}
 */
function extractTriedTags(history) {
  const tried = new Set();
  if (!Array.isArray(history)) return tried;
  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    const hyp = typeof item.hypothesis === 'string' ? item.hypothesis : '';
    const match = hyp.match(/\[h:([a-z0-9._-]+)\]/i);
    if (match && match[1]) {
      tried.add(match[1].toLowerCase());
    }
  }
  return tried;
}

/**
 * 후보 게놈 초안을 계보·출처·내용 주소 해시(`id`)까지 완결하여 유효한 `StrategyGenomeV1`으로 생성한다.
 * @param {any} current
 * @param {Record<string, unknown>} patch
 * @param {string} tag
 * @param {string} note
 */
function finalizeMutatedGenome(current, patch, tag, note) {
  const existingParents = Array.isArray(current.parents) ? current.parents : [];
  const parents = existingParents.includes(current.id)
    ? [...existingParents].slice(-8)
    : [...existingParents, current.id].slice(-8);

  const draft = {
    schemaVersion: 'strategy-genome/1',
    parentId: current.id,
    family: patch.family ?? current.family,
    signal: structuredClone(patch.signal ?? current.signal),
    universe: structuredClone(patch.universe ?? current.universe),
    execution: structuredClone(patch.execution ?? current.execution),
    sizing: structuredClone(patch.sizing ?? current.sizing),
    risk: structuredClone(patch.risk ?? current.risk),
    parents,
    provenance: {
      origin: 'rsi_proposer',
      notes: note,
      tags: [tag],
    },
  };

  const next = {
    ...draft,
    id: computeGenomeId(draft),
  };
  const check = validateStrategyGenome(next);
  if (!check.ok) return null;
  if (check.genome.id === current.id) return null;
  return check.genome;
}

/**
 * 적응형 리스크 가드레일 1건을 현재 게놈에 추가하거나 동일 종류의 파라미터를 갱신한다.
 * @param {any} current
 * @param {{ kind: string, params: Record<string, number | string | boolean>, failureClusterId: string }} spec
 * @param {string} tag
 * @param {string} note
 */
function applyGuardrailMutation(current, spec, tag, note) {
  const prevRules = current.risk.unconstrained ? [] : structuredClone(current.risk.rules || []);
  const newRule = {
    kind: spec.kind,
    params: structuredClone(spec.params),
    provenance: {
      origin: 'induced',
      failureClusterId: spec.failureClusterId,
    },
  };

  const existingIdx = prevRules.findIndex((r) => r.kind === spec.kind);
  let nextRules;
  if (existingIdx !== -1) {
    const prevParamsJson = JSON.stringify(prevRules[existingIdx].params);
    const nextParamsJson = JSON.stringify(newRule.params);
    if (prevParamsJson === nextParamsJson) return null;
    nextRules = [...prevRules];
    nextRules[existingIdx] = newRule;
  } else {
    if (prevRules.length >= MAX_PROPOSED_GUARDRAILS) return null;
    nextRules = [...prevRules, newRule];
  }

  return finalizeMutatedGenome(
    current,
    {
      risk: {
        unconstrained: false,
        rules: nextRules,
      },
    },
    tag,
    note,
  );
}

/**
 * 포지션 사이징 변경 가설을 생성한다.
 * @param {any} current
 * @param {Record<string, unknown>} nextSizing
 * @param {string} tag
 * @param {string} note
 */
function applySizingMutation(current, nextSizing, tag, note) {
  if (JSON.stringify(current.sizing) === JSON.stringify(nextSizing)) {
    return null;
  }
  return finalizeMutatedGenome(current, { sizing: nextSizing }, tag, note);
}

/**
 * 현재 신호 패밀리에 맞는 결정론적 국소 파라미터 미세 조정 후보 목록을 구성한다.
 * @param {any} current
 */
function buildSignalTuningCandidates(current) {
  const sig = current.signal;
  if (!sig || typeof sig !== 'object') return [];

  switch (sig.kind) {
    case 'ma_crossover':
      return [
        {
          tag: 'param-ma-8-35',
          label: 'EMA 교차 민감도 조정(8/35)으로 추세 진입 시점 개선',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, fast: 8, slow: 35 } },
              'param-ma-8-35',
              'EMA 8/35 파라미터 조정',
            ),
        },
        {
          tag: 'param-ma-12-50',
          label: 'EMA 교차 완만화(12/50)로 횡보장 잡음 거래 축소',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, fast: 12, slow: 50 } },
              'param-ma-12-50',
              'EMA 12/50 파라미터 조정',
            ),
        },
        {
          tag: 'param-ma-sma-10-40',
          label: '이동평균 유형을 SMA(10/40)로 전환해 신호 안정성 검증',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, maType: g.signal.maType === 'ema' ? 'sma' : 'ema' } },
              'param-ma-sma-10-40',
              '이동평균 유형 전환',
            ),
        },
      ];
    case 'donchian_breakout':
      return [
        {
          tag: 'param-donchian-25-12',
          label: '돈치안 진입·청산 기간(25/12) 확장으로 거짓 돌파 완화',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, entryLookback: 25, exitLookback: 12 } },
              'param-donchian-25-12',
              '돈치안 25/12 파라미터 조정',
            ),
        },
        {
          tag: 'param-donchian-15-8',
          label: '돈치안 진입·청산 기간(15/8) 단축으로 반등 포착력 개선',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, entryLookback: 15, exitLookback: 8 } },
              'param-donchian-15-8',
              '돈치안 15/8 파라미터 조정',
            ),
        },
      ];
    case 'ts_momentum':
      return [
        {
          tag: 'param-tsmom-40-3',
          label: '시계열 모멘텀 룩백 단축(40일, 스킵 3일)으로 레짐 전환 민감도 개선',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, lookbackDays: 40, skipDays: 3 } },
              'param-tsmom-40-3',
              'TS 모멘텀 40/3 조정',
            ),
        },
        {
          tag: 'param-tsmom-80-5',
          label: '시계열 모멘텀 룩백 확장(80일, 임계값 0.01)으로 추세 지속성 강화',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, lookbackDays: 80, skipDays: 5, threshold: 0.01 } },
              'param-tsmom-80-5',
              'TS 모멘텀 80/5 조정',
            ),
        },
      ];
    case 'zscore_reversion':
      return [
        {
          tag: 'param-zscore-18-13',
          label: 'Z-Score 회귀 진입 임계 완화(18일, entryZ 1.3)로 활동성 보강',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, lookback: 18, entryZ: 1.3, exitZ: 0.1 } },
              'param-zscore-18-13',
              'Z-Score 18/1.3 조정',
            ),
        },
      ];
    case 'ibs_reversion':
      return [
        {
          tag: 'param-ibs-025-075',
          label: 'IBS 진입·청산 밴드(0.25/0.75) 조정으로 거래 기회 균형화',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, entryIbs: 0.25, exitIbs: 0.75 } },
              'param-ibs-025-075',
              'IBS 0.25/0.75 조정',
            ),
        },
      ];
    case 'rsi2_pullback':
      return [
        {
          tag: 'param-rsi2-12-8',
          label: 'RSI(2) 과매도 임계값 12 및 최대 보유 8일로 손실 노출 축소',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, oversoldThreshold: 12, maxHoldingDays: 8 } },
              'param-rsi2-12-8',
              'RSI(2) 12/8 조정',
            ),
        },
      ];
    case 'ensemble':
      return [
        {
          tag: 'param-ensemble-th-030',
          label: '앙상블 진입 임계값 0.30 조정으로 분산 신호 민감도 개선',
          build: (g) =>
            finalizeMutatedGenome(
              g,
              { signal: { ...g.signal, threshold: 0.3 } },
              'param-ensemble-th-030',
              '앙상블 임계값 0.30 조정',
            ),
        },
      ];
    default:
      return [];
  }
}

/**
 * 3대 진화 축(적응형 가드레일 · 사이징 진화 · 전략 패밀리/파라미터 탐색)의 전체 가설 목록을
 * 최약점 지표(`weakestId`)와 현재 상태(`unconstrained`)에 따라 우선순위 정렬해 반환한다.
 *
 * @param {any} current
 * @param {string} weakestId
 */
function buildPrioritizedHypotheses(current, weakestId) {
  const riskCoreGuardrails = [
    {
      tag: 'risk-vol-target-15',
      label: '꼬리 위험 축소를 위해 변동성 목표 가드레일(20일, 연 15%) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'vol_target', params: { volLookback: 20, targetAnnualVolPct: 15, maxScale: 1 }, failureClusterId: 'TAIL' },
          'risk-vol-target-15',
          '적응형 vol_target(15%) 가드레일 유도',
        ),
    },
    {
      tag: 'risk-vol-target-18',
      label: '리스크·수익 균형을 위해 변동성 목표 가드레일(20일, 연 18%) 조정',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'vol_target', params: { volLookback: 20, targetAnnualVolPct: 18, maxScale: 1 }, failureClusterId: 'TAIL' },
          'risk-vol-target-18',
          '적응형 vol_target(18%) 가드레일 유도',
        ),
    },
    {
      tag: 'risk-chandelier-30',
      label: '추세 반전 낙폭 방어를 위해 샹들리에 추적 손절(ATR14 3.0배) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'trailing_chandelier', params: { atrPeriod: 14, atrMultiplier: 3 }, failureClusterId: 'DD_CLUST' },
          'risk-chandelier-30',
          '적응형 trailing_chandelier 가드레일 유도',
        ),
    },
    {
      tag: 'risk-stop-atr-25',
      label: '개별 포지션 꼬리 손실 차단을 위해 ATR 손절(14일 2.5배) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'stop_atr', params: { atrPeriod: 14, atrMult: 2.5 }, failureClusterId: 'TAIL' },
          'risk-stop-atr-25',
          '적응형 stop_atr 가드레일 유도',
        ),
    },
    {
      tag: 'risk-dd-throttle-10',
      label: '낙폭 군집 완화를 위해 낙폭 감속 가드레일(MDD 10% 시 0.5배) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'drawdown_throttle', params: { ddThresholdPct: 10, scaleFactor: 0.5 }, failureClusterId: 'DD_CLUST' },
          'risk-dd-throttle-10',
          '적응형 drawdown_throttle 가드레일 유도',
        ),
    },
    {
      tag: 'risk-regime-block-42',
      label: '고변동 약세 레짐 진입 차단을 위해 레짐 차단 가드레일(MA60·연변동 42%) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'regime_block', params: { trendMaPeriod: 60, volLookback: 20, maxAnnualVolPct: 42 }, failureClusterId: 'DD_CLUST' },
          'risk-regime-block-42',
          '적응형 regime_block 가드레일 유도',
        ),
    },
    {
      tag: 'risk-max-weight-60',
      label: '단일 종목 집중 위험 완화를 위해 최대 비중 가드레일(60%) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'max_weight', params: { maxWeightPct: 60 }, failureClusterId: 'RUIN' },
          'risk-max-weight-60',
          '적응형 max_weight 가드레일 유도',
        ),
    },
    {
      tag: 'risk-gap-block-35',
      label: '시가 급등락 갭 진입 손실 방어를 위해 갭 차단 가드레일(3.5%) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'gap_block', params: { maxGapPct: 3.5 }, failureClusterId: 'GAP' },
          'risk-gap-block-35',
          '적응형 gap_block 가드레일 유도',
        ),
    },
  ];

  const frictionAndActivityGuardrails = [
    {
      tag: 'risk-liquidity-cap-2',
      label: '시장 충격 비용 억제를 위해 유동성 참여 상한 가드레일(ADV20 2%) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'liquidity_cap', params: { advLookback: 20, maxParticipationPct: 2 }, failureClusterId: 'FRICTION' },
          'risk-liquidity-cap-2',
          '적응형 liquidity_cap 가드레일 유도',
        ),
    },
    {
      tag: 'risk-loss-cooldown-2-5',
      label: '연속 손실 과매매 억제를 위해 손실 연쇄 쿨다운 가드레일(2연패·5봉) 도입',
      build: (g) =>
        applyGuardrailMutation(
          g,
          { kind: 'loss_streak_cooldown', params: { maxConsecutiveLosses: 2, cooldownBars: 5 }, failureClusterId: 'OVERTRADE' },
          'risk-loss-cooldown-2-5',
          '적응형 loss_streak_cooldown 가드레일 유도',
        ),
    },
  ];

  const sizingMutations = [
    {
      tag: 'sizing-vol-target-18',
      label: 'all_in 편중 완화를 위해 변동성 타깃 사이징(20일, 연 18%, 최대 85%)으로 진화',
      build: (g) =>
        applySizingMutation(
          g,
          { kind: 'vol_target', volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 85 },
          'sizing-vol-target-18',
          '사이징 vol_target 진화',
        ),
    },
    {
      tag: 'sizing-atr-risk-120',
      label: '종목별 변동성 정규화를 위해 ATR 리스크 사이징(14일, 120bps, 2.5배)으로 진화',
      build: (g) =>
        applySizingMutation(
          g,
          { kind: 'atr_risk', atrPeriod: 14, riskPerTradeBps: 120, atrStopMultiple: 2.5, maxAllocationPct: 85 },
          'sizing-atr-risk-120',
          '사이징 atr_risk 진화',
        ),
    },
    {
      tag: 'sizing-fixed-fraction-75',
      label: '현금 완충 확보를 위해 고정비율 사이징(75%)으로 진화',
      build: (g) =>
        applySizingMutation(
          g,
          { kind: 'fixed_fraction', fraction: 0.75 },
          'sizing-fixed-fraction-75',
          '사이징 fixed_fraction 진화',
        ),
    },
  ];

  const paramMutations = buildSignalTuningCandidates(current);

  const seedFamilyMutations = FROZEN_SEED_CATALOG.map((entry) => ({
    tag: entry.tag,
    label: entry.label,
    build: (g) => {
      const seed = entry.genome;
      if (g.family === seed.family && g.signal?.kind === seed.signal?.kind) {
        return null;
      }
      // 이미 유도된 적응형 리스크 가드레일이 있으면 새 전략 패밀리 탐색에도 계승
      const preservedRisk = g.risk.unconstrained ? seed.risk : g.risk;
      // 이미 진화된 포지션 사이징(all_in 외)이 있으면 1회 1축 원칙에 맞게 계승
      const preservedSizing = g.sizing?.kind !== 'all_in' ? g.sizing : seed.sizing;
      return finalizeMutatedGenome(
        g,
        {
          family: seed.family,
          signal: seed.signal,
          universe: seed.universe,
          execution: seed.execution,
          sizing: preservedSizing,
          risk: preservedRisk,
        },
        entry.tag,
        entry.label,
      );
    },
  }));

  // 최약점 지표 및 unconstrained 출발 상태에 따른 결정론적 우선순위 배정
  if (current.risk.unconstrained) {
    return [
      riskCoreGuardrails[0],
      ...sizingMutations,
      ...riskCoreGuardrails.slice(1),
      ...frictionAndActivityGuardrails,
      ...paramMutations,
      ...seedFamilyMutations,
    ];
  }

  if (weakestId === 'tailRiskQuality') {
    return [
      ...riskCoreGuardrails,
      ...sizingMutations,
      ...frictionAndActivityGuardrails,
      ...paramMutations,
      ...seedFamilyMutations,
    ];
  }

  if (weakestId === 'stressRobustQuality' || weakestId === 'activityParsimonyQuality') {
    return [
      ...frictionAndActivityGuardrails,
      ...sizingMutations,
      ...paramMutations,
      ...riskCoreGuardrails,
      ...seedFamilyMutations,
    ];
  }

  // dsrQuality / netEdgeQuality / stabilityQuality 우선 공략
  return [
    ...sizingMutations,
    ...paramMutations,
    ...seedFamilyMutations,
    ...riskCoreGuardrails,
    ...frictionAndActivityGuardrails,
  ];
}

/**
 * `patch-json` 어댑터 `stdin` 페이로드를 분석해 단일 가설 패치 또는 중단 명세를 생성한다.
 *
 * @param {{
 *   v?: number,
 *   iteration?: number,
 *   baselineTrainScore?: number,
 *   lowestComponents?: Array<{ id: string, normalizedScore: number, weight: number }>,
 *   history?: Array<Record<string, unknown>>,
 *   instructions?: string,
 *   files?: Array<{ path: string, sha256: string, utf8: string }>,
 * }} payload
 * @returns {{
 *   kind: "patch" | "stop",
 *   hypothesis: string | null,
 *   edits?: Array<{ path: string, beforeSha256: string, utf8: string }>,
 * }}
 */
export function buildCandidatePatchProposal(payload) {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  const targetFile = files.find((f) => f && f.path === TARGET_CANDIDATE_PATH);

  if (!targetFile || typeof targetFile.utf8 !== 'string' || typeof targetFile.sha256 !== 'string') {
    return { kind: 'stop', hypothesis: null };
  }

  let parsedCurrent;
  try {
    parsedCurrent = JSON.parse(targetFile.utf8);
  } catch {
    return { kind: 'stop', hypothesis: null };
  }

  const currentCheck = validateStrategyGenome(parsedCurrent);
  if (!currentCheck.ok) {
    return { kind: 'stop', hypothesis: null };
  }
  const current = currentCheck.genome;

  const triedTags = extractTriedTags(payload?.history);
  const weakestId =
    Array.isArray(payload?.lowestComponents) && typeof payload.lowestComponents[0]?.id === 'string'
      ? payload.lowestComponents[0].id
      : 'tailRiskQuality';

  const candidates = buildPrioritizedHypotheses(current, weakestId);

  for (const item of candidates) {
    if (triedTags.has(item.tag.toLowerCase())) {
      continue;
    }
    const nextGenome = item.build(current);
    if (!nextGenome) {
      continue;
    }

    const nextUtf8 = `${JSON.stringify(nextGenome, null, 2)}\n`;
    if (nextUtf8 === targetFile.utf8) {
      continue;
    }

    return {
      kind: 'patch',
      hypothesis: formatHypothesis(item.label, item.tag),
      edits: [
        {
          path: TARGET_CANDIDATE_PATH,
          beforeSha256: targetFile.sha256,
          utf8: nextUtf8,
        },
      ],
    };
  }

  return { kind: 'stop', hypothesis: null };
}

/**
 * `propose.mjs` CLI 진입점.
 */
export function main() {
  const rawStdin = readFileSync(0, 'utf8').trim();
  if (!rawStdin) {
    console.log(JSON.stringify({ kind: 'stop', hypothesis: null }));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawStdin);
  } catch (err) {
    console.error(`[rsi/propose] stdin JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  const proposal = buildCandidatePatchProposal(payload);
  console.log(JSON.stringify(proposal));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })(),
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
