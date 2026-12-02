/**
 * 전략 스튜디오 v2 전용 인라인 SVG 차트 모음 (외부 차트 라이브러리 0종).
 * - 파레토 산점도, 미니 계통도, 3팔(U/H/E) 자산곡선 겹침, LOO 기여도 막대, 블록 부트스트랩 히스토그램.
 */
import type { AblationReport, AdaptiveGuardrailRule, GuardrailEvidence } from '../../../shared/quant/types';
import {
  shortHash,
  type BootstrapHistogramResult,
  type LineageTreeNode,
} from './research-helpers';

/** 파레토 산점도 점 데이터. */
export interface ParetoPoint {
  id: string;
  genomeId: string;
  x: number;
  y: number;
  score: number | null;
  kind: 'champion' | 'keep' | 'revert';
  label: string;
}

/** 인라인 SVG 파레토 산점도 (`tailRiskQuality` vs `dsrQuality` / `netEdgeQuality`). */
export function ParetoScatterSvg({
  points,
  selectedGenomeId,
  yAxisLabel,
  onSelect,
}: {
  points: ParetoPoint[];
  selectedGenomeId: string | null;
  yAxisLabel: string;
  onSelect?: (genomeId: string) => void;
}) {
  const width = 520;
  const height = 240;
  const pad = { top: 20, right: 24, bottom: 38, left: 48 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const scaleX = (v: number) => pad.left + Math.max(0, Math.min(1, v)) * plotW;
  const scaleY = (v: number) => pad.top + (1 - Math.max(0, Math.min(1, v))) * plotH;

  const colorOf = (kind: ParetoPoint['kind']) =>
    kind === 'champion' ? '#087d72' : kind === 'keep' ? '#2f62ad' : '#b23b44';

  return (
    <div className="sv2-chart-box">
      <svg
        className="sv2-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`파레토 산점도: 꼬리위험 품질 대비 ${yAxisLabel}`}
      >
        <title>{`파레토 산점도 (X: 꼬리위험 방어 품질, Y: ${yAxisLabel})`}</title>
        {[0, 0.25, 0.5, 0.75, 1].map(tick => (
          <g key={tick}>
            <line
              x1={pad.left}
              x2={width - pad.right}
              y1={scaleY(tick)}
              y2={scaleY(tick)}
              stroke="#e5eaee"
              strokeDasharray="3 4"
            />
            <line
              x1={scaleX(tick)}
              x2={scaleX(tick)}
              y1={pad.top}
              y2={height - pad.bottom}
              stroke="#edf1f4"
              strokeDasharray="3 4"
            />
            <text x={pad.left - 8} y={scaleY(tick) + 4} textAnchor="end" fontSize="11" fill="#576975">
              {tick.toFixed(2)}
            </text>
            <text x={scaleX(tick)} y={height - pad.bottom + 16} textAnchor="middle" fontSize="11" fill="#576975">
              {tick.toFixed(2)}
            </text>
          </g>
        ))}
        <line x1={pad.left} x2={width - pad.right} y1={height - pad.bottom} y2={height - pad.bottom} stroke="#c8d3da" />
        <line x1={pad.left} x2={pad.left} y1={pad.top} y2={height - pad.bottom} stroke="#c8d3da" />
        <text x={pad.left + plotW / 2} y={height - 4} textAnchor="middle" fontSize="11" fill="#24333e" fontWeight="600">
          꼬리위험 방어 품질 (tailRiskQuality)
        </text>
        <text
          x={14}
          y={pad.top + plotH / 2}
          textAnchor="middle"
          fontSize="11"
          fill="#24333e"
          fontWeight="600"
          transform={`rotate(-90 14 ${pad.top + plotH / 2})`}
        >
          {yAxisLabel}
        </text>

        {points.map(pt => {
          const cx = scaleX(pt.x);
          const cy = scaleY(pt.y);
          const selected = pt.genomeId === selectedGenomeId;
          const r = pt.kind === 'champion' ? 7 : 5.5;
          return (
            <g
              key={pt.id}
              className="sv2-svg-point"
              onClick={() => onSelect?.(pt.genomeId)}
              style={{ cursor: onSelect ? 'pointer' : 'default' }}
            >
              {selected && <circle cx={cx} cy={cy} r={r + 4.5} fill="none" stroke="#101d29" strokeWidth="2" />}
              <circle
                cx={cx}
                cy={cy}
                r={r}
                fill={colorOf(pt.kind)}
                fillOpacity={pt.kind === 'revert' ? 0.65 : 0.9}
                stroke="#ffffff"
                strokeWidth="1.5"
              >
                <title>{`${pt.label} · X=${pt.x.toFixed(3)}, Y=${pt.y.toFixed(3)}`}</title>
              </circle>
            </g>
          );
        })}

        {points.length === 0 && (
          <text x={width / 2} y={height / 2} textAnchor="middle" fontSize="12" fill="#576975">
            채점된 시행 데이터가 아직 없습니다.
          </text>
        )}
      </svg>
      <div className="sv2-chart-legend" aria-label="파레토 범례">
        <span><i className="sv2-dot teal" />챔피언</span>
        <span><i className="sv2-dot blue" />KEEP / 통과</span>
        <span><i className="sv2-dot red" />REVERT / 미통과</span>
      </div>
    </div>
  );
}

/** 선택 노드 중심의 인라인 SVG 미니 계통도. */
export function MiniLineageSvg({
  roots,
  selectedGenomeId,
  onSelect,
}: {
  roots: readonly LineageTreeNode[];
  selectedGenomeId: string | null;
  onSelect?: (genomeId: string) => void;
}) {
  // 선택 노드가 속한 서브트리(또는 첫 루트)를 최대 3단계·최대 12노드로 배치
  const flatNodes: Array<{ node: LineageTreeNode; depth: number; col: number; parentId: string | null }> = [];
  const findRootFor = (list: readonly LineageTreeNode[], target: string | null): LineageTreeNode | null => {
    if (!target) return list[0] ?? null;
    const contains = (n: LineageTreeNode): boolean =>
      n.genomeId === target || n.children.some(contains);
    return list.find(contains) ?? list[0] ?? null;
  };

  const root = findRootFor(roots, selectedGenomeId);
  if (root) {
    const queue: Array<{ node: LineageTreeNode; depth: number; parentId: string | null }> = [
      { node: root, depth: 0, parentId: null },
    ];
    const depthCounts = new Map<number, number>();
    while (queue.length > 0 && flatNodes.length < 12) {
      const cur = queue.shift()!;
      const col = depthCounts.get(cur.depth) ?? 0;
      depthCounts.set(cur.depth, col + 1);
      flatNodes.push({ node: cur.node, depth: cur.depth, col, parentId: cur.parentId });
      if (cur.depth < 3) {
        for (const ch of cur.node.children.slice(0, 4)) {
          queue.push({ node: ch, depth: cur.depth + 1, parentId: cur.node.genomeId });
        }
      }
    }
  }

  const maxDepth = Math.max(0, ...flatNodes.map(n => n.depth));
  const width = 460;
  const height = Math.max(150, (maxDepth + 1) * 58 + 26);

  const depthTotals = new Map<number, number>();
  for (const item of flatNodes) {
    depthTotals.set(item.depth, (depthTotals.get(item.depth) ?? 0) + 1);
  }

  const coords = new Map<string, { x: number; y: number }>();
  for (const item of flatNodes) {
    const totalInRow = depthTotals.get(item.depth) ?? 1;
    const x = ((item.col + 0.5) / totalInRow) * (width - 40) + 20;
    const y = 32 + item.depth * 56;
    coords.set(item.node.genomeId, { x, y });
  }

  return (
    <div className="sv2-chart-box">
      <svg className="sv2-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="선택 계통 미니 계통도">
        <title>선택 전략 계통 미니 계통도</title>
        {flatNodes.map(item => {
          if (!item.parentId) return null;
          const p = coords.get(item.parentId);
          const c = coords.get(item.node.genomeId);
          if (!p || !c) return null;
          return (
            <line
              key={`${item.parentId}-${item.node.genomeId}`}
              x1={p.x}
              y1={p.y + 14}
              x2={c.x}
              y2={c.y - 14}
              stroke="#b7c6ce"
              strokeWidth="1.6"
            />
          );
        })}
        {flatNodes.map(item => {
          const pos = coords.get(item.node.genomeId)!;
          const selected = item.node.genomeId === selectedGenomeId;
          const fill = item.node.isChampion ? '#e6f4ef' : selected ? '#e9effa' : '#f7f9fb';
          const stroke = item.node.isChampion ? '#087d72' : selected ? '#2f62ad' : '#c6d1d8';
          return (
            <g
              key={item.node.genomeId}
              onClick={() => onSelect?.(item.node.genomeId)}
              style={{ cursor: onSelect ? 'pointer' : 'default' }}
            >
              <rect
                x={pos.x - 48}
                y={pos.y - 14}
                width="96"
                height="28"
                rx="6"
                fill={fill}
                stroke={stroke}
                strokeWidth={selected ? '2.2' : '1.3'}
              />
              <text x={pos.x} y={pos.y + 4} textAnchor="middle" fontSize="11" fill="#101d29" fontWeight={selected ? '700' : '500'}>
                {shortHash(item.node.genomeId, 8)}
              </text>
            </g>
          );
        })}
        {flatNodes.length === 0 && (
          <text x={width / 2} y={height / 2} textAnchor="middle" fontSize="12" fill="#576975">
            표시할 계통 노드가 없습니다.
          </text>
        )}
      </svg>
    </div>
  );
}

/** 3팔(U 무제한 vs H 수동 프리셋 vs E 자율 가드레일) 자산곡선 겹침 인라인 SVG 차트. */
export function AblationEquityCurvesSvg({ ablation }: { ablation: AblationReport }) {
  const width = 620;
  const height = 240;
  const pad = { top: 20, right: 24, bottom: 34, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const toPctCurve = (curve: readonly number[], cap: number): number[] => {
    const base = cap > 0 ? cap : curve[0] || 1;
    return curve.map(v => ((v - base) / base) * 100);
  };

  const curveU = toPctCurve(ablation.arms.U.simulation.equityCurve, ablation.arms.U.simulation.initialCapital);
  const curveH = toPctCurve(ablation.arms.H.simulation.equityCurve, ablation.arms.H.simulation.initialCapital);
  const curveE = toPctCurve(ablation.arms.E.simulation.equityCurve, ablation.arms.E.simulation.initialCapital);

  const allVals = [...curveU, ...curveH, ...curveE, 0].filter(Number.isFinite);
  const minV = allVals.length ? Math.min(...allVals) : -5;
  const maxV = allVals.length ? Math.max(...allVals) : 5;
  const span = Math.max(maxV - minV, 1);

  const maxLen = Math.max(curveU.length, curveH.length, curveE.length, 2);
  const toPoints = (arr: number[]) =>
    arr
      .map((v, i) => {
        const x = pad.left + (i / Math.max(maxLen - 1, 1)) * plotW;
        const y = pad.top + (1 - (v - minV) / span) * plotH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  const ticks = [0, 0.25, 0.5, 0.75, 1].map(r => minV + r * span);
  const dates = ablation.arms.E.simulation.dates;
  const startDate = dates[0] ?? '';
  const endDate = dates[dates.length - 1] ?? '';
  const zeroY = pad.top + (1 - (0 - minV) / span) * plotH;

  return (
    <div className="sv2-chart-box">
      <svg
        className="sv2-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="U 무제한, H 수동 프리셋, E 자율 가드레일 3팔 누적 수익률 겹침 차트"
      >
        <title>U vs H vs E 3팔 누적 수익률(%) 자산곡선</title>
        {ticks.map((val, idx) => {
          const y = pad.top + (1 - (val - minV) / span) * plotH;
          return (
            <g key={idx}>
              <line x1={pad.left} x2={width - pad.right} y1={y} y2={y} stroke="#edf1f4" strokeDasharray="3 4" />
              <text x={pad.left - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#576975">
                {val >= 0 ? '+' : ''}
                {val.toFixed(1)}%
              </text>
            </g>
          );
        })}
        {minV <= 0 && maxV >= 0 && (
          <line x1={pad.left} x2={width - pad.right} y1={zeroY} y2={zeroY} stroke="#b9c6ce" strokeWidth="1.2" />
        )}
        {curveU.length > 1 && (
          <polyline
            points={toPoints(curveU)}
            fill="none"
            stroke="#94621f"
            strokeWidth="2"
            strokeDasharray="6 4"
            data-arm="U"
          />
        )}
        {curveH.length > 1 && (
          <polyline
            points={toPoints(curveH)}
            fill="none"
            stroke="#2f62ad"
            strokeWidth="2"
            data-arm="H"
          />
        )}
        {curveE.length > 1 && (
          <polyline
            points={toPoints(curveE)}
            fill="none"
            stroke="#087d72"
            strokeWidth="2.8"
            data-arm="E"
          />
        )}
        <text x={pad.left} y={height - 8} fontSize="11" fill="#576975">
          {startDate}
        </text>
        <text x={width - pad.right} y={height - 8} textAnchor="end" fontSize="11" fill="#576975">
          {endDate}
        </text>
      </svg>
      <div className="sv2-chart-legend" aria-label="3팔 자산곡선 범례">
        <span><i className="sv2-line amber" />U · 무제한 기준선 ({ablation.arms.U.evaluation.metrics.totalReturnPct.toFixed(2)}%)</span>
        <span><i className="sv2-line blue" />H · 수동 프리셋 ({ablation.arms.H.evaluation.metrics.totalReturnPct.toFixed(2)}%)</span>
        <span><i className="sv2-line teal" />E · 자율 가드레일 ({ablation.arms.E.evaluation.metrics.totalReturnPct.toFixed(2)}%)</span>
      </div>
    </div>
  );
}

/** LOO 가드레일 기여도(또는 E-U 쌍체 개선도) 수평 막대 + 95% CI 수염 SVG 차트. */
export function LooContributionSvg({
  rules,
  ablation,
  guardrailEvidence,
}: {
  rules: readonly AdaptiveGuardrailRule[];
  ablation: AblationReport;
  guardrailEvidence: readonly GuardrailEvidence[];
}) {
  const items: Array<{ label: string; mean: number; ciLow: number; ciHigh: number; unit: string }> = [];

  for (const rule of rules) {
    const ev = rule.provenance.evidence;
    if (ev) {
      const scale = ev.metric === 'maxDrawdown' || ev.metric === 'cvar95' ? 100 : 1;
      const unit = ev.metric === 'maxDrawdown' || ev.metric === 'cvar95' ? '%p' : '';
      items.push({
        label: `${rule.kind} (${ev.metric})`,
        mean: ev.deltaMean * scale,
        ciLow: ev.ciLow * scale,
        ciHigh: ev.ciHigh * scale,
        unit,
      });
    }
  }

  if (items.length === 0 && guardrailEvidence.length > 0) {
    guardrailEvidence.forEach((ev, idx) => {
      const scale = ev.metric === 'maxDrawdown' || ev.metric === 'cvar95' ? 100 : 1;
      const unit = ev.metric === 'maxDrawdown' || ev.metric === 'cvar95' ? '%p' : '';
      items.push({
        label: `근거 #${idx + 1} (${ev.metric})`,
        mean: ev.deltaMean * scale,
        ciLow: ev.ciLow * scale,
        ciHigh: ev.ciHigh * scale,
        unit,
      });
    });
  }

  // 개별 LOO 근거가 없는 게놈(무제한 승자·수동 시드 등)은 실측 E-U 쌍체 개선도를 정직하게 표시
  if (items.length === 0) {
    items.push(
      {
        label: 'E−U CVaR95 개선 (%p)',
        mean: ablation.eMinusU.cvar95Improvement.mean * 100,
        ciLow: ablation.eMinusU.cvar95Improvement.ciLow * 100,
        ciHigh: ablation.eMinusU.cvar95Improvement.ciHigh * 100,
        unit: '%p',
      },
      {
        label: 'E−U MDD 개선 (%p)',
        mean: ablation.eMinusU.mddImprovement.mean * 100,
        ciLow: ablation.eMinusU.mddImprovement.ciLow * 100,
        ciHigh: ablation.eMinusU.mddImprovement.ciHigh * 100,
        unit: '%p',
      },
      {
        label: 'E−U Calmar 변화',
        mean: ablation.eMinusU.calmar.mean,
        ciLow: ablation.eMinusU.calmar.ciLow,
        ciHigh: ablation.eMinusU.calmar.ciHigh,
        unit: '',
      },
      {
        label: 'E−U DSR 변화',
        mean: ablation.eMinusU.dsr.mean,
        ciLow: ablation.eMinusU.dsr.ciLow,
        ciHigh: ablation.eMinusU.dsr.ciHigh,
        unit: '',
      },
    );
  }

  const width = 560;
  const rowH = 38;
  const pad = { top: 18, right: 86, bottom: 26, left: 168 };
  const height = pad.top + items.length * rowH + pad.bottom;
  const plotW = width - pad.left - pad.right;

  const rawVals = items.flatMap(i => [i.mean, i.ciLow, i.ciHigh, 0]);
  const absMax = Math.max(0.5, ...rawVals.map(v => Math.abs(v)));
  const scaleX = (v: number) => pad.left + ((v + absMax) / (2 * absMax)) * plotW;
  const zeroX = scaleX(0);

  return (
    <div className="sv2-chart-box">
      <svg
        className="sv2-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="가드레일 LOO 기여도 및 95% 신뢰구간 막대 차트"
      >
        <title>가드레일 Leave-One-Out 기여도 및 95% CI</title>
        <line x1={zeroX} x2={zeroX} y1={pad.top - 6} y2={height - pad.bottom + 4} stroke="#9fb0ba" strokeDasharray="3 3" />
        {items.map((item, idx) => {
          const cy = pad.top + idx * rowH + rowH / 2;
          const xVal = scaleX(item.mean);
          const barX = Math.min(zeroX, xVal);
          const barW = Math.max(2, Math.abs(xVal - zeroX));
          const ciL = scaleX(item.ciLow);
          const ciH = scaleX(item.ciHigh);
          const positive = item.mean >= 0;
          return (
            <g key={item.label}>
              <text x={pad.left - 8} y={cy + 4} textAnchor="end" fontSize="11" fill="#24333e">
                {item.label}
              </text>
              <rect
                x={barX}
                y={cy - 8}
                width={barW}
                height="16"
                rx="3"
                fill={positive ? '#087d72' : '#b23b44'}
                fillOpacity="0.82"
              />
              <line x1={ciL} x2={ciH} y1={cy} y2={cy} stroke="#101d29" strokeWidth="1.6" />
              <line x1={ciL} x2={ciL} y1={cy - 4} y2={cy + 4} stroke="#101d29" strokeWidth="1.6" />
              <line x1={ciH} x2={ciH} y1={cy - 4} y2={cy + 4} stroke="#101d29" strokeWidth="1.6" />
              <text x={width - pad.right + 8} y={cy + 4} fontSize="11" fill="#24333e" fontWeight="600">
                {item.mean >= 0 ? '+' : ''}
                {item.mean.toFixed(2)}
                {item.unit}
              </text>
            </g>
          );
        })}
        <text x={zeroX} y={height - 6} textAnchor="middle" fontSize="11" fill="#576975">
          0 (기준선)
        </text>
      </svg>
    </div>
  );
}

/** Politis-Romano 블록 부트스트랩 분포 인라인 SVG 히스토그램. */
export function BootstrapHistogramSvg({
  histogram,
  title = '블록 부트스트랩 분포',
}: {
  histogram: BootstrapHistogramResult;
  title?: string;
}) {
  const width = 560;
  const height = 220;
  const pad = { top: 22, right: 20, bottom: 38, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxCount = Math.max(1, ...histogram.bins.map(b => b.count));
  const span = Math.max(histogram.maxVal - histogram.minVal, 0.01);
  const scaleX = (v: number) =>
    pad.left + Math.max(0, Math.min(1, (v - histogram.minVal) / span)) * plotW;
  const barW = plotW / histogram.bins.length;

  const ciLowX = scaleX(histogram.ciLow);
  const ciHighX = scaleX(histogram.ciHigh);
  const meanX = scaleX(histogram.mean);
  const zeroVisible = histogram.minVal <= 0 && histogram.maxVal >= 0;
  const zeroX = scaleX(0);

  return (
    <div className="sv2-chart-box">
      <svg className="sv2-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
        <title>{title}</title>
        {/* 95% CI 음영 대역 */}
        <rect
          x={ciLowX}
          y={pad.top}
          width={Math.max(2, ciHighX - ciLowX)}
          height={plotH}
          fill="#e6f4ef"
          fillOpacity="0.7"
        />
        {histogram.bins.map((bin, idx) => {
          const bh = (bin.count / maxCount) * plotH;
          const x = pad.left + idx * barW + 2;
          const y = pad.top + plotH - bh;
          return (
            <rect
              key={idx}
              x={x}
              y={y}
              width={Math.max(4, barW - 4)}
              height={Math.max(1, bh)}
              rx="2"
              fill="#2f62ad"
              fillOpacity="0.82"
            >
              <title>{`${bin.from.toFixed(2)}% ~ ${bin.to.toFixed(2)}%: ${bin.count}회`}</title>
            </rect>
          );
        })}
        {zeroVisible && (
          <line x1={zeroX} x2={zeroX} y1={pad.top} y2={pad.top + plotH} stroke="#b23b44" strokeDasharray="4 3" strokeWidth="1.5" />
        )}
        <line x1={meanX} x2={meanX} y1={pad.top} y2={pad.top + plotH} stroke="#087d72" strokeWidth="2.2" />
        <line x1={pad.left} x2={width - pad.right} y1={pad.top + plotH} y2={pad.top + plotH} stroke="#c8d3da" />
        <text x={pad.left} y={height - 10} fontSize="11" fill="#576975">
          {histogram.minVal.toFixed(2)}%
        </text>
        <text x={meanX} y={pad.top - 6} textAnchor="middle" fontSize="11" fill="#087d72" fontWeight="600">
          평균 {histogram.mean >= 0 ? '+' : ''}
          {histogram.mean.toFixed(2)}%
        </text>
        <text x={width - pad.right} y={height - 10} textAnchor="end" fontSize="11" fill="#576975">
          {histogram.maxVal.toFixed(2)}%
        </text>
      </svg>
      <div className="sv2-chart-legend" aria-label="부트스트랩 요약">
        <span><i className="sv2-dot teal" />95% CI [{histogram.ciLow.toFixed(2)}%, {histogram.ciHigh.toFixed(2)}%]</span>
        <span>표본 B={histogram.b} · 평균 블록 길이 {histogram.avgBlockLength}봉</span>
      </div>
    </div>
  );
}
