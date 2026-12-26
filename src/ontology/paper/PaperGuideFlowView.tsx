/**
 * `/ontology?lens=paper` 기본 2D 대화형 단계별 사용 흐름도 뷰 (`PaperGuideFlowView`).
 *
 * - `?lens=paper` 진입 또는 `모의매매 사용법` 탭 선택 시 기본으로 열리며,
 *   원클릭 버튼으로 3D/4D 5층 입체 지도(`WebGPU+TSL → WebGL2+TSL → 2.5D Canvas`)와 매끄럽게 전환된다.
 * - 초보자가 3초 안에 순서·두 갈래 길(자동 vs 수동)·수동 소켓 충돌 경고·실시간 막힘 진단·4D 가상 상황을 읽을 수 있도록 설계했다.
 * - 100% 읽기 전용이며 변이 HTTP 요청을 0건 유지한다.
 */
import { AlertTriangle, ArrowDown, ArrowRight, Box, CheckCircle2, Lock, ShieldAlert, Sparkles } from 'lucide-react';
import type {
  FourDCalloutPin,
  LiveHealthTone,
  OntologyLayerId,
  PaperFourDMode,
  PaperLensGraph,
  PaperScenario,
  PaperScenarioStage,
} from '../types';

export interface PaperGuideFlowViewProps {
  graph: PaperLensGraph;
  selectedNodeId: string | null;
  fourDMode: PaperFourDMode;
  activeScenario: PaperScenario;
  activeStage: PaperScenarioStage;
  activeNodeIds: ReadonlySet<string>;
  activeLinkIds: ReadonlySet<string>;
  callouts: readonly FourDCalloutPin[];
  presentationMode: boolean;
  reducedMotion: boolean;
  onSelectNode: (nodeId: string) => void;
  onNavigate: (to: string) => void;
  onSwitchTo3D: () => void;
}

const TONE_COLOR: Record<LiveHealthTone, string> = {
  healthy: '#38bdf8',
  active: '#34d399',
  warning: '#fbbf24',
  alert: '#f87171',
  locked: '#fb7185',
};

interface SvgNodePos {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  sub: string;
  layer: OntologyLayerId;
}

/** 2D SVG 5단계 흐름도 고정 좌표 (viewBox 0 0 980 556 · 겹침 0건 · 초보자 고가독성). */
const SVG_NODES: readonly SvgNodePos[] = [
  // Row 1 (L1)
  { id: 'pl-kis-credentials', x: 112, y: 24, w: 230, h: 64, title: 'KIS 모의 연결·자격증명', sub: '/settings 모의 키 신호등', layer: 'L1' },
  { id: 'pl-account-freshness', x: 382, y: 24, w: 256, h: 64, title: '모의 계좌 (조회 전/최신)', sub: '처음엔 수동 조회 전이 정상', layer: 'L1' },
  { id: 'pl-market-quote', x: 678, y: 24, w: 278, h: 64, title: '시세·일봉 조회 (6자리)', sub: '수동 주문 전 현재가 선행 필수', layer: 'L1' },

  // Row 2 (L2)
  { id: 'pl-global-risk', x: 112, y: 130, w: 196, h: 64, title: '전역 한도 (/risk)', sub: '1차 바깥 안전 울타리', layer: 'L2' },
  { id: 'pl-autopilot-limits', x: 326, y: 130, w: 214, h: 64, title: '자율 실효 한도 (min)', sub: 'min(전역, 자율정책)', layer: 'L2' },
  { id: 'pl-signalbook-prep', x: 558, y: 130, w: 190, h: 64, title: 'SignalBook 후보', sub: '종목별 예산·진입가 배정', layer: 'L2' },
  { id: 'pl-manual-qty-limit', x: 766, y: 130, w: 190, h: 64, title: '수동 수량 한도', sub: 'paperManualMaxQty 상한', layer: 'L2' },

  // Row 3 (L3) — 두 갈래 길 + 소켓 충돌 경고
  { id: 'pl-track-a-shadow', x: 112, y: 242, w: 186, h: 68, title: '길 A · Shadow 관찰', sub: '주문 0건 · 가상 기록 관전', layer: 'L3' },
  { id: 'pl-track-a-autopilot', x: 314, y: 242, w: 206, h: 68, title: '길 A · KIS 모의 자동발주', sub: '평소 권장 · 가동/즉시해제', layer: 'L3' },
  { id: 'pl-realtime-socket', x: 536, y: 242, w: 202, h: 68, title: '실시간 소켓 (충돌 주의)', sub: '수동 ON → 자동 차단!', layer: 'L3' },
  { id: 'pl-track-b-manual', x: 754, y: 242, w: 202, h: 68, title: '길 B · 수동 모의주문', sub: '11게이트 해제 → 2단계 모달', layer: 'L3' },

  // Row 4 (L4)
  { id: 'pl-order-receipt-vs-fill', x: 112, y: 358, w: 196, h: 64, title: '주문 접수 ≠ 체결 완료', sub: 'accepted → filled 구분', layer: 'L4' },
  { id: 'pl-ledger-vs-broker', x: 326, y: 358, w: 214, h: 64, title: '앱 원장 ↔ KIS 대조', sub: '기록장과 증권사 영수증 비교', layer: 'L4' },
  { id: 'pl-chart-holdings', x: 558, y: 358, w: 190, h: 64, title: '보유·차트 체결 마커', sub: '샹들리에 추적손절선 확인', layer: 'L4' },
  { id: 'pl-cancel-409-boundary', x: 766, y: 358, w: 190, h: 64, title: '잔량 취소 409 경계', sub: '일반 VTS 비활성 · cancelProbe', layer: 'L4' },

  // Row 5 (L5)
  { id: 'pl-instant-disarm', x: 112, y: 466, w: 196, h: 64, title: '언제든 즉시 해제', sub: '1클릭 신규 매수 멈춤', layer: 'L5' },
  { id: 'pl-auto-halt-5', x: 326, y: 466, w: 214, h: 64, title: '5종 자동 정지 · 래치', sub: '긴급정지·불명·달력·대조·인증', layer: 'L5' },
  { id: 'pl-unknown-recovery', x: 558, y: 466, w: 190, h: 64, title: '불명 복구 2단계', sub: '1.조회(inspect) → 2.연결', layer: 'L5' },
  { id: 'pl-plane-l-lock', x: 766, y: 466, w: 190, h: 64, title: '실거래(Plane L) 잠금', sub: '실제 돈 0원 영구 차단', layer: 'L5' },
];

const SVG_NODE_POS_MAP = new Map(SVG_NODES.map(n => [n.id, n]));

const LAYER_BANDS: readonly { id: OntologyLayerId; step: string; label: string; y: number; h: number; accent: string }[] = [
  { id: 'L1', step: '1단계', label: '연결·계좌', y: 14, h: 86, accent: '#38bdf8' },
  { id: 'L2', step: '2단계', label: '3중 한도', y: 120, h: 86, accent: '#34d399' },
  { id: 'L3', step: '3단계', label: '자동/수동', y: 230, h: 92, accent: '#a78bfa' },
  { id: 'L4', step: '4단계', label: '체결·원장', y: 348, h: 86, accent: '#f59e0b' },
  { id: 'L5', step: '5단계', label: '정지·복구', y: 456, h: 86, accent: '#fb7185' },
];

function truncateLabel(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** 모의매매 초보자 기본 2D 대화형 단계별 사용 흐름도 컴포넌트. */
export function PaperGuideFlowView(props: PaperGuideFlowViewProps) {
  const {
    graph,
    selectedNodeId,
    fourDMode,
    activeScenario,
    activeStage,
    activeNodeIds,
    activeLinkIds,
    callouts,
    presentationMode,
    reducedMotion,
    onSelectNode,
    onNavigate,
    onSwitchTo3D,
  } = props;

  const { diagnosis, links, nodeOverlays } = graph;
  const calloutByNodeId = new Map(callouts.map(c => [c.nodeId, c]));
  const isScenarioActive = fourDMode === 'scenario';

  return (
    <div className="paper-guide-2d" data-testid="paper-guide-2d-view">
      {/* 상단 헤더 + 3D/4D 입체 지도 원클릭 전환 */}
      <div className="paper-guide-head">
        <div className="paper-guide-head-copy">
          <span className="paper-guide-kicker">
            초보자 기본 2D 사용 흐름도 · 5단계(L1~L5)
          </span>
          <h2>KIS 모의매매 한눈에 따라하기</h2>
          <p>
            위(1단계 준비)에서 아래(5단계 안전 복구) 순서로 읽고, 원하는 카드나 도형 박스를 누르면 우측에 쉬운 설명과 바로 이동 버튼이 열립니다.
          </p>
        </div>
        <div className="paper-guide-head-actions">
          <span className="ontology-micro-lock-pill">
            <Lock size={12} aria-hidden="true" />
            <span>실거래(Plane L) 0원 영구 잠금</span>
          </span>
          <button
            type="button"
            className="ontology-primary-btn"
            data-testid="paper-lens-switch-to-3d"
            onClick={onSwitchTo3D}
          >
            <Box size={14} aria-hidden="true" />
            <span>3D/4D 입체 지도로 보기</span>
          </button>
        </div>
      </div>

      {/* 실시간 막힘 진단 카드 ("지금 내 화면 상태 → 다음에 누를 곳") + 소켓 충돌 경고 배지 */}
      <div className="paper-diagnosis-strip">
        <section
          className={`paper-diagnosis-card tone-${diagnosis.headlineTone}`}
          data-testid="paper-diagnosis-card"
          aria-label="실시간 막힘 진단 카드"
        >
          <div className="paper-diagnosis-card-head">
            <span className={`ontology-status-chip tone-${diagnosis.headlineTone}`}>
              지금 내 화면 상태 · {diagnosis.headlineBadge}
            </span>
            <div className="paper-diagnosis-badges">
              {diagnosis.accountBalanceUnqueried && (
                <span className="paper-unqueried-pill" data-testid="paper-balance-unqueried-badge">
                  계좌 잔고: 수동 조회 전
                </span>
              )}
              {diagnosis.paperOrdersUnqueried && (
                <span className="paper-unqueried-pill" data-testid="paper-orders-unqueried-badge">
                  당일 주문: 수동 조회 전
                </span>
              )}
            </div>
          </div>
          <p className="paper-diagnosis-now">{diagnosis.headlineNow}</p>
          <div className="paper-diagnosis-footer">
            <span className="paper-diagnosis-meta">
              운용 단계: <strong>{diagnosis.phaseLabel}</strong> · 모드: <strong>{diagnosis.executionModeLabel}</strong>
              {' · '}<strong>{diagnosis.armStatusLabel}</strong> · <strong>{diagnosis.newBuyStatusLabel}</strong>
            </span>
            <button
              type="button"
              className="ontology-btn active"
              data-testid="paper-diagnosis-next-btn"
              onClick={() => onNavigate(diagnosis.headlineNextHref)}
            >
              <span>다음에 누를 곳: {diagnosis.headlineNextLabel}</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
          {presentationMode && (
            <p className="paper-mask-caption" data-testid="paper-guide-mask-notice">
              발표 마스킹은 현재 온톨로지 화면에만 적용됩니다. /paper로 이동하면 실제 모의 수치가 표시되니 주의하세요.
            </p>
          )}
        </section>

        <section
          className={`paper-socket-conflict-card${diagnosis.socketConflict.conflictActive ? ' is-conflict' : ''}`}
          data-testid="paper-socket-conflict-badge"
          aria-label="자동매매 수동 실시간 소켓 충돌 주의"
        >
          <div className="paper-socket-conflict-head">
            {diagnosis.socketConflict.conflictActive ? (
              <ShieldAlert size={16} aria-hidden="true" />
            ) : (
              <AlertTriangle size={15} aria-hidden="true" />
            )}
            <strong>{diagnosis.socketConflict.badgeText}</strong>
          </div>
          <p>{diagnosis.socketConflict.explanation}</p>
          <div className="paper-socket-conflict-foot">
            <span>현재 점유: <strong>{diagnosis.socketConflict.ownerLabel}</strong></span>
            <button
              type="button"
              className="ontology-btn"
              data-testid="paper-socket-conflict-jump"
              onClick={() => onNavigate(diagnosis.socketConflict.actionHref)}
            >
              <span>{diagnosis.socketConflict.actionLabel}</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>
        </section>
      </div>

      {/* 4D 가상 상황 재생 활성 해설 콜아웃 배너 */}
      {isScenarioActive && (
        <section
          className="paper-4d-callout-banner"
          data-testid="paper-4d-callout-banner"
          aria-label="4D 가상 상황 단계 해설"
        >
          <div className="paper-4d-callout-head">
            <span className="ontology-phase-badge">
              <Sparkles size={12} aria-hidden="true" />
              {activeScenario.shortTitle} · {activeStage.stepLabel}
            </span>
            <strong>{activeStage.title}</strong>
          </div>
          <p>{activeStage.beginnerNarrative}</p>
          <div className="paper-4d-callout-foot">
            <span className="paper-4d-readonly-note">
              가상 상황 재생 (읽기 전용 · 주문/변경 API 호출 0건)
            </span>
            <button
              type="button"
              className="ontology-btn active"
              data-testid="paper-4d-callout-jump"
              onClick={() => onNavigate(activeStage.actionHref)}
            >
              <span>{activeStage.actionLabel}</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* 2D 대화형 SVG 5단계 사용 흐름도 (데스크톱/태블릿 · role="group"으로 대화형 노드 ARIA 정합화) */}
      <div className="paper-2d-svg-wrap">
        <svg
          className="paper-2d-svg"
          viewBox="0 0 980 556"
          role="group"
          aria-label="KIS 모의매매 초보자 5단계 사용 흐름도 (2D SVG)"
          data-testid="paper-2d-flow-svg"
        >
          <defs>
            <marker
              id="paper-arrow-default"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569" />
            </marker>
            <marker
              id="paper-arrow-active"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
            </marker>
            <marker
              id="paper-arrow-conflict"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#f87171" />
            </marker>
          </defs>

          {/* 배경 5단계 층 레인 */}
          {LAYER_BANDS.map(band => (
            <g key={band.id}>
              <rect
                x={10}
                y={band.y}
                width={960}
                height={band.h}
                rx={10}
                fill="rgba(11, 21, 39, 0.78)"
                stroke={band.accent}
                strokeOpacity={0.32}
                strokeWidth={1}
              />
              <rect
                x={16}
                y={band.y + 10}
                width={84}
                height={band.h - 20}
                rx={7}
                fill="rgba(15, 23, 42, 0.92)"
                stroke={band.accent}
                strokeOpacity={0.65}
                strokeWidth={1}
              />
              <text
                x={58}
                y={band.y + 34}
                textAnchor="middle"
                fill={band.accent}
                fontSize={12}
                fontWeight={700}
              >
                {band.step} ({band.id})
              </text>
              <text
                x={58}
                y={band.y + 54}
                textAnchor="middle"
                fill="#cbd5e1"
                fontSize={10.5}
              >
                {band.label}
              </text>
            </g>
          ))}

          {/* 흐름 연결선 (Focus + Context + 4D 활성 경로 강조 + 소켓 충돌 적색 강조) */}
          {links.map(link => {
            const from = SVG_NODE_POS_MAP.get(link.source);
            const to = SVG_NODE_POS_MAP.get(link.target);
            if (!from || !to) return null;

            const isConflictLink = link.id === 'pl-link-socket-conflict-ap';
            const isHighlighted =
              activeLinkIds.has(link.id) ||
              (selectedNodeId !== null && (link.source === selectedNodeId || link.target === selectedNodeId));
            const isDimmed = (isScenarioActive || selectedNodeId !== null) && !isHighlighted && !isConflictLink;

            const sameRow = Math.abs(from.y - to.y) < 15;
            const goingDown = to.y > from.y;
            const x1 = sameRow ? (to.x > from.x ? from.x + from.w : from.x) : from.x + from.w / 2;
            const y1 = sameRow ? from.y + from.h / 2 : goingDown ? from.y + from.h : from.y;
            const x2 = sameRow ? (to.x > from.x ? to.x : to.x + to.w) : to.x + to.w / 2;
            const y2 = sameRow ? to.y + to.h / 2 : goingDown ? to.y : to.y + to.h;

            const midY = (y1 + y2) / 2;
            const d = sameRow
              ? `M ${x1} ${y1} L ${x2} ${y2}`
              : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;

            const stroke = isConflictLink
              ? '#f87171'
              : isHighlighted
                ? '#38bdf8'
                : link.isBackbone
                  ? '#475569'
                  : '#334155';
            const markerEnd = isConflictLink
              ? 'url(#paper-arrow-conflict)'
              : isHighlighted
                ? 'url(#paper-arrow-active)'
                : 'url(#paper-arrow-default)';

            return (
              <path
                key={link.id}
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={isConflictLink ? 2.4 : isHighlighted ? 2.6 : 1.3}
                strokeOpacity={isDimmed ? 0.16 : isHighlighted || isConflictLink ? 0.95 : 0.52}
                strokeDasharray={isConflictLink ? '5 3' : undefined}
                markerEnd={markerEnd}
                className={
                  isHighlighted && !reducedMotion ? 'ontology-svg-bus is-animated' : undefined
                }
              />
            );
          })}

          {/* 클릭 가능한 19개 단계 박스 */}
          {SVG_NODES.map(pos => {
            const overlay = nodeOverlays[pos.id];
            const toneColor = TONE_COLOR[overlay?.tone ?? 'healthy'];
            const isSelected = selectedNodeId === pos.id;
            const isActive = activeNodeIds.has(pos.id);
            const isDimmed = isScenarioActive && !isActive && !isSelected;
            const pin = calloutByNodeId.get(pos.id);
            const badgeText = truncateLabel(overlay?.statusBadge ?? pos.layer, 22);

            return (
              <g
                key={pos.id}
                className="ontology-svg-node"
                data-testid={`paper-svg-node-${pos.id}`}
                role="button"
                tabIndex={0}
                aria-label={`${pos.title} (${badgeText})`}
                onClick={() => onSelectNode(pos.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectNode(pos.id);
                  }
                }}
                opacity={isDimmed ? 0.34 : 1}
              >
                <rect
                  x={pos.x}
                  y={pos.y}
                  width={pos.w}
                  height={pos.h}
                  rx={8}
                  fill={isSelected ? 'rgba(14, 165, 233, 0.24)' : isActive ? 'rgba(56, 189, 248, 0.16)' : '#0a1426'}
                  stroke={isSelected ? '#38bdf8' : isActive ? '#7dd3fc' : toneColor}
                  strokeWidth={isSelected || isActive ? 2.2 : 1.2}
                />
                <circle cx={pos.x + 13} cy={pos.y + 19} r={4.5} fill={toneColor} />
                <text
                  x={pos.x + 24}
                  y={pos.y + 23}
                  fill="#f8fafc"
                  fontSize={12.2}
                  fontWeight={700}
                >
                  {truncateLabel(pos.title, 18)}
                </text>
                <text
                  x={pos.x + 12}
                  y={pos.y + 42}
                  fill="#cbd5e1"
                  fontSize={10.5}
                >
                  {truncateLabel(pos.sub, 22)}
                </text>
                <text
                  x={pos.x + 12}
                  y={pos.y + pos.h - 7}
                  fill={toneColor}
                  fontSize={10.2}
                  fontWeight={600}
                >
                  {badgeText}
                </text>

                {/* 4D 시나리오 단계 콜아웃 배지 */}
                {pin && (
                  <g>
                    <rect
                      x={pos.x + pos.w - 86}
                      y={pos.y - 10}
                      width={84}
                      height={18}
                      rx={9}
                      fill={
                        pin.tone === 'danger'
                          ? '#dc2626'
                          : pin.tone === 'warning'
                            ? '#d97706'
                            : pin.tone === 'shield'
                              ? '#be123c'
                              : pin.tone === 'recovery'
                                ? '#059669'
                                : '#0284c7'
                      }
                    />
                    <text
                      x={pos.x + pos.w - 44}
                      y={pos.y + 2}
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize={9.5}
                      fontWeight={700}
                    >
                      {truncateLabel(pin.badge, 11)}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* 모바일(<=700px) 고가독성 세로 단계 흐름도 (980px SVG 축소 대신 선명한 반응형 단계·화살표 제공) */}
      <div className="paper-mobile-flow" data-testid="paper-mobile-flow" aria-label="모바일 세로 5단계 모의매매 사용 흐름도">
        {LAYER_BANDS.map((band, bandIdx) => {
          const bandNodes = SVG_NODES.filter(n => n.layer === band.id);
          return (
            <div key={band.id} className="paper-mobile-stage-wrap">
              <div className="paper-mobile-stage" style={{ borderColor: `${band.accent}77` }}>
                <div className="paper-mobile-stage-head">
                  <span className="paper-step-num" style={{ color: band.accent }}>
                    {band.step} ({band.id})
                  </span>
                  <strong>{band.label}</strong>
                </div>
                <div className="paper-mobile-nodes">
                  {bandNodes.map(pos => {
                    const overlay = nodeOverlays[pos.id];
                    const toneColor = TONE_COLOR[overlay?.tone ?? 'healthy'];
                    const isSelected = selectedNodeId === pos.id;
                    const isActive = activeNodeIds.has(pos.id);
                    const pin = calloutByNodeId.get(pos.id);
                    return (
                      <button
                        key={pos.id}
                        type="button"
                        className={`paper-mobile-node-btn${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                        data-testid={`paper-mobile-node-${pos.id}`}
                        aria-pressed={isSelected}
                        onClick={() => onSelectNode(pos.id)}
                      >
                        <span className="paper-mobile-node-head">
                          <span className="paper-mobile-dot" style={{ background: toneColor }} aria-hidden="true" />
                          <strong>{pos.title}</strong>
                          {pin && <span className="paper-mobile-pin">{pin.badge}</span>}
                        </span>
                        <span className="paper-mobile-node-sub">{pos.sub}</span>
                        <span className="paper-mobile-node-status" style={{ color: toneColor }}>
                          {overlay?.statusBadge ?? pos.layer}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
              {bandIdx < LAYER_BANDS.length - 1 && (
                <div className="paper-mobile-arrow" aria-hidden="true">
                  <ArrowDown size={15} />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 초보자 5단계 대화형 요약 카드 (1단계~5단계 · 실제 화면 용어 + 쉬운 번역 + /paper#... 바로 이동) */}
      <div className="paper-steps-grid" aria-label="초보자 5단계 사용 순서 카드">
        {diagnosis.steps.map(step => {
          const isStepSelected =
            selectedNodeId !== null &&
            graph.nodes.some(n => n.id === selectedNodeId && n.layer === step.layer);
          return (
            <article
              key={step.layer}
              className={`paper-step-card tone-${step.tone}${isStepSelected ? ' is-selected' : ''}`}
              data-testid={`paper-step-card-${step.layer}`}
            >
              <div className="paper-step-card-head">
                <button
                  type="button"
                  className="paper-step-select-btn"
                  onClick={() => onSelectNode(step.primaryNodeId)}
                >
                  <span className="paper-step-num">{step.stepNumber}단계 ({step.layer})</span>
                  <strong>{step.title}</strong>
                </button>
                <span className={`ontology-status-chip tone-${step.tone}`}>{step.statusBadge}</span>
              </div>

              <p className="paper-step-term">
                <span>화면 용어:</span> {step.uiTerm}
              </p>
              <p className="paper-step-plain">{step.plainTranslation}</p>
              <p className="paper-step-now">
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>{step.nowSummary}</span>
              </p>

              <div className="paper-step-highlights">
                {step.highlights.map(item => (
                  <div key={item.label} className="paper-step-metric">
                    <span>{item.label}</span>
                    <strong className={item.tone ? `tone-${item.tone}` : undefined}>{item.value}</strong>
                  </div>
                ))}
              </div>

              <div className="paper-step-actions">
                <button
                  type="button"
                  className="ontology-btn"
                  onClick={() => onSelectNode(step.primaryNodeId)}
                >
                  <span>상세 풀이 보기</span>
                </button>
                <button
                  type="button"
                  className="ontology-btn active"
                  data-testid={`paper-step-jump-${step.layer}`}
                  onClick={() => onNavigate(step.nextActionHref)}
                >
                  <span>{step.nextActionLabel}</span>
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
