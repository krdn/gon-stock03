/**
 * `/ontology?lens=dashboard` 기본 2D 대화형 총괄 관제 보드 (`DashboardControlBoardView`).
 *
 * - 진입 시 즉시 글씨와 인과가 선명한 2D 대화형 총괄 관제 보드(6단계 타임라인 · 5중 안전 방어막 ·
 *   KIS/DEMO 계좌 엄격 분리 · 반복 경보 인과 압축기 · 5층 SVG 흐름도 + 모바일 세로 카드 자동 전환)를 기본 오픈한다.
 * - 원클릭 버튼으로 5층 3D/4D 유리 데크 입체 지도와 상태를 동기화하며 상호 전환한다.
 * - 100% 프론트엔드 읽기 전용이며 변이 HTTP 요청을 0건 유지한다.
 */
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  BellRing,
  Box,
  Clock,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  DashboardFourDMode,
  DashboardLensGraph,
  DashboardScenario,
  DashboardScenarioStage,
  FourDCalloutPin,
  LiveHealthTone,
  LiveNodeOverlay,
  OntologyLayerId,
} from '../types';

export interface DashboardControlBoardViewProps {
  graph: DashboardLensGraph;
  /** 2D SVG 및 모바일 5층 도형에 적용할 노드 오버레이(4D 시나리오 재생 시 실계좌와 완전 격리된 가상 오버레이 사용). */
  canvasNodeOverlays?: Record<string, LiveNodeOverlay>;
  selectedNodeId: string | null;
  fourDMode: DashboardFourDMode;
  activeScenario: DashboardScenario;
  activeStage: DashboardScenarioStage;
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

/** 2D SVG 5층 대시보드 총괄 관제 고정 좌표 (viewBox 0 0 980 556 · 겹침 0건 · 텍스트 잘림 방지). */
const SVG_NODES: readonly SvgNodePos[] = [
  // Row 1 (L1) — 3 nodes (w: 274)
  { id: 'db-ws-rest-feed', x: 112, y: 22, w: 274, h: 64, title: 'KIS 실시간 소켓 / REST 원장', sub: '시세 신선도·60초 원장 대조', layer: 'L1' },
  { id: 'db-online-backup', x: 400, y: 22, w: 274, h: 64, title: '16:10 온라인 SQLite 백업', sub: '장 마감 원장 무결성 백업', layer: 'L1' },
  { id: 'db-alpha-scoring', x: 688, y: 22, w: 274, h: 64, title: '17:00 AI 알파 일일 채점', sub: 'Shadow 연구 전용 · 주문 0건', layer: 'L1' },

  // Row 2 (L2) — 4 nodes (w: 204)
  { id: 'db-stage-preopen-arm', x: 112, y: 128, w: 204, h: 64, title: '08:40 자동 무장', sub: '달력·열쇠·소켓 사전 점검', layer: 'L2' },
  { id: 'db-stage-open-eval', x: 328, y: 128, w: 204, h: 64, title: '09:00 장 개시·평가', sub: '실시간 구독·SignalBook 평가', layer: 'L2' },
  { id: 'db-stage-intraday-order', x: 544, y: 128, w: 204, h: 64, title: '장중 주문·5중 게이트', sub: '09:00~15:20 방어막 통과 실행', layer: 'L2' },
  { id: 'db-stage-close-reconcile', x: 760, y: 128, w: 204, h: 64, title: '15:30 장 마감 대조', sub: '앱 원장 ↔ KIS 체결 정산', layer: 'L2' },

  // Row 3 (L3) — 5 Hard Gate Shields (w: 162, gap: 10)
  { id: 'db-shield-kill-switch', x: 112, y: 238, w: 162, h: 72, title: '① 긴급정지', sub: 'Kill Switch', layer: 'L3' },
  { id: 'db-shield-buy-halt', x: 284, y: 238, w: 162, h: 72, title: '② 매수 차단', sub: 'executionBuyHalt', layer: 'L3' },
  { id: 'db-shield-protective-only', x: 456, y: 238, w: 162, h: 72, title: '③ 보호매도 전용', sub: 'protectiveOnlyLatch', layer: 'L3' },
  { id: 'db-shield-foreign-order', x: 628, y: 238, w: 162, h: 72, title: '④ 외부주문 차단', sub: 'foreignOrderBlock', layer: 'L3' },
  { id: 'db-shield-ws-rest', x: 800, y: 238, w: 162, h: 72, title: '⑤ 소켓·REST 막', sub: 'WS / REST 대조', layer: 'L3' },

  // Row 4 (L4) — 3 nodes (w: 274)
  { id: 'db-account-kis', x: 112, y: 356, w: 274, h: 64, title: 'KIS 모의 계좌 요약 (Plane P)', sub: '미조회 시 DEMO 폴백 금지', layer: 'L4' },
  { id: 'db-order-ledger', x: 400, y: 356, w: 274, h: 64, title: '앱 원장 · 미체결/불명 대조', sub: 'sending·unknown 0건 감시', layer: 'L4' },
  { id: 'db-account-demo', x: 688, y: 356, w: 274, h: 64, title: 'DEMO 합성 계좌 (Plane A)', sub: 'KIS 계좌와 데이터 엄격 분리', layer: 'L4' },

  // Row 5 (L5) — 3 nodes (w: 274)
  { id: 'db-alert-compressor', x: 112, y: 464, w: 274, h: 64, title: '반복 경보 인과 압축기', sub: '원인(×N) → 방어 → 권장 행동', layer: 'L5' },
  { id: 'db-command-hub', x: 400, y: 464, w: 274, h: 64, title: '대시보드 총괄 관제 홈', sub: '/dashboard 양방향 딥링크', layer: 'L5' },
  { id: 'db-plane-l-lock', x: 688, y: 464, w: 274, h: 64, title: '실거래 (Plane L) 영구 잠금', sub: '실제 현금 주문 경로 0건', layer: 'L5' },
];

const SVG_NODE_POS_MAP = new Map(SVG_NODES.map(n => [n.id, n]));

const LAYER_BANDS: readonly { id: OntologyLayerId; step: string; label: string; y: number; h: number; accent: string }[] = [
  { id: 'L1', step: '1층', label: '통신·백업', y: 12, h: 86, accent: '#38bdf8' },
  { id: 'L2', step: '2층', label: '하루 6단계', y: 118, h: 86, accent: '#34d399' },
  { id: 'L3', step: '3층', label: '5중 방어막', y: 226, h: 96, accent: '#a78bfa' },
  { id: 'L4', step: '4층', label: '계좌 분리', y: 346, h: 86, accent: '#f59e0b' },
  { id: 'L5', step: '5층', label: '경보·잠금', y: 454, h: 86, accent: '#fb7185' },
];

function truncateLabel(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** 대시보드 총괄 관제 2D 기본 대화형 보드 컴포넌트. */
export function DashboardControlBoardView(props: DashboardControlBoardViewProps) {
  const {
    graph,
    canvasNodeOverlays,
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

  const { diagnosis, links } = graph;
  const nodeOverlays = canvasNodeOverlays ?? graph.nodeOverlays;
  const calloutByNodeId = new Map(callouts.map(c => [c.nodeId, c]));
  const isScenarioActive = fourDMode === 'scenario';

  return (
    <div className="dash-lens-2d" data-testid="dashboard-control-2d-view">
      {/* 상단 헤더 + 현재 운용 단계 한 줄 번역 배지 + 3D/4D 원클릭 전환 */}
      <div className="dash-lens-head">
        <div className="dash-lens-head-copy">
          <span className="dash-lens-kicker">
            대시보드 총괄 관제 보드 · 2D 기본 뷰 (읽기 전용 · 변이 HTTP 0건)
          </span>
          <h2>하루 자동매매 · 5중 안전 방어막 · 경보 인과 총괄 관제</h2>
          <p>
            하루 6단계 운용 타임라인, 5중 안전 방어막, KIS 모의/DEMO 분리 계좌, 반복 경보 인과 압축 상태를 한 화면에서 확인하고 원클릭으로 5층 3D/4D 입체 지도로 전환할 수 있습니다.
          </p>
        </div>
        <div className="dash-lens-head-actions">
          <span
            className={`ontology-status-chip tone-${diagnosis.phasePlainTone}`}
            data-testid="dashboard-phase-plain-badge"
          >
            {diagnosis.phasePlainBadge}
          </span>
          <span className="ontology-micro-lock-pill">
            <Lock size={12} aria-hidden="true" />
            <span>실거래(Plane L) 영구 잠금</span>
          </span>
          <button
            type="button"
            className="ontology-primary-btn"
            data-testid="dashboard-lens-switch-to-3d"
            onClick={onSwitchTo3D}
          >
            <Box size={14} aria-hidden="true" />
            <span>3D/4D 5층 입체 지도로 보기</span>
          </button>
        </div>
      </div>

      {/* 실시간 총괄 진단 배너 (오프라인 Fail-Closed · 발표 마스킹 범위 안내 포함) */}
      <section
        className={`dash-lens-headline tone-${diagnosis.headlineTone}`}
        data-testid="dashboard-diagnosis-banner"
        aria-label="대시보드 실시간 총괄 상태"
      >
        <div className="dash-lens-headline-top">
          <span className={`ontology-status-chip tone-${diagnosis.headlineTone}`}>
            {diagnosis.headlineBadge}
          </span>
          <span className="dash-lens-headline-meta">
            가동: <strong>{diagnosis.armStatusLabel}</strong> · 매수 판정:{' '}
            <strong className={`tone-${diagnosis.newBuyStatusTone}`}>{diagnosis.newBuyStatusLabel}</strong>
            {' · '}소켓: <strong>{diagnosis.wsModeLabel}</strong>
          </span>
        </div>
        <p className="dash-lens-headline-now">{diagnosis.headlineNow}</p>
        <div className="dash-lens-headline-foot">
          <div className="dash-lens-quick-nav">
            <button type="button" className="ontology-btn" onClick={() => onNavigate('/dashboard')}>
              <span>/dashboard 홈</span>
            </button>
            <button type="button" className="ontology-btn" onClick={() => onNavigate('/paper')}>
              <span>/paper 모의매매</span>
            </button>
            <button type="button" className="ontology-btn" onClick={() => onNavigate('/risk')}>
              <span>/risk 위험 관리</span>
            </button>
            <button type="button" className="ontology-btn" onClick={() => onNavigate('/strategies-easy')}>
              <span>/strategies-easy</span>
            </button>
            <button type="button" className="ontology-btn" onClick={() => onNavigate('/alerts')}>
              <span>/alerts 경보</span>
            </button>
          </div>
          <button
            type="button"
            className="ontology-btn active"
            data-testid="dashboard-diagnosis-next-btn"
            onClick={() => onNavigate(diagnosis.headlineNextHref)}
          >
            <span>{diagnosis.headlineNextLabel}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>
        {presentationMode && (
          <p className="paper-mask-caption" data-testid="dashboard-lens-mask-notice">
            발표 마스킹 ON — 현재 관제 지도의 금액·손익·수익률·종목·전략·경보 원문이 비공개 처리됩니다(다른 화면 이동 시 실제 모의 수치 노출 주의).
          </p>
        )}
      </section>

      {/* 4D 가상 시나리오 재생 콜아웃 배너 (라이브 데이터와 명확히 분리) */}
      {isScenarioActive && (
        <section
          className="dash-lens-4d-banner"
          data-testid="dashboard-4d-callout-banner"
          aria-label="4D 가상 운용 방어 시나리오 해설"
        >
          <div className="dash-lens-4d-banner-head">
            <span className="dash-lens-virtual-pill" data-testid="dashboard-virtual-scenario-badge">
              <Sparkles size={12} aria-hidden="true" />
              가상 시나리오 재생 · 라이브 상태 아님
            </span>
            <span className="ontology-phase-badge">
              {activeScenario.shortTitle} · {activeStage.stepLabel}
            </span>
            <strong>{activeStage.title}</strong>
          </div>
          <p>{activeStage.narrative}</p>
          <div className="dash-lens-4d-banner-foot">
            <span className="paper-4d-readonly-note">
              시뮬레이션 전용 (변이 HTTP 0건 · 실제 계좌·주문 상태 변경 없음)
            </span>
            <button
              type="button"
              className="ontology-btn active"
              data-testid="dashboard-4d-callout-jump"
              onClick={() => onNavigate(activeStage.actionHref)}
            >
              <span>{activeStage.actionLabel}</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* ① 하루 자동매매 6단계 운용 타임라인 (4D Rail) */}
      <section
        className="dash-lens-section"
        data-testid="dashboard-6stage-timeline"
        aria-label="하루 자동매매 6단계 운용 타임라인"
      >
        <div className="dash-lens-section-head">
          <h3>
            <Clock size={14} aria-hidden="true" />
            <span>① 하루 자동매매 6단계 운용 타임라인 (08:40 → 17:00 KST)</span>
          </h3>
          <span className={`ontology-status-chip tone-${diagnosis.phasePlainTone}`}>
            현재 단계: {diagnosis.phasePlainBadge}
          </span>
        </div>
        <ol className="dash-timeline-grid">
          {diagnosis.timelineStages.map(stage => {
            const isSelected = selectedNodeId === stage.nodeId;
            const isScenarioHit = isScenarioActive && activeNodeIds.has(stage.nodeId);
            return (
              <li
                key={stage.id}
                className={`dash-timeline-card status-${stage.status} tone-${stage.tone}${isSelected ? ' is-selected' : ''}${isScenarioHit ? ' is-scenario-hit' : ''}`}
                data-testid={`dashboard-timeline-stage-${stage.id}`}
              >
                <button
                  type="button"
                  className="dash-timeline-select"
                  onClick={() => onSelectNode(stage.nodeId)}
                >
                  <div className="dash-timeline-card-top">
                    <span className="dash-timeline-time">{stage.timeLabel}</span>
                    <span className={`ontology-status-chip tone-${stage.tone}`}>{stage.statusLabel}</span>
                  </div>
                  <strong>{stage.stepNumber}. {stage.shortTitle}</strong>
                  <p>{stage.summary}</p>
                </button>
                <div className="dash-timeline-card-foot">
                  <button
                    type="button"
                    className="ontology-clear-btn"
                    onClick={() => onNavigate(stage.actionHref)}
                  >
                    {stage.actionLabel} →
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {/* ② 5중 안전 방어막 (Hard Gate Shield) */}
      <section
        className="dash-lens-section"
        data-testid="dashboard-5-shields"
        aria-label="5중 안전 방어막 진단"
      >
        <div className="dash-lens-section-head">
          <h3>
            <Shield size={14} aria-hidden="true" />
            <span>② 5중 안전 방어막 (Hard Gate Shield)</span>
          </h3>
          <span className={`ontology-status-chip tone-${diagnosis.hudShieldTone}`}>
            {diagnosis.hudShieldBadge}
          </span>
        </div>
        <div className="dash-shields-grid">
          {diagnosis.shields.map(shield => {
            const isSelected = selectedNodeId === shield.nodeId;
            const isScenarioHit = isScenarioActive && activeNodeIds.has(shield.nodeId);
            return (
              <article
                key={shield.id}
                className={`dash-shield-card status-${shield.status} tone-${shield.tone}${isSelected ? ' is-selected' : ''}${isScenarioHit ? ' is-scenario-hit' : ''}`}
                data-testid={`dashboard-shield-${shield.id}`}
              >
                <div className="dash-shield-head">
                  <button
                    type="button"
                    className="dash-shield-title-btn"
                    onClick={() => onSelectNode(shield.nodeId)}
                  >
                    {shield.status === 'locked' ? (
                      <ShieldAlert size={15} aria-hidden="true" />
                    ) : shield.status === 'open' ? (
                      <ShieldCheck size={15} aria-hidden="true" />
                    ) : (
                      <Shield size={15} aria-hidden="true" />
                    )}
                    <span>{shield.title}</span>
                  </button>
                  <span className={`ontology-status-chip tone-${shield.tone}`}>{shield.statusBadge}</span>
                </div>
                <p className="dash-shield-desc">{shield.plainExplanation}</p>
                <div className="dash-shield-foot">
                  <span className="dash-shield-code">{shield.codeName}</span>
                  <button
                    type="button"
                    className="ontology-btn"
                    data-testid={`dashboard-shield-jump-${shield.id}`}
                    onClick={() => onNavigate(shield.actionHref)}
                  >
                    <span>{shield.actionLabel}</span>
                    <ArrowRight size={11} aria-hidden="true" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 계좌 상태 엄격 분리 요약 (KIS 모의 계좌 vs DEMO 합성 계좌) */}
      <section
        className="dash-lens-section"
        data-testid="dashboard-account-split"
        aria-label="KIS 모의 계좌와 DEMO 합성 계좌 분리 요약"
      >
        <div className="dash-lens-section-head">
          <h3>
            <Lock size={14} aria-hidden="true" />
            <span>계좌 상태 엄격 분리 (KIS 모의 Plane P vs DEMO 합성 Plane A)</span>
          </h3>
          <span className="dash-lens-section-sub">
            KIS 미조회 시 DEMO 수치 폴백 0건 · 읽기 전용 요약
          </span>
        </div>
        <div className="dash-account-split-grid">
          {/* KIS 모의 계좌 요약 카드 */}
          <article
            className={`dash-account-card is-kis tone-${diagnosis.kisAccount.tone}`}
            data-testid="dashboard-kis-account-card"
            aria-label="KIS 모의 계좌 분리 요약"
          >
            <div className="dash-account-card-head">
              <button
                type="button"
                className="dash-account-title-btn"
                onClick={() => onSelectNode('db-account-kis')}
              >
                <span className="dash-plane-badge plane-p">Plane P</span>
                <strong>KIS 모의 계좌 요약</strong>
              </button>
              <span className={`ontology-status-chip tone-${diagnosis.kisAccount.tone}`}>
                {diagnosis.kisAccount.statusBadge}
              </span>
            </div>
            <dl className="dash-account-metrics">
              <div>
                <dt>관측 누적 수익률</dt>
                <dd>{diagnosis.kisAccount.totalReturnPctDisplay}</dd>
              </div>
              <div>
                <dt>직전 / 당일 손익</dt>
                <dd>{diagnosis.kisAccount.dailyPnlDisplay}</dd>
              </div>
              <div>
                <dt>총 평가자산</dt>
                <dd>{diagnosis.kisAccount.equityDisplay}</dd>
              </div>
              <div>
                <dt>미체결 / 불명 건수</dt>
                <dd>
                  {diagnosis.kisAccount.pendingOrdersDisplay} / {diagnosis.kisAccount.unresolvedOrdersDisplay}
                </dd>
              </div>
            </dl>
            <div className="dash-account-card-foot">
              <span>{diagnosis.kisAccount.freshnessNote}</span>
              <button
                type="button"
                className="ontology-btn"
                onClick={() => onNavigate(diagnosis.kisAccount.actionHref)}
              >
                <span>{diagnosis.kisAccount.actionLabel}</span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </div>
          </article>

          {/* DEMO 합성 계좌 요약 카드 */}
          <article
            className={`dash-account-card is-demo tone-${diagnosis.demoAccount.tone}`}
            data-testid="dashboard-demo-account-card"
            aria-label="DEMO 합성 계좌 분리 요약"
          >
            <div className="dash-account-card-head">
              <button
                type="button"
                className="dash-account-title-btn"
                onClick={() => onSelectNode('db-account-demo')}
              >
                <span className="dash-plane-badge plane-a">Plane A</span>
                <strong>DEMO 합성 계좌 요약</strong>
              </button>
              <span className={`ontology-status-chip tone-${diagnosis.demoAccount.tone}`}>
                {diagnosis.demoAccount.statusBadge}
              </span>
            </div>
            <dl className="dash-account-metrics">
              <div>
                <dt>총 평가자산 (DEMO)</dt>
                <dd>{diagnosis.demoAccount.equityDisplay}</dd>
              </div>
              <div>
                <dt>평가손익 (DEMO)</dt>
                <dd>{diagnosis.demoAccount.pnlDisplay}</dd>
              </div>
              <div>
                <dt>미체결 / 보유 종목</dt>
                <dd>
                  {diagnosis.demoAccount.pendingOrdersDisplay} / {diagnosis.demoAccount.holdingsCountDisplay}
                </dd>
              </div>
              <div>
                <dt>DEMO 활성 전략</dt>
                <dd>{diagnosis.demoAccount.activeStrategiesDisplay}</dd>
              </div>
            </dl>
            <div className="dash-account-card-foot">
              <span>로컬 합성 연습 원장 (KIS 모의 계좌와 엄격 분리)</span>
              <button
                type="button"
                className="ontology-btn"
                onClick={() => onNavigate(diagnosis.demoAccount.actionHref)}
              >
                <span>{diagnosis.demoAccount.actionLabel}</span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </div>
          </article>
        </div>
      </section>

      {/* ③ 반복 경보 인과 압축기 (Blast Radius 요약) */}
      <section
        className="dash-lens-section"
        data-testid="dashboard-alert-compressor"
        aria-label="반복 경보 인과 압축기"
      >
        <div className="dash-lens-section-head">
          <h3>
            <BellRing size={14} aria-hidden="true" />
            <span>③ 반복 경보 인과 압축기 (원인 클러스터 → 자동 방어 결과 → 권장 확인 행동)</span>
          </h3>
          <span className={`ontology-status-chip tone-${diagnosis.alertSummaryTone}`}>
            {diagnosis.alertSummaryBadge}
          </span>
        </div>

        {diagnosis.alertCards.length > 0 ? (
          <ul className="dash-alert-cause-list">
            {diagnosis.alertCards.map((card, idx) => (
              <li
                key={card.id}
                className={`dash-alert-cause-card level-${card.level}`}
                data-testid={`dashboard-alert-card-${idx}`}
              >
                <div className="dash-alert-cause-step">
                  <span className="dash-alert-step-tag">원인 클러스터</span>
                  <div className="dash-alert-cause-title-row">
                    <span className={`dash-alert-level-pill level-${card.level}`}>
                      {card.levelLabel} · {card.repeatBadge}
                    </span>
                    <span className="dash-alert-env-pill">{card.envLabel}</span>
                  </div>
                  <button
                    type="button"
                    className="dash-alert-select-btn"
                    onClick={() => onSelectNode(card.nodeId)}
                  >
                    <strong>{card.causeCluster}</strong>
                  </button>
                </div>

                <div className="dash-alert-arrow" aria-hidden="true">
                  <ArrowRight size={15} />
                </div>

                <div className="dash-alert-cause-step">
                  <span className="dash-alert-step-tag defense">현재 자동 방어 결과</span>
                  <p>{card.autoDefenseResult}</p>
                </div>

                <div className="dash-alert-arrow" aria-hidden="true">
                  <ArrowRight size={15} />
                </div>

                <div className="dash-alert-cause-step action">
                  <span className="dash-alert-step-tag action">권장 확인 행동 1가지</span>
                  <p>{card.recommendedAction}</p>
                  <button
                    type="button"
                    className="ontology-btn active"
                    data-testid={`dashboard-alert-jump-${idx}`}
                    onClick={() => onNavigate(card.actionHref)}
                  >
                    <span>{card.actionLabel}</span>
                    <ArrowRight size={12} aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="dash-alert-empty" data-testid="dashboard-alert-empty">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{diagnosis.alertEmptyMessage}</span>
          </div>
        )}

        <div className="dash-alert-compressor-foot">
          <span>알림 채널 상태: <strong>{diagnosis.alertingChannelNote}</strong></span>
          <button type="button" className="ontology-btn" onClick={() => onNavigate('/alerts')}>
            <span>전체 알림(/alerts) 보기</span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* 2D 대화형 5층 SVG 흐름·쉴드 다이어그램 (데스크톱/태블릿) */}
      <div className="paper-2d-svg-wrap dash-lens-svg-wrap">
        <svg
          className="paper-2d-svg"
          viewBox="0 0 980 556"
          role="group"
          aria-label="대시보드 총괄 관제 5층 인과·방어막 다이어그램 (2D SVG)"
          data-testid="dashboard-2d-flow-svg"
        >
          <defs>
            <marker
              id="dash-arrow-default"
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
              id="dash-arrow-active"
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
              id="dash-arrow-shield"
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

          {links.map(link => {
            const from = SVG_NODE_POS_MAP.get(link.source);
            const to = SVG_NODE_POS_MAP.get(link.target);
            if (!from || !to) return null;

            const isShieldBlock = link.relation === '게이트 차단' || link.relation === '격리';
            const isHighlighted =
              activeLinkIds.has(link.id) ||
              (selectedNodeId !== null && (link.source === selectedNodeId || link.target === selectedNodeId));
            const isDimmed = (isScenarioActive || selectedNodeId !== null) && !isHighlighted;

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

            const stroke = isHighlighted
              ? isShieldBlock
                ? '#f87171'
                : '#38bdf8'
              : link.isBackbone
                ? '#475569'
                : '#334155';
            const markerEnd = isHighlighted
              ? isShieldBlock
                ? 'url(#dash-arrow-shield)'
                : 'url(#dash-arrow-active)'
              : 'url(#dash-arrow-default)';

            return (
              <path
                key={link.id}
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={isHighlighted ? 2.5 : 1.25}
                strokeOpacity={isDimmed ? 0.14 : isHighlighted ? 0.95 : 0.48}
                strokeDasharray={isShieldBlock && !isHighlighted ? '4 3' : undefined}
                markerEnd={markerEnd}
                className={
                  isHighlighted && !reducedMotion ? 'ontology-svg-bus is-animated' : undefined
                }
              />
            );
          })}

          {SVG_NODES.map(pos => {
            const overlay = nodeOverlays[pos.id];
            const toneColor = TONE_COLOR[overlay?.tone ?? 'healthy'];
            const isSelected = selectedNodeId === pos.id;
            const isActive = activeNodeIds.has(pos.id);
            const isDimmed = isScenarioActive && !isActive && !isSelected;
            const pin = calloutByNodeId.get(pos.id);
            const maxTitleChars = pos.w < 180 ? 12 : pos.w < 220 ? 15 : 22;
            const maxSubChars = pos.w < 180 ? 16 : pos.w < 220 ? 19 : 26;
            const maxBadgeChars = pos.w < 180 ? 14 : pos.w < 220 ? 18 : 24;
            const badgeText = truncateLabel(overlay?.statusBadge ?? pos.layer, maxBadgeChars);

            return (
              <g
                key={pos.id}
                className="ontology-svg-node"
                data-testid={`dashboard-svg-node-${pos.id}`}
                role="button"
                tabIndex={0}
                aria-label={`${pos.title} (${overlay?.statusBadge ?? pos.layer})`}
                onClick={() => onSelectNode(pos.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectNode(pos.id);
                  }
                }}
                opacity={isDimmed ? 0.32 : 1}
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
                <circle cx={pos.x + 12} cy={pos.y + 19} r={4.2} fill={toneColor} />
                <text
                  x={pos.x + 22}
                  y={pos.y + 23}
                  fill="#f8fafc"
                  fontSize={pos.w < 180 ? 11.4 : 12.2}
                  fontWeight={700}
                >
                  {truncateLabel(pos.title, maxTitleChars)}
                </text>
                <text
                  x={pos.x + 10}
                  y={pos.y + 42}
                  fill="#cbd5e1"
                  fontSize={pos.w < 180 ? 9.8 : 10.5}
                >
                  {truncateLabel(pos.sub, maxSubChars)}
                </text>
                <text
                  x={pos.x + 10}
                  y={pos.y + pos.h - 8}
                  fill={toneColor}
                  fontSize={pos.w < 180 ? 9.8 : 10.2}
                  fontWeight={600}
                >
                  {badgeText}
                </text>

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
                      fontSize={9.4}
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

      {/* 모바일(<=700px) 세로 카드 5층 흐름 자동 전환 (가로 넘침 0px · 390px/320px 대응) */}
      <div
        className="paper-mobile-flow dash-mobile-flow"
        data-testid="dashboard-mobile-flow"
        aria-label="모바일 세로 5층 대시보드 관제 흐름"
      >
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
                        data-testid={`dashboard-mobile-node-${pos.id}`}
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
    </div>
  );
}
