/**
 * Semantic LOD Micro 단계 — 픽셀-퍼펙트 2D SVG 정밀 회로도(`Micro2DCircuitView`).
 * - WebGPU·WebGL2·2.5D Canvas 어느 렌더링 티어에서나 100% 동일하게 동작한다(외부 의존성 0개).
 * - 선택 전략의 L1(시장데이터·유니버스) → L2(지표/필요 필드) → L3(전략 코어·파라미터)
 *   → L4(호환성·리스크 가드레일) → L5(주문/원장 경로 · Plane L 영구 잠금) 흐름을 벡터 회로도로 시각화하고
 *   최근 5거래일 KRX 타임라인 상태와 연동한다.
 * - PM-04 준수: 프레젠테이션 모드에서 전략명·ID·파라미터·유니버스·금액·집계 건수·시그널을 100% 마스킹한다.
 */
import { ArrowLeft, Cpu, Lock, ShieldCheck } from 'lucide-react';
import type {
  LiveHealthTone,
  LiveTelemetrySummary,
  OntologyLens,
  OntologyLink,
  OntologyNode,
  StrategyLensGraph,
} from './types';

export interface Micro2DCircuitViewProps {
  lens: OntologyLens;
  strategyGraph: StrategyLensGraph | null;
  systemNodes: readonly OntologyNode[];
  systemLinks: readonly OntologyLink[];
  telemetry: LiveTelemetrySummary;
  selectedNodeId: string | null;
  timelineIndex: number;
  presentationMode: boolean;
  reducedMotion: boolean;
  onSelectNode: (nodeId: string) => void;
  onTimelineIndexChange: (idx: number) => void;
  onBackTo3D: () => void;
}

const TONE_STROKE: Record<LiveHealthTone, string> = {
  healthy: '#38bdf8',
  active: '#34d399',
  warning: '#fbbf24',
  alert: '#f87171',
  locked: '#fb7185',
};

function truncateSvgText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 5층 CAD 정밀 2D SVG 벡터 회로도 뷰. */
export function Micro2DCircuitView(props: Micro2DCircuitViewProps) {
  const {
    lens,
    strategyGraph,
    systemNodes,
    systemLinks,
    telemetry,
    selectedNodeId,
    timelineIndex,
    presentationMode,
    reducedMotion,
    onSelectNode,
    onTimelineIndexChange,
    onBackTo3D,
  } = props;

  // 전략 렌즈 회로도 모드
  if (lens === 'strategy' && strategyGraph) {
    const nodeMap = new Map(strategyGraph.nodes.map(n => [n.id, n]));
    const selected = selectedNodeId ? nodeMap.get(selectedNodeId) ?? null : null;
    const defaultSubject =
      selected ??
      strategyGraph.nodes.find(n => n.isInstancedMember) ??
      nodeMap.get('sl-cluster-user') ??
      strategyGraph.nodes[0];

    const detail = defaultSubject?.strategyDetail;
    const throughIds = new Set(strategyGraph.selectedThroughPath.nodeIds);
    const hasPath = throughIds.size > 0;

    const pickStageNodes = (layer: 'L1' | 'L2' | 'L4' | 'L5', fallbackLimit: number): OntologyNode[] => {
      const layerNodes = strategyGraph.nodes.filter(n => n.layer === layer);
      if (hasPath) {
        const matched = layerNodes.filter(n => throughIds.has(n.id));
        if (matched.length > 0) return matched.slice(0, 3);
      }
      return layerNodes.slice(0, fallbackLimit);
    };

    const l1Nodes = pickStageNodes('L1', 3);
    const l2Nodes = pickStageNodes('L2', 3);
    const l4Nodes = pickStageNodes('L4', 3);
    const l5Nodes = pickStageNodes('L5', 2);

    const safeTimelineIdx = Math.max(
      0,
      Math.min(strategyGraph.timelineDays.length - 1, timelineIndex),
    );
    const currentDay = strategyGraph.timelineDays[safeTimelineIdx] ?? null;
    const dayHasSignal = currentDay ? !currentDay.isEmpty : false;
    const subjectActiveOnDay =
      Boolean(defaultSubject && currentDay?.activeNodeIds.includes(defaultSubject.id)) || dayHasSignal;

    const subjectOverlay = defaultSubject ? strategyGraph.nodeOverlays[defaultSubject.id] : null;
    const subjectStroke = TONE_STROKE[subjectOverlay?.tone ?? 'healthy'];

    const l1Items =
      detail && (detail.universeItems.length > 0 || detail.requiredFields.length > 0)
        ? [
            ...detail.universeItems.slice(0, 2),
            ...detail.requiredFields.slice(0, 2).map(f => `필드: ${f}`),
          ]
        : l1Nodes.map(n => n.shortLabel);

    const l2Items =
      detail && detail.indicators.length > 0
        ? detail.indicators.slice(0, 4)
        : l2Nodes.map(n => n.shortLabel);

    const l3Params =
      detail && detail.parameters.length > 0
        ? detail.parameters.slice(0, 4)
        : [
            {
              label: '계통',
              value: detail?.familyLabel ?? '전략 6계통 허브',
            },
            {
              label: '상태',
              value: subjectOverlay?.statusBadge ?? '관측 중',
            },
          ];

    const compat = detail?.compatibility ?? null;
    const l4Checks = compat
      ? [
          {
            label: 'DEMO (assertCloseOnly)',
            ok: compat.closeOnlyOk,
            text: compat.closeOnlyOk ? '통과' : '일봉 전용',
          },
          {
            label: 'KIS 모의 (assertRealtime)',
            ok: compat.realtimeOk,
            text: compat.realtimeOk ? '통과' : '미지원',
          },
          {
            label: '전역 effectiveLimits',
            ok: !telemetry.halted && !telemetry.lossLatchLocked,
            text: telemetry.halted || telemetry.lossLatchLocked ? '차단 활성' : 'Hard Gate 정상',
          },
        ]
      : l4Nodes.map(n => ({
          label: n.shortLabel,
          ok: !n.isHardGate || !telemetry.halted,
          text: strategyGraph.nodeOverlays[n.id]?.statusBadge ?? '검증',
        }));

    // SVG 좌표 레이아웃 (960 x 430, 5열 CAD 회로도)
    const stageCols = [
      { x: 24, w: 158, layer: 'L1', title: 'L1 시장데이터·유니버스', accent: '#38bdf8' },
      { x: 204, w: 158, layer: 'L2', title: 'L2 지표·필요필드', accent: '#34d399' },
      { x: 384, w: 192, layer: 'L3', title: 'L3 전략 코어·파라미터', accent: '#a78bfa' },
      { x: 598, w: 162, layer: 'L4', title: 'L4 호환성·가드레일', accent: '#f59e0b' },
      { x: 782, w: 156, layer: 'L5', title: 'L5 주문·원장 (표시)', accent: '#f43f5e' },
    ] as const;

    const busClass = subjectActiveOnDay && !reducedMotion ? 'ontology-svg-bus is-animated' : 'ontology-svg-bus';

    return (
      <div
        className="ontology-micro-2d"
        data-testid="ontology-micro-2d-view"
        data-renderer="micro-2d-svg"
      >
        <div className="ontology-micro-2d-head">
          <div className="ontology-micro-2d-title">
            <Cpu size={15} aria-hidden="true" />
            <div>
              <strong>2D 정밀 회로도 (Semantic LOD · Micro)</strong>
              <small>
                {defaultSubject
                  ? `${defaultSubject.label} · L1→L5 신호·가드레일·원장 관통 배선`
                  : '전략을 선택하면 L1~L5 관통 회로도가 상세 표시됩니다.'}
              </small>
            </div>
          </div>
          <div className="ontology-micro-2d-actions">
            <span className="ontology-micro-lock-pill">
              <Lock size={12} aria-hidden="true" />
              <span>Plane L 영구 잠금 · 읽기 전용</span>
            </span>
            <button
              type="button"
              className="ontology-btn"
              data-testid="ontology-micro-back-3d"
              onClick={onBackTo3D}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>3D 디오라마 복귀</span>
            </button>
          </div>
        </div>

        {/* 최근 5거래일 타임라인 연동 바 */}
        <div className="ontology-micro-timeline-bar" role="group" aria-label="2D 회로도 5거래일 신호 연동">
          <span className="ontology-micro-tl-label">5거래일 KRX 연동</span>
          <div className="ontology-micro-tl-pills">
            {strategyGraph.timelineDays.map((day, idx) => (
              <button
                key={day.day}
                type="button"
                className={`ontology-micro-tl-btn${idx === safeTimelineIdx ? ' active' : ''}${day.isEmpty ? ' is-empty' : ''}`}
                data-testid={`ontology-micro-day-${idx}`}
                onClick={() => onTimelineIndexChange(idx)}
              >
                <strong>{day.shortLabel}</strong>
                <span>
                  {day.isEmpty ? '빈 칸' : presentationMode ? '••건' : `${day.signals.length}건`}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* 픽셀-퍼펙트 2D SVG CAD 회로도 */}
        <div className="ontology-micro-svg-wrap">
          <svg
            viewBox="0 0 960 420"
            className="ontology-micro-svg"
            role="img"
            aria-label="선택 전략 L1 시장데이터에서 L5 주문 원장 경로까지 2D 정밀 회로도"
            data-testid="ontology-micro-2d-svg"
          >
            <defs>
              <pattern id="cad-micro-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <path
                  d="M 24 0 L 0 0 0 24"
                  fill="none"
                  stroke="rgba(56, 189, 248, 0.08)"
                  strokeWidth="0.75"
                />
              </pattern>
              <marker
                id="cad-arrow-cyan"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
              </marker>
              <marker
                id="cad-arrow-emerald"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#34d399" />
              </marker>
              <marker
                id="cad-arrow-amber"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
              </marker>
              <marker
                id="cad-arrow-rose"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#fb7185" />
              </marker>
            </defs>

            {/* CAD 배경 격자 */}
            <rect x="0" y="0" width="960" height="420" fill="#050b16" />
            <rect x="0" y="0" width="960" height="420" fill="url(#cad-micro-grid)" />

            {/* 5층 열 헤더 가이드 */}
            {stageCols.map(col => (
              <g key={col.layer}>
                <rect
                  x={col.x}
                  y="14"
                  width={col.w}
                  height="388"
                  rx="8"
                  fill="rgba(10, 19, 36, 0.64)"
                  stroke={col.accent}
                  strokeOpacity="0.28"
                  strokeWidth="1"
                />
                <rect
                  x={col.x}
                  y="14"
                  width={col.w}
                  height="28"
                  rx="8"
                  fill={col.accent}
                  fillOpacity="0.14"
                />
                <text
                  x={col.x + 10}
                  y="32"
                  fill={col.accent}
                  fontSize="11"
                  fontWeight="700"
                  fontFamily="Noto Sans KR, sans-serif"
                >
                  {col.title}
                </text>
              </g>
            ))}

            {/* 단계 간 직교 CAD 버스 배선 */}
            <line
              x1="182"
              y1="168"
              x2="202"
              y2="168"
              stroke="#38bdf8"
              strokeWidth="2.2"
              markerEnd="url(#cad-arrow-cyan)"
              className={busClass}
            />
            <line
              x1="362"
              y1="168"
              x2="382"
              y2="168"
              stroke="#34d399"
              strokeWidth="2.2"
              markerEnd="url(#cad-arrow-emerald)"
              className={busClass}
            />
            <line
              x1="576"
              y1="168"
              x2="596"
              y2="168"
              stroke="#f59e0b"
              strokeWidth="2.2"
              markerEnd="url(#cad-arrow-amber)"
              className={busClass}
            />
            <line
              x1="760"
              y1="168"
              x2="780"
              y2="168"
              stroke="#fb7185"
              strokeWidth="2.2"
              markerEnd="url(#cad-arrow-rose)"
              className={busClass}
            />

            {/* L1: 시장데이터 · 유니버스 블록 */}
            {l1Nodes.map((node, idx) => {
              const y = 56 + idx * 72;
              const ov = strategyGraph.nodeOverlays[node.id];
              return (
                <g
                  key={node.id}
                  className="ontology-svg-node"
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectNode(node.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectNode(node.id);
                    }
                  }}
                >
                  <rect
                    x="34"
                    y={y}
                    width="138"
                    height="58"
                    rx="6"
                    fill="#091529"
                    stroke={selectedNodeId === node.id ? '#ffffff' : '#38bdf8'}
                    strokeWidth={selectedNodeId === node.id ? 2 : 1.1}
                  />
                  <text x="44" y={y + 21} fill="#f0f9ff" fontSize="11" fontWeight="700">
                    {truncateSvgText(node.shortLabel, 15)}
                  </text>
                  <text x="44" y={y + 40} fill="#7dd3fc" fontSize="9.5">
                    {truncateSvgText(ov?.statusBadge ?? '입력', 18)}
                  </text>
                </g>
              );
            })}
            <g>
              <rect
                x="34"
                y="278"
                width="138"
                height="110"
                rx="6"
                fill="#060f1e"
                stroke="#1e3a5f"
                strokeDasharray="3 2"
              />
              <text x="44" y="296" fill="#94a3b8" fontSize="9.5" fontWeight="600">
                유니버스 · 입력 필드
              </text>
              {l1Items.slice(0, 4).map((item, idx) => (
                <text key={`${item}-${idx}`} x="44" y={316 + idx * 18} fill="#cbd5e1" fontSize="9.5">
                  • {truncateSvgText(item, 17)}
                </text>
              ))}
            </g>

            {/* L2: 지표 · SignalSpec 블록 */}
            {l2Nodes.map((node, idx) => {
              const y = 56 + idx * 72;
              return (
                <g
                  key={node.id}
                  className="ontology-svg-node"
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectNode(node.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectNode(node.id);
                    }
                  }}
                >
                  <rect
                    x="214"
                    y={y}
                    width="138"
                    height="58"
                    rx="6"
                    fill="#081a24"
                    stroke={selectedNodeId === node.id ? '#ffffff' : '#34d399'}
                    strokeWidth={selectedNodeId === node.id ? 2 : 1.1}
                  />
                  <text x="224" y={y + 21} fill="#ecfdf5" fontSize="11" fontWeight="700">
                    {truncateSvgText(node.shortLabel, 15)}
                  </text>
                  <text x="224" y={y + 40} fill="#6ee7b7" fontSize="9.5">
                    {truncateSvgText(strategyGraph.nodeOverlays[node.id]?.statusBadge ?? '지표', 18)}
                  </text>
                </g>
              );
            })}
            <g>
              <rect
                x="214"
                y="278"
                width="138"
                height="110"
                rx="6"
                fill="#060f1e"
                stroke="#1d4039"
                strokeDasharray="3 2"
              />
              <text x="224" y="296" fill="#94a3b8" fontSize="9.5" fontWeight="600">
                산출 지표 시그니처
              </text>
              {l2Items.slice(0, 4).map((ind, idx) => (
                <text key={`${ind}-${idx}`} x="224" y={316 + idx * 18} fill="#a7f3d0" fontSize="9.5">
                  • {truncateSvgText(ind, 17)}
                </text>
              ))}
            </g>

            {/* L3: 중앙 전략 코어 IC 블록 */}
            {defaultSubject && (
              <g
                className="ontology-svg-node"
                role="button"
                tabIndex={0}
                onClick={() => onSelectNode(defaultSubject.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectNode(defaultSubject.id);
                  }
                }}
              >
                <rect
                  x="394"
                  y="56"
                  width="172"
                  height="220"
                  rx="9"
                  fill="#101530"
                  stroke={subjectStroke}
                  strokeWidth="2.2"
                />
                <circle
                  cx="550"
                  cy="74"
                  r="5"
                  fill={detail?.isLiveActive ? '#34d399' : '#38bdf8'}
                />
                <text x="406" y="78" fill="#c4b5fd" fontSize="9.5" fontWeight="700">
                  {truncateSvgText(detail?.familyLabel ?? 'L3 전략 코어', 20)}
                </text>
                <text x="406" y="102" fill="#ffffff" fontSize="12.5" fontWeight="700">
                  {truncateSvgText(defaultSubject.label, 18)}
                </text>
                <text x="406" y="120" fill="#94a3b8" fontSize="9.5" fontFamily="monospace">
                  ID: {truncateSvgText(detail?.displayId ?? defaultSubject.id, 20)}
                </text>
                <line x1="406" y1="132" x2="554" y2="132" stroke="#2d3a64" strokeWidth="1" />
                <text x="406" y="150" fill="#94a3b8" fontSize="9.5" fontWeight="600">
                  핵심 파라미터 (읽기 전용)
                </text>
                {l3Params.map((param, idx) => (
                  <g key={`${param.label}-${idx}`}>
                    <text x="406" y={170 + idx * 24} fill="#94a3b8" fontSize="9">
                      {truncateSvgText(param.label, 12)}
                    </text>
                    <text
                      x="554"
                      y={170 + idx * 24}
                      fill="#f8fafc"
                      fontSize="9.5"
                      fontWeight="600"
                      textAnchor="end"
                    >
                      {truncateSvgText(param.value, 14)}
                    </text>
                  </g>
                ))}
              </g>
            )}

            {/* 5거래일 선택 일자 상태 카드 (L3 하단) */}
            <g>
              <rect
                x="394"
                y="290"
                width="172"
                height="98"
                rx="6"
                fill="#071124"
                stroke={dayHasSignal ? '#34d399' : '#334155'}
                strokeWidth="1.2"
              />
              <text x="406" y="310" fill="#7dd3fc" fontSize="9.5" fontWeight="700">
                KRX 타임라인 · {currentDay?.day ?? '최근 5거래일'}
              </text>
              <text x="406" y="330" fill="#f1f5f9" fontSize="10.5" fontWeight="600">
                {dayHasSignal
                  ? presentationMode
                    ? '관측 신호 ••건 (마스킹)'
                    : `관측 신호 ${currentDay?.signals.length ?? 0}건`
                  : '관측 신호 없음 (빈 칸)'}
              </text>
              <text x="406" y="350" fill="#94a3b8" fontSize="9">
                {dayHasSignal && currentDay?.signals[0]
                  ? truncateSvgText(
                      `${currentDay.signals[0].strategyLabel} · ${currentDay.signals[0].signalLabel}`,
                      22,
                    )
                  : 'evaluations[] · SignalBook 연동'}
              </text>
              <text x="406" y="370" fill="#64748b" fontSize="8.5">
                {presentationMode ? '프레젠테이션 마스킹 활성' : '실시간 3초 폴링 읽기 전용'}
              </text>
            </g>

            {/* L4: 호환성 · 리스크 가드레일 게이트 */}
            {l4Checks.slice(0, 3).map((chk, idx) => {
              const y = 56 + idx * 74;
              return (
                <g key={chk.label}>
                  <rect
                    x="608"
                    y={y}
                    width="142"
                    height="60"
                    rx="6"
                    fill="#161423"
                    stroke={chk.ok ? '#34d399' : '#fbbf24'}
                    strokeWidth="1.25"
                  />
                  <text x="618" y={y + 22} fill="#f8fafc" fontSize="10" fontWeight="700">
                    {truncateSvgText(chk.label, 17)}
                  </text>
                  <text
                    x="618"
                    y={y + 42}
                    fill={chk.ok ? '#6ee7b7' : '#fde68a'}
                    fontSize="9.5"
                    fontWeight="600"
                  >
                    {truncateSvgText(chk.text, 18)}
                  </text>
                </g>
              );
            })}
            <g
              className="ontology-svg-node"
              role="button"
              tabIndex={0}
              onClick={() => onSelectNode('sl-l4-effective-limits')}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectNode('sl-l4-effective-limits');
                }
              }}
            >
              <rect
                x="608"
                y="284"
                width="142"
                height="104"
                rx="6"
                fill="#190e1d"
                stroke="#f59e0b"
                strokeWidth="1.3"
              />
              <text x="618" y="304" fill="#fde68a" fontSize="10" fontWeight="700">
                A군 가드레일 15종
              </text>
              <text x="618" y="324" fill="#cbd5e1" fontSize="9">
                • 손절·청산 5종
              </text>
              <text x="618" y="342" fill="#cbd5e1" fontSize="9">
                • 노출·레짐 5종
              </text>
              <text x="618" y="360" fill="#cbd5e1" fontSize="9">
                • 시장·체결 5종
              </text>
              <text x="618" y="378" fill="#fb7185" fontSize="8.5" fontWeight="600">
                Fail-Closed 공통 적용
              </text>
            </g>

            {/* L5: 주문 · 원장 경로(표시 전용) + Plane L 영구 잠금 실드 */}
            {l5Nodes.map((node, idx) => {
              const y = 56 + idx * 82;
              const ov = strategyGraph.nodeOverlays[node.id];
              return (
                <g
                  key={node.id}
                  className="ontology-svg-node"
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectNode(node.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectNode(node.id);
                    }
                  }}
                >
                  <rect
                    x="792"
                    y={y}
                    width="136"
                    height="68"
                    rx="6"
                    fill="#191021"
                    stroke={selectedNodeId === node.id ? '#ffffff' : '#fb7185'}
                    strokeWidth={selectedNodeId === node.id ? 2 : 1.2}
                  />
                  <text x="802" y={y + 22} fill="#ffe4e6" fontSize="10.5" fontWeight="700">
                    {truncateSvgText(node.shortLabel, 15)}
                  </text>
                  <text x="802" y={y + 40} fill="#fda4af" fontSize="9">
                    {truncateSvgText(ov?.statusBadge ?? '표시 전용', 18)}
                  </text>
                  <text x="802" y={y + 56} fill="#94a3b8" fontSize="8.5">
                    표시 전용 · 변경 API 0건
                  </text>
                </g>
              );
            })}

            {/* Plane L 영구 잠금 하드웨어 브레이커 */}
            <g>
              <rect
                x="792"
                y="236"
                width="136"
                height="152"
                rx="8"
                fill="rgba(136, 19, 55, 0.36)"
                stroke="#fb7185"
                strokeWidth="1.8"
                strokeDasharray="5 3"
              />
              <text x="860" y="270" fill="#fda4af" fontSize="11" fontWeight="700" textAnchor="middle">
                HARD GATE
              </text>
              <text x="860" y="294" fill="#ffffff" fontSize="12" fontWeight="700" textAnchor="middle">
                Plane L 실거래
              </text>
              <text x="860" y="316" fill="#fda4af" fontSize="11" fontWeight="700" textAnchor="middle">
                영구 잠금 (0건)
              </text>
              <text x="860" y="344" fill="#fecdd3" fontSize="9" textAnchor="middle">
                실주문 경로 코드 부재
              </text>
              <text x="860" y="362" fill="#fecdd3" fontSize="9" textAnchor="middle">
                POST/PUT/DELETE 0건
              </text>
            </g>
          </svg>
        </div>

        <div className="ontology-micro-2d-foot">
          <span>
            <ShieldCheck size={13} aria-hidden="true" />
            각 회로 블록을 클릭하면 우측 인스펙터에서 파라미터·가드레일·호환 상세를 확인할 수 있습니다.
          </span>
          <span>
            {presentationMode ? '프레젠테이션 마스킹 100% 적용' : 'SVG 벡터 정밀 모드 (WebGPU·WebGL2·2.5D 공통)'}
          </span>
        </div>
      </div>
    );
  }

  // 시스템 렌즈 2D SVG 회로도 모드
  const sysMap = new Map(systemNodes.map(n => [n.id, n]));
  const focusNode =
    (selectedNodeId ? sysMap.get(selectedNodeId) : null) ??
    sysMap.get('order-state-machine') ??
    systemNodes[0];
  const incomingLinks = systemLinks.filter(l => l.target === focusNode?.id).slice(0, 4);
  const outgoingLinks = systemLinks.filter(l => l.source === focusNode?.id).slice(0, 4);
  const hardGates = systemNodes.filter(n => n.isHardGate).slice(0, 4);

  return (
    <div
      className="ontology-micro-2d"
      data-testid="ontology-micro-2d-view"
      data-renderer="micro-2d-svg"
    >
      <div className="ontology-micro-2d-head">
        <div className="ontology-micro-2d-title">
          <Cpu size={15} aria-hidden="true" />
          <div>
            <strong>시스템 2D 정밀 회로도 (Semantic LOD · Micro)</strong>
            <small>
              {focusNode ? `${focusNode.label} 기준 입출력 1홉 배선 · 4대 Hard Gate` : '시스템 인과 회로도'}
            </small>
          </div>
        </div>
        <button
          type="button"
          className="ontology-btn"
          data-testid="ontology-micro-back-3d"
          onClick={onBackTo3D}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          <span>3D 디오라마 복귀</span>
        </button>
      </div>

      <div className="ontology-micro-svg-wrap">
        <svg
          viewBox="0 0 960 380"
          className="ontology-micro-svg"
          role="img"
          aria-label="시스템 아키텍처 선택 노드 2D 정밀 회로도"
          data-testid="ontology-micro-2d-svg"
        >
          <rect x="0" y="0" width="960" height="380" fill="#050b16" />

          {/* 상류 입력 노드 */}
          <text x="36" y="34" fill="#38bdf8" fontSize="11.5" fontWeight="700">
            상류 입력 (Incoming)
          </text>
          {incomingLinks.map((l, idx) => {
            const src = sysMap.get(l.source);
            const y = 54 + idx * 72;
            return (
              <g
                key={l.id}
                className="ontology-svg-node"
                role="button"
                tabIndex={0}
                onClick={() => src && onSelectNode(src.id)}
              >
                <rect x="30" y={y} width="210" height="54" rx="6" fill="#0a162a" stroke="#38bdf8" />
                <text x="42" y={y + 22} fill="#f0f9ff" fontSize="11" fontWeight="700">
                  {truncateSvgText(src?.label ?? l.source, 20)}
                </text>
                <text x="42" y={y + 40} fill="#7dd3fc" fontSize="9.5">
                  [{src?.layer}] {l.relation}
                </text>
                <line x1="240" y1={y + 27} x2="345" y2="178" stroke="#38bdf8" strokeOpacity="0.6" strokeWidth="1.5" />
              </g>
            );
          })}

          {/* 중앙 포커스 노드 */}
          {focusNode && (
            <g>
              <rect x="348" y="88" width="244" height="184" rx="10" fill="#0e1b33" stroke="#34d399" strokeWidth="2.2" />
              <text x="364" y="114" fill="#6ee7b7" fontSize="10" fontWeight="700">
                {focusNode.layer} · {focusNode.role.toUpperCase()}
              </text>
              <text x="364" y="140" fill="#ffffff" fontSize="14" fontWeight="700">
                {truncateSvgText(focusNode.label, 18)}
              </text>
              <text x="364" y="164" fill="#7dd3fc" fontSize="10.5">
                상태: {telemetry.nodeOverlays[focusNode.id]?.statusBadge ?? '정상'}
              </text>
              {(telemetry.nodeOverlays[focusNode.id]?.metrics ?? []).slice(0, 3).map((m, idx) => (
                <text key={m.label} x="364" y={194 + idx * 22} fill="#cbd5e1" fontSize="10">
                  • {m.label}: {truncateSvgText(m.value, 18)}
                </text>
              ))}
            </g>
          )}

          {/* 하류 출력 노드 */}
          <text x="706" y="34" fill="#c084fc" fontSize="11.5" fontWeight="700">
            하류 출력 (Outgoing)
          </text>
          {outgoingLinks.map((l, idx) => {
            const dst = sysMap.get(l.target);
            const y = 54 + idx * 72;
            return (
              <g
                key={l.id}
                className="ontology-svg-node"
                role="button"
                tabIndex={0}
                onClick={() => dst && onSelectNode(dst.id)}
              >
                <line x1="592" y1="178" x2="698" y2={y + 27} stroke="#c084fc" strokeOpacity="0.6" strokeWidth="1.5" />
                <rect x="700" y={y} width="230" height="54" rx="6" fill="#13122a" stroke="#c084fc" />
                <text x="712" y={y + 22} fill="#f5f3ff" fontSize="11" fontWeight="700">
                  {truncateSvgText(dst?.label ?? l.target, 20)}
                </text>
                <text x="712" y={y + 40} fill="#d8b4fe" fontSize="9.5">
                  [{dst?.layer}] {l.relation}
                </text>
              </g>
            );
          })}

          {/* 하단 4대 Hard Gate 바 */}
          {hardGates.map((gate, idx) => {
            const x = 30 + idx * 228;
            return (
              <g
                key={gate.id}
                className="ontology-svg-node"
                role="button"
                tabIndex={0}
                onClick={() => onSelectNode(gate.id)}
              >
                <rect x={x} y="314" width="214" height="48" rx="6" fill="rgba(136,19,55,0.28)" stroke="#fb7185" />
                <text x={x + 12} y="335" fill="#ffe4e6" fontSize="10" fontWeight="700">
                  GATE · {truncateSvgText(gate.shortLabel, 16)}
                </text>
                <text x={x + 12} y="352" fill="#fda4af" fontSize="9">
                  {telemetry.nodeOverlays[gate.id]?.statusBadge ?? 'Fail-Closed'}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
