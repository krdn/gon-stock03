/**
 * `/ontology?lens=dashboard` 상단 4D 운용·방어 시나리오 제어 덱 + 우측 총괄 관제 상세 인스펙터 패널.
 * - 4종 가상 시나리오 재생은 2D 총괄 관제 보드와 5층 3D/4D 입체 지도 양쪽에서 동기화된다.
 * - PM-07 준수: 4D 자동 재생 중에는 `aria-live="off"`로 스크린리더 폭주를 차단한다.
 * - 100% 프론트엔드 읽기 전용(변이 HTTP 0건).
 */
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  Box,
  Cpu,
  Pause,
  Play,
  Shield,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  DashboardFourDMode,
  DashboardLensGraph,
  DashboardScenario,
  DashboardScenarioId,
  DashboardScenarioStage,
  LiveNodeOverlay,
  OntologyDeck,
  OntologyNode,
} from '../types';

interface DashboardLensFourDDeckProps {
  graph: DashboardLensGraph;
  mode: DashboardFourDMode;
  scenarioId: DashboardScenarioId;
  stageIndex: 0 | 1 | 2 | 3;
  activeScenario: DashboardScenario;
  activeStage: DashboardScenarioStage;
  playing: boolean;
  is2DView: boolean;
  onModeChange: (mode: DashboardFourDMode) => void;
  onScenarioChange: (scenarioId: DashboardScenarioId) => void;
  onStageChange: (stageIndex: 0 | 1 | 2 | 3) => void;
  onTogglePlaying: () => void;
  onToggleViewMode: (to2D: boolean) => void;
}

/** 대시보드 총괄 관제 렌즈 전용 4D 제어 덱 (2D↔3D 원클릭 토글 + 실시간 관제 / 4종 가상 시나리오 재생). */
export function DashboardLensFourDDeck(props: DashboardLensFourDDeckProps) {
  const {
    graph,
    mode,
    scenarioId,
    stageIndex,
    activeScenario,
    activeStage,
    playing,
    is2DView,
    onModeChange,
    onScenarioChange,
    onStageChange,
    onTogglePlaying,
    onToggleViewMode,
  } = props;

  return (
    <section
      className="ontology-4d-deck paper-4d-deck"
      aria-label="대시보드 관제 2D·3D 전환 및 4D 가상 시나리오 재생"
      data-testid="dashboard-4d-deck"
    >
      <div className="paper-4d-top-row">
        <div className="ontology-mode-tabs" role="tablist" aria-label="대시보드 관제 보기 모드">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'live'}
            className={mode === 'live' ? 'active' : undefined}
            data-testid="dashboard-mode-live"
            onClick={() => onModeChange('live')}
          >
            <Shield size={14} aria-hidden="true" />
            <span>실시간 총괄 관제</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'scenario'}
            className={mode === 'scenario' ? 'active' : undefined}
            data-testid="dashboard-mode-scenario"
            onClick={() => onModeChange('scenario')}
          >
            <Play size={14} aria-hidden="true" />
            <span>4D 운용·방어 시나리오 (4종)</span>
          </button>
        </div>

        <div className="paper-view-toggle-group" role="group" aria-label="2D 보드와 3D 입체 지도 전환">
          <button
            type="button"
            className={`ontology-btn${is2DView ? ' active' : ''}`}
            aria-pressed={is2DView}
            data-testid="dashboard-view-mode-2d"
            onClick={() => onToggleViewMode(true)}
          >
            <Cpu size={14} aria-hidden="true" />
            <span>2D 총괄 관제 보드</span>
          </button>
          <button
            type="button"
            className={`ontology-btn${!is2DView ? ' active' : ''}`}
            aria-pressed={!is2DView}
            data-testid="dashboard-view-mode-3d"
            onClick={() => onToggleViewMode(false)}
          >
            <Box size={14} aria-hidden="true" />
            <span>3D/4D 5층 입체 지도</span>
          </button>
        </div>
      </div>

      {mode === 'live' ? (
        <div className="ontology-4d-panel" data-testid="dashboard-live-strip">
          <div className="ontology-scenario-chips" role="group" aria-label="4D 가상 운용 방어 시나리오 빠른 재생">
            {graph.scenarios.map(sc => (
              <button
                key={sc.id}
                type="button"
                data-testid={`dashboard-quick-scenario-${sc.id}`}
                onClick={() => {
                  onScenarioChange(sc.id);
                  onModeChange('scenario');
                }}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span>{sc.shortTitle}</span>
              </button>
            ))}
          </div>
          <p className="ontology-4d-summary" data-testid="dashboard-live-strip-summary">
            {graph.diagnosis.offline ? (
              <>
                <strong>확인 대기 (오프라인)</strong> — 로컬 서버 연결이 복구되면 실시간 총괄 관제가 자동 재개됩니다. 오프라인 상태에서도 위 4종 가상 시나리오를 읽기 전용으로 재생할 수 있습니다.
              </>
            ) : (
              <>
                <strong>실시간 총괄 관제 중 ({is2DView ? '2D 보드' : '3D/4D 입체 지도'})</strong> — 위 4종 가상 시나리오를 누르면 실제 계좌·주문을 건드리지 않고 하루 운용·소켓 단절·응답 불명·일일 손실 방어 흐름을 4단계로 재생합니다.
              </>
            )}
          </p>
        </div>
      ) : (
        <div className="ontology-4d-panel" data-testid="dashboard-scenario-panel">
          <div className="ontology-scenario-chips" role="group" aria-label="4D 가상 시나리오 선택">
            {graph.scenarios.map(sc => (
              <button
                key={sc.id}
                type="button"
                className={sc.id === scenarioId ? 'active' : undefined}
                aria-pressed={sc.id === scenarioId}
                data-testid={`dashboard-scenario-${sc.id}`}
                onClick={() => onScenarioChange(sc.id)}
              >
                {sc.shortTitle}
              </button>
            ))}
          </div>

          <div className="ontology-4d-row">
            <button
              type="button"
              className="ontology-btn active"
              data-testid="dashboard-scenario-play"
              onClick={onTogglePlaying}
            >
              {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              <span>{playing ? '일시정지' : '4단계 자동 재생'}</span>
            </button>
            <input
              type="range"
              min={0}
              max={3}
              step={1}
              value={stageIndex}
              data-testid="dashboard-scenario-slider"
              aria-label="가상 시나리오 4단계 스크러버"
              onChange={e => onStageChange(Number(e.target.value) as 0 | 1 | 2 | 3)}
            />
            <span className="ontology-phase-badge" data-testid="dashboard-scenario-stage-badge">
              {activeStage.stepLabel} · {activeScenario.categoryBadge}
            </span>
          </div>

          <div className="ontology-step-chips four">
            {activeScenario.stages.map(st => (
              <button
                key={st.stageIndex}
                type="button"
                className={st.stageIndex === stageIndex ? 'active' : undefined}
                data-testid={`dashboard-scenario-stage-${st.stageIndex}`}
                onClick={() => onStageChange(st.stageIndex)}
              >
                <strong>{st.stepLabel}</strong>
                <span>{st.title}</span>
              </button>
            ))}
          </div>

          <p
            className="ontology-4d-summary"
            aria-live={playing ? 'off' : 'polite'}
            data-testid="dashboard-scenario-narrative"
          >
            <strong>[가상 시나리오 · 라이브 아님] {activeScenario.title}</strong> — {activeStage.narrative}
          </p>
        </div>
      )}
    </section>
  );
}

interface DashboardLensInspectorProps {
  graph: DashboardLensGraph;
  selectedNode: OntologyNode | null;
  selectedOverlay: LiveNodeOverlay | null;
  deckMap: ReadonlyMap<string, OntologyDeck>;
  presentationMode: boolean;
  is2DView: boolean;
  onNavigate: (to: string) => void;
  onSelectNode: (nodeId: string) => void;
  onToggleViewMode: (to2D: boolean) => void;
}

const DASHBOARD_DEEP_LINKS: readonly { id: string; href: string; label: string; desc: string }[] = [
  { id: 'dashboard', href: '/dashboard', label: '대시보드 홈 (/dashboard)', desc: 'KIS·DEMO 계좌·오늘 할 일' },
  { id: 'paper', href: '/paper', label: 'KIS 모의 매매 (/paper)', desc: '자율 관제·주문 원장·실시간' },
  { id: 'risk', href: '/risk', label: '위험 관리 (/risk)', desc: '긴급정지·전역 손실 한도' },
  { id: 'strategies-easy', href: '/strategies-easy', label: '쉬운 전략 (/strategies-easy)', desc: '전략 조건·평가 확인' },
  { id: 'alerts', href: '/alerts', label: '전체 알림 (/alerts)', desc: '반복 경보 전체 원장' },
];

/** 대시보드 총괄 관제 렌즈 우측 상세 인스펙터. */
export function DashboardLensInspector(props: DashboardLensInspectorProps) {
  const {
    graph,
    selectedNode,
    selectedOverlay,
    deckMap,
    presentationMode,
    is2DView,
    onNavigate,
    onSelectNode,
    onToggleViewMode,
  } = props;

  const { diagnosis } = graph;

  if (!selectedNode || !selectedNode.dashboardDetail) {
    return (
      <div className="ontology-inspector-empty" data-testid="dashboard-inspector-overview">
        <h2>대시보드 총괄 관제 요약</h2>
        <p>
          2D 보드 카드, 5층 도형 또는 3D 노드를 누르면 <strong>실제 화면 지표 → 쉬운 번역</strong>과 해결 동선 링크가 열립니다.
        </p>

        {/* 운용 단계·매수 판정 요약 */}
        <div className="ontology-metrics-box" data-testid="dashboard-inspector-phase">
          <h3>현재 운용 단계 (SSOT)</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>한 줄 번역</dt>
              <dd className={`tone-${diagnosis.phasePlainTone}`}>{diagnosis.phasePlainBadge}</dd>
            </div>
            <div>
              <dt>가동 / 모드</dt>
              <dd>{diagnosis.armStatusLabel} · {diagnosis.executionModeLabel}</dd>
            </div>
            <div>
              <dt>신규 매수 판정</dt>
              <dd className={`tone-${diagnosis.newBuyStatusTone}`}>{diagnosis.newBuyStatusLabel}</dd>
            </div>
            <div>
              <dt>실시간 소켓</dt>
              <dd>{diagnosis.wsModeLabel}</dd>
            </div>
          </dl>
        </div>

        {/* 5중 안전 방어막 요약 */}
        <div className="ontology-metrics-box" data-testid="dashboard-inspector-shields">
          <h3>
            <ShieldAlert size={13} aria-hidden="true" />
            <span>5중 안전 방어막 상태</span>
          </h3>
          <ul className="paper-halt-list">
            {diagnosis.shields.map(shield => (
              <li key={shield.id} className={shield.status === 'locked' ? 'is-active' : undefined}>
                <div className="paper-halt-head dash-inspector-shield-head">
                  <button
                    type="button"
                    className="dash-inspector-link-btn"
                    onClick={() => onSelectNode(shield.nodeId)}
                  >
                    <strong>{shield.title.split(' (')[0]}</strong>
                  </button>
                  <span className={`ontology-status-chip tone-${shield.tone}`}>
                    {shield.statusBadge}
                  </span>
                </div>
                <span className="dash-shield-code">{shield.codeName}</span>
                <small>{shield.resolutionGuide}</small>
              </li>
            ))}
          </ul>
        </div>

        {/* KIS vs DEMO 분리 계좌 빠른 대조 */}
        <div className="ontology-metrics-box" data-testid="dashboard-inspector-accounts">
          <h3>KIS 모의 vs DEMO 분리 요약</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>KIS 모의 상태</dt>
              <dd className={`tone-${diagnosis.kisAccount.tone}`}>{diagnosis.kisAccount.statusBadge}</dd>
            </div>
            <div>
              <dt>KIS 누적 / 당일</dt>
              <dd>
                {diagnosis.kisAccount.totalReturnPctDisplay} · {diagnosis.kisAccount.dailyPnlDisplay}
              </dd>
            </div>
            <div>
              <dt>DEMO 평가자산</dt>
              <dd>{diagnosis.demoAccount.equityDisplay}</dd>
            </div>
            <div>
              <dt>DEMO 손익 / 미체결</dt>
              <dd>
                {diagnosis.demoAccount.pnlDisplay} · {diagnosis.demoAccount.pendingOrdersDisplay}
              </dd>
            </div>
          </dl>
          {presentationMode && (
            <p className="paper-mask-caption" data-testid="dashboard-mask-scope-note">
              프레젠테이션 마스킹 ON — 현재 관제 화면의 금액·손익·수익률·종목·전략·경보 원문만 비공개 처리됩니다.
            </p>
          )}
        </div>

        {/* 경보 압축기 요약 */}
        <div className="ontology-metrics-box" data-testid="dashboard-inspector-alerts">
          <h3>
            <BellRing size={13} aria-hidden="true" />
            <span>반복 경보 압축 요약</span>
          </h3>
          <p className="paper-inspector-sub">{diagnosis.alertSummaryBadge}</p>
          <p className="paper-inspector-sub">{diagnosis.alertingChannelNote}</p>
        </div>

        {/* 관련 구역 5종 읽기 전용 바로가기 */}
        <div className="ontology-metrics-box" data-testid="dashboard-deep-links-box">
          <h3>관련 화면 바로 이동 (읽기 전용 링크)</h3>
          <div className="paper-deeplink-grid">
            {DASHBOARD_DEEP_LINKS.map(link => (
              <button
                key={link.id}
                type="button"
                className="ontology-btn paper-deeplink-btn"
                data-testid={`dashboard-deeplink-${link.id}`}
                onClick={() => onNavigate(link.href)}
              >
                <span>
                  <strong>{link.label}</strong>
                  <small>{link.desc}</small>
                </span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const detail = selectedNode.dashboardDetail;
  const deck = deckMap.get(selectedNode.layer);

  return (
    <div className="paper-inspector-detail" data-testid="dashboard-inspector-detail">
      <div className="ontology-inspector-head">
        <div>
          <span className="ontology-inspector-layer" style={{ color: deck?.accent }}>
            {detail.tierNumber}층 ({selectedNode.layer}) · {detail.tierTitle}
          </span>
          <h2>{selectedNode.label}</h2>
        </div>
        <span className={`ontology-status-chip tone-${selectedOverlay?.tone ?? 'healthy'}`}>
          {selectedOverlay?.statusBadge ?? '안내'}
        </span>
      </div>

      <div className="paper-translation-box" data-testid="dashboard-translation-box">
        <div className="paper-translation-row">
          <span className="paper-term-badge">실제 시스템 항목</span>
          <strong>{detail.uiTerm}</strong>
        </div>
        <div className="paper-translation-row easy">
          <span className="paper-easy-badge">한 줄 쉬운 번역</span>
          <p>{detail.plainTranslation}</p>
        </div>
      </div>

      {detail.cautionNote && (
        <div className="paper-caution-callout" role="note">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{detail.cautionNote}</span>
        </div>
      )}

      <div className="ontology-inspector-actions">
        <button
          type="button"
          className="ontology-primary-btn"
          data-testid="dashboard-inspector-jump"
          onClick={() => onNavigate(detail.actionHref)}
        >
          <span>{detail.actionLabel}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
        {detail.secondaryHref && detail.secondaryLabel && (
          <button
            type="button"
            className="ontology-btn"
            data-testid="dashboard-inspector-secondary-jump"
            onClick={() => onNavigate(detail.secondaryHref!)}
          >
            <span>{detail.secondaryLabel}</span>
          </button>
        )}
        <button
          type="button"
          className="ontology-btn"
          onClick={() => onToggleViewMode(!is2DView)}
        >
          {is2DView ? <Box size={13} aria-hidden="true" /> : <Cpu size={13} aria-hidden="true" />}
          <span>{is2DView ? '3D/4D 입체 지도로 보기' : '2D 관제 보드로 보기'}</span>
        </button>
      </div>

      {selectedOverlay && selectedOverlay.metrics.length > 0 && (
        <div className="ontology-metrics-box" data-testid="dashboard-inspector-live-metrics">
          <h3>실시간 관측 상태 (읽기 전용)</h3>
          <dl className="ontology-metrics-grid">
            {selectedOverlay.metrics.map(m => (
              <div key={m.label}>
                <dt>{m.label}</dt>
                <dd className={m.tone ? `tone-${m.tone}` : undefined}>{m.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      <div className="ontology-metrics-box">
        <h3>확인 · 점검 포인트</h3>
        <ol className="paper-howto-list">
          {detail.checkSteps.map(step => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>

      {presentationMode && (
        <p className="paper-mask-caption" data-testid="dashboard-mask-scope-note">
          프레젠테이션 마스킹 ON — 현재 관제 화면의 민감 수치·경보 원문이 비공개 처리됩니다.
        </p>
      )}
    </div>
  );
}
