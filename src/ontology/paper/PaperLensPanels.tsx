/**
 * `/ontology?lens=paper` 상단 4D 가상 상황 재생 덱 + 우측 초보자 상세 인스펙터 패널.
 * - 4종 4D 가상 상황 재생은 2D 흐름도와 3D/4D 입체 지도 양쪽에서 동일하게 작동한다.
 * - PM-07 준수: 4D 자동 재생 중에는 `aria-live="off"`로 스크린리더 폭주를 차단한다.
 */
import {
  AlertTriangle,
  ArrowRight,
  Box,
  Cpu,
  Pause,
  Play,
  Shield,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  LiveNodeOverlay,
  OntologyDeck,
  OntologyNode,
  PaperFourDMode,
  PaperLensGraph,
  PaperScenario,
  PaperScenarioId,
  PaperScenarioStage,
} from '../types';

interface PaperLensFourDDeckProps {
  graph: PaperLensGraph;
  mode: PaperFourDMode;
  scenarioId: PaperScenarioId;
  stageIndex: 0 | 1 | 2 | 3;
  activeScenario: PaperScenario;
  activeStage: PaperScenarioStage;
  playing: boolean;
  is2DView: boolean;
  onModeChange: (mode: PaperFourDMode) => void;
  onScenarioChange: (scenarioId: PaperScenarioId) => void;
  onStageChange: (stageIndex: 0 | 1 | 2 | 3) => void;
  onTogglePlaying: () => void;
  onToggleViewMode: (to2D: boolean) => void;
}

/** 모의매매 사용법 렌즈 전용 4D 제어 덱 (2D↔3D 원클릭 토글 + 실시간 진단 / 4종 가상 상황 재생). */
export function PaperLensFourDDeck(props: PaperLensFourDDeckProps) {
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
      aria-label="모의매매 사용법 2D·3D 전환 및 4D 가상 상황 재생"
      data-testid="paper-4d-deck"
    >
      <div className="paper-4d-top-row">
        <div className="ontology-mode-tabs" role="tablist" aria-label="모의매매 가이드 보기 모드">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'live'}
            className={mode === 'live' ? 'active' : undefined}
            data-testid="paper-mode-live"
            onClick={() => onModeChange('live')}
          >
            <Shield size={14} aria-hidden="true" />
            <span>실시간 막힘 진단</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'scenario'}
            className={mode === 'scenario' ? 'active' : undefined}
            data-testid="paper-mode-scenario"
            onClick={() => onModeChange('scenario')}
          >
            <Play size={14} aria-hidden="true" />
            <span>4D 가상 상황 재생 (4종)</span>
          </button>
        </div>

        <div className="paper-view-toggle-group" role="group" aria-label="2D 흐름도와 3D 입체 지도 전환">
          <button
            type="button"
            className={`ontology-btn${is2DView ? ' active' : ''}`}
            aria-pressed={is2DView}
            data-testid="paper-view-mode-2d"
            onClick={() => onToggleViewMode(true)}
          >
            <Cpu size={14} aria-hidden="true" />
            <span>2D 사용 흐름도</span>
          </button>
          <button
            type="button"
            className={`ontology-btn${!is2DView ? ' active' : ''}`}
            aria-pressed={!is2DView}
            data-testid="paper-view-mode-3d"
            onClick={() => onToggleViewMode(false)}
          >
            <Box size={14} aria-hidden="true" />
            <span>3D/4D 입체 지도</span>
          </button>
        </div>
      </div>

      {mode === 'live' ? (
        <div className="ontology-4d-panel" data-testid="paper-live-diagnosis-strip">
          <div className="ontology-scenario-chips" role="group" aria-label="4D 가상 상황 빠른 시작">
            {graph.scenarios.map(sc => (
              <button
                key={sc.id}
                type="button"
                data-testid={`paper-quick-scenario-${sc.id}`}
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
          <p className="ontology-4d-summary">
            <strong>지금 내 화면 실시간 진단 중 ({is2DView ? '2D 흐름도' : '3D/4D 입체 지도'})</strong> — 위 4개 시나리오 중 하나를 누르면 실제 주문을 내지 않고도 매수·익절·11게이트·불명 복구 흐름을 4단계로 재생해 볼 수 있습니다.
          </p>
        </div>
      ) : (
        <div className="ontology-4d-panel" data-testid="paper-scenario-panel">
          <div className="ontology-scenario-chips" role="group" aria-label="4D 가상 상황 선택">
            {graph.scenarios.map(sc => (
              <button
                key={sc.id}
                type="button"
                className={sc.id === scenarioId ? 'active' : undefined}
                aria-pressed={sc.id === scenarioId}
                data-testid={`paper-scenario-${sc.id}`}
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
              data-testid="paper-scenario-play"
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
              data-testid="paper-scenario-slider"
              aria-label="가상 상황 4단계 스크러버"
              onChange={e => onStageChange(Number(e.target.value) as 0 | 1 | 2 | 3)}
            />
            <span className="ontology-phase-badge" data-testid="paper-scenario-stage-badge">
              {activeStage.stepLabel} · {activeScenario.trackBadge}
            </span>
          </div>

          <div className="ontology-step-chips four">
            {activeScenario.stages.map(st => (
              <button
                key={st.stageIndex}
                type="button"
                className={st.stageIndex === stageIndex ? 'active' : undefined}
                data-testid={`paper-scenario-stage-${st.stageIndex}`}
                onClick={() => onStageChange(st.stageIndex)}
              >
                <strong>{st.stepLabel}</strong>
                <span>{st.title}</span>
              </button>
            ))}
          </div>

          <p className="ontology-4d-summary" aria-live={playing ? 'off' : 'polite'} data-testid="paper-scenario-narrative">
            <strong>{activeScenario.title}</strong> — {activeStage.beginnerNarrative}
          </p>
        </div>
      )}
    </section>
  );
}

interface PaperLensInspectorProps {
  graph: PaperLensGraph;
  selectedNode: OntologyNode | null;
  selectedOverlay: LiveNodeOverlay | null;
  deckMap: ReadonlyMap<string, OntologyDeck>;
  presentationMode: boolean;
  is2DView: boolean;
  onNavigate: (to: string) => void;
  onSelectNode: (nodeId: string) => void;
  onToggleViewMode: (to2D: boolean) => void;
}

const PAPER_DEEP_LINKS: readonly { href: string; label: string; desc: string }[] = [
  { href: '/paper#paper-autopilot', label: '자율 모의매매 (#paper-autopilot)', desc: '가동·즉시 해제·정책' },
  { href: '/paper#paper-entry', label: '종목·수동 주문 (#paper-entry)', desc: '시세 조회·11게이트' },
  { href: '/paper#paper-broker', label: '계좌·당일 대조 (#paper-broker)', desc: '계좌·주문 조회 버튼' },
  { href: '/paper#paper-ledger', label: '앱 주문 원장 (#paper-ledger)', desc: '원장·불명 복구 조회' },
  { href: '/paper#paper-cancel', label: '잔량 취소 (#paper-cancel)', desc: 'VTS 409 경계·예외' },
  { href: '/paper#paper-realtime', label: '실시간 대조 (#paper-realtime)', desc: '수동 실시간 중지' },
];

/** 모의매매 사용법 렌즈 우측 초보자 상세 인스펙터. */
export function PaperLensInspector(props: PaperLensInspectorProps) {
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

  if (!selectedNode || !selectedNode.paperDetail) {
    return (
      <div className="ontology-inspector-empty" data-testid="paper-inspector-overview">
        <h2>초보자 모의매매 요약</h2>
        <p>
          왼쪽 목록이나 2D/3D 화면에서 단계를 고르면 <strong>실제 화면 용어 → 한 줄 쉬운 번역</strong>과 지금 내 화면의 막힘 원인, 바로 이동 버튼이 표시됩니다.
        </p>

        {/* 3중 안전 한도 도해 */}
        <div className="ontology-metrics-box" data-testid="paper-triple-limits-box">
          <h3>3중 안전 한도 (2단계 · L2)</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>1차 · 전역 1회 / 종목</dt>
              <dd>{diagnosis.tripleLimits.globalMaxOrder} / {diagnosis.tripleLimits.globalMaxPosition}</dd>
            </div>
            <div>
              <dt>1차 · 전역 일일 손실</dt>
              <dd>{diagnosis.tripleLimits.globalDailyLoss}</dd>
            </div>
            <div>
              <dt>2차 · 자율 실효 (min)</dt>
              <dd className="tone-active">{diagnosis.tripleLimits.autopilotMaxOrder}</dd>
            </div>
            <div>
              <dt>3차 · 수동 수량 상한</dt>
              <dd>{diagnosis.tripleLimits.manualMaxQty}</dd>
            </div>
          </dl>
        </div>

        {/* 가동 차단 사유 & 수동 서버 독립 게이트 + 주문 폼 안내 */}
        <div className="ontology-metrics-box" data-testid="paper-inspector-blocks">
          <h3>
            <AlertTriangle size={13} aria-hidden="true" />
            <span>실시간 막힘 진단 (SSOT)</span>
          </h3>
          <p className="paper-inspector-sub" data-testid="paper-arm-vs-buy-status">
            <strong>{diagnosis.armStatusLabel}</strong> · <strong>{diagnosis.newBuyStatusLabel}</strong>
          </p>
          {!diagnosis.hasAutopilotSnapshot ? (
            <p className="paper-inspector-sub">
              자율 모의매매 스냅샷 미연결 · 확인 대기 상태입니다. /paper에서 서버 최신 상태를 확인하세요.
            </p>
          ) : diagnosis.armBlocks.length === 0 ? (
            <p className="paper-inspector-ok">
              {presentationMode
                ? '자동 자율매매 가동 차단 사유 ••건 (발표 마스킹)'
                : '자동 자율매매 가동 차단 사유 0건 — 가동 가능 상태입니다.'}
            </p>
          ) : (
            <ul className="paper-block-list">
              {diagnosis.armBlocks.map(block => (
                <li key={block.id}>
                  <span className="paper-block-reason">{block.reason}</span>
                  {block.actionHref && block.actionLabel && (
                    <button
                      type="button"
                      className="ontology-clear-btn"
                      onClick={() => onNavigate(block.actionHref!)}
                    >
                      {block.actionLabel}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="paper-manual-gates-note" data-testid="paper-manual-gates-note">
            <strong>
              길 B(수동 주문) 서버 독립 게이트 ({presentationMode ? '••건' : `${diagnosis.manualBlockingGates.length}건`}):
            </strong>
            {diagnosis.manualBlockingGates.length > 0 ? (
              <ul>
                {diagnosis.manualBlockingGates.slice(0, 3).map(reason => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            ) : (
              <p className="paper-inspector-sub">서버 상태 기준 확인됨 (긴급정지·원장·실시간 독립 차단 없음)</p>
            )}
            <p className="paper-inspector-sub">{diagnosis.manualFormCheckNote}</p>
          </div>
        </div>

        {/* 보유 요약 (KIS 전용 · DEMO 비혼입 · 발표 모드 전수 마스킹) */}
        <div className="ontology-metrics-box" data-testid="paper-inspector-holdings">
          <h3>KIS 모의 보유·원장 현황 (읽기 전용)</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>KIS 계좌·보유</dt>
              <dd>{diagnosis.holdingsSummaryLabel}</dd>
            </div>
            <div>
              <dt>KIS 당일 주문</dt>
              <dd>{diagnosis.todayOrdersSummaryLabel}</dd>
            </div>
            <div>
              <dt>앱 주문 원장</dt>
              <dd>{diagnosis.ledgerSummaryLabel}</dd>
            </div>
            <div>
              <dt>연결 전략 요약</dt>
              <dd>{diagnosis.strategyPreviewLabel}</dd>
            </div>
            {presentationMode ? (
              <div>
                <dt>보유 목록 미리보기</dt>
                <dd>보유 목록 비공개 (종목 수·상세 마스킹)</dd>
              </div>
            ) : (
              diagnosis.holdingPreviews.length > 0 && (
                <div>
                  <dt>보유 목록 미리보기</dt>
                  <dd>
                    {diagnosis.holdingPreviews.map(h => `${h.label} (${h.qtyText})`).join(', ')}
                  </dd>
                </div>
              )
            )}
          </dl>
          {presentationMode && (
            <p className="paper-mask-caption" data-testid="paper-mask-scope-note">
              프레젠테이션 마스킹은 현재 온톨로지 화면에만 적용됩니다. /paper 화면으로 이동하면 실제 모의 수치가 표시되니 주의하세요.
            </p>
          )}
        </div>

        {/* 5종 자동 정지 사유 안내 (순수 5종 · 현재 활성 차단 vs 직전 정지 이력 분리) */}
        <div className="ontology-metrics-box" data-testid="paper-inspector-halts">
          <h3>
            <ShieldAlert size={13} aria-hidden="true" />
            <span>5종 자동 정지 · 비상 복구 가이드</span>
          </h3>
          <ul className="paper-halt-list">
            {diagnosis.haltGuidanceItems.map(item => (
              <li key={item.id} className={item.active ? 'is-active' : undefined}>
                <div className="paper-halt-head">
                  <strong>{item.title}</strong>
                  <span
                    className={`ontology-status-chip tone-${
                      item.status === 'active'
                        ? 'alert'
                        : item.status === 'history' || item.status === 'pending'
                          ? 'warning'
                          : 'healthy'
                    }`}
                  >
                    {item.status === 'active'
                      ? '작동 중'
                      : item.status === 'pending'
                        ? '확인 대기'
                        : item.status === 'history'
                          ? '직전 정지 이력'
                          : '감시 중'}
                  </span>
                </div>
                <small>{item.description}</small>
              </li>
            ))}
          </ul>
        </div>

        {/* 별도 매수 차단·보류 래치 (일일 손실 한도·원장 매수 한도·기준 자산 미확인 등) */}
        <div className="ontology-metrics-box" data-testid="paper-inspector-latches">
          <h3>
            <Shield size={13} aria-hidden="true" />
            <span>매수 차단 · 보류 래치 (손실 한도·보호 전용)</span>
          </h3>
          <ul className="paper-halt-list">
            {diagnosis.buyBlockLatches.map(latch => (
              <li key={latch.id} className={latch.active ? 'is-active' : undefined}>
                <div className="paper-halt-head">
                  <strong>{latch.title}</strong>
                  <span
                    className={`ontology-status-chip tone-${
                      latch.status === 'active'
                        ? latch.tone
                        : latch.status === 'pending'
                          ? 'warning'
                          : 'healthy'
                    }`}
                  >
                    {latch.status === 'active'
                      ? '작동 중'
                      : latch.status === 'pending'
                        ? '확인 대기'
                        : '정상'}
                  </span>
                </div>
                <small>{latch.description}</small>
              </li>
            ))}
          </ul>
        </div>

        {/* /paper#구역 6종 딥링크 바로가기 */}
        <div className="ontology-metrics-box" data-testid="paper-deep-links-box">
          <h3>/paper 해당 구역으로 바로 이동</h3>
          <div className="paper-deeplink-grid">
            {PAPER_DEEP_LINKS.map(link => (
              <button
                key={link.href}
                type="button"
                className="ontology-btn paper-deeplink-btn"
                data-testid={`paper-deeplink-${link.href.split('#')[1]}`}
                onClick={() => onNavigate(link.href)}
              >
                <span>
                  <strong>{link.label.split(' (')[0]}</strong>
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

  const detail = selectedNode.paperDetail;
  const deck = deckMap.get(selectedNode.layer);

  return (
    <div className="paper-inspector-detail" data-testid="paper-inspector-detail">
      <div className="ontology-inspector-head">
        <div>
          <span className="ontology-inspector-layer" style={{ color: deck?.accent }}>
            {detail.stepNumber}단계 ({selectedNode.layer}) · {detail.stepTitle}
          </span>
          <h2>{selectedNode.label}</h2>
        </div>
        <span className={`ontology-status-chip tone-${selectedOverlay?.tone ?? 'healthy'}`}>
          {selectedOverlay?.statusBadge ?? '안내'}
        </span>
      </div>

      {/* 실제 화면 용어 + 초보자 한 줄 쉬운 번역 */}
      <div className="paper-translation-box" data-testid="paper-translation-box">
        <div className="paper-translation-row">
          <span className="paper-term-badge">실제 화면 용어</span>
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

      {/* 바로 이동 액션 버튼 */}
      <div className="ontology-inspector-actions">
        <button
          type="button"
          className="ontology-primary-btn"
          data-testid="paper-inspector-jump"
          onClick={() => onNavigate(detail.paperAnchorHref)}
        >
          <span>{detail.paperAnchorLabel}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
        {detail.secondaryHref && detail.secondaryLabel && (
          <button
            type="button"
            className="ontology-btn"
            data-testid="paper-inspector-secondary-jump"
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
          <span>{is2DView ? '3D/4D 지도에서 보기' : '2D 흐름도로 보기'}</span>
        </button>
      </div>

      {/* 실시간 읽기 전용 지표 */}
      {selectedOverlay && selectedOverlay.metrics.length > 0 && (
        <div className="ontology-metrics-box" data-testid="paper-inspector-live-metrics">
          <h3>지금 내 화면 상태 (실시간 읽기 전용)</h3>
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

      {/* 단계별 따라하기 체크리스트 */}
      <div className="ontology-metrics-box">
        <h3>초보자 따라하기 순서</h3>
        <ol className="paper-howto-list">
          {detail.howToSteps.map(step => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>

      {/* 실시간 소켓 충돌·가동 차단 빠른 점프 */}
      {(selectedNode.id === 'pl-realtime-socket' || selectedNode.id === 'pl-track-a-autopilot') && (
        <div className="ontology-metrics-box">
          <h3>소켓 점유 · 가동 차단 요약</h3>
          <p className="paper-inspector-sub">{diagnosis.socketConflict.explanation}</p>
          {diagnosis.armBlocks.length > 0 && (
            <ul className="paper-block-list">
              {diagnosis.armBlocks.map(b => (
                <li key={b.id}>{b.reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 다른 단계로 빠른 탐색 */}
      <div className="ontology-metrics-box">
        <h3>다음 단계 바로 보기</h3>
        <div className="paper-next-step-pills">
          {diagnosis.steps.map(st => (
            <button
              key={st.layer}
              type="button"
              className={`ontology-btn${st.layer === selectedNode.layer ? ' active' : ''}`}
              onClick={() => onSelectNode(st.primaryNodeId)}
            >
              <span>{st.stepNumber}단계 · {st.title.split(' ')[0]}</span>
            </button>
          ))}
        </div>
        {presentationMode && (
          <p className="paper-mask-caption" data-testid="paper-mask-scope-note">
            프레젠테이션 마스킹 ON — 현재 온톨로지 화면의 금액·수량·보유 종목명·전략명만 비공개 처리됩니다(/paper 이동 시 실제 모의 수치 표시 주의).
          </p>
        )}
      </div>
    </div>
  );
}
