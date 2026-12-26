import { ArrowRight, Cpu, Layers, Pause, Play, ShieldAlert, Sparkles } from 'lucide-react';
import { STRATEGY_UNAVAILABLE_BADGES } from './strategyLensData';
import type {
  LiveNodeOverlay,
  OntologyDeck,
  OntologyNode,
  StrategyClusterId,
  StrategyFourDMode,
  StrategyLensGraph,
} from './types';

interface StrategyLensFourDDeckProps {
  graph: StrategyLensGraph;
  mode: StrategyFourDMode;
  playing: boolean;
  timelineIndex: number;
  expandedClusters: ReadonlySet<StrategyClusterId>;
  presentationMode: boolean;
  onModeChange: (mode: StrategyFourDMode) => void;
  onTogglePlaying: () => void;
  onTimelineIndexChange: (idx: number) => void;
  onToggleCluster: (clusterId: StrategyClusterId) => void;
  onSelectSignalNode: (nodeId: string, clusterId: StrategyClusterId) => void;
}

/** 전략 렌즈 전용 4D 제어 덱 (라이브 신호·포지션 펄스 + 최근 5거래일 신호 타임라인 스크러버). */
export function StrategyLensFourDDeck(props: StrategyLensFourDDeckProps) {
  const {
    graph,
    mode,
    playing,
    timelineIndex,
    expandedClusters,
    presentationMode,
    onModeChange,
    onTogglePlaying,
    onTimelineIndexChange,
    onToggleCluster,
    onSelectSignalNode,
  } = props;

  const safeIdx = Math.max(0, Math.min(graph.timelineDays.length - 1, timelineIndex));
  const currentDay = graph.timelineDays[safeIdx];

  return (
    <section className="ontology-4d-deck" aria-label="전략 렌즈 4D 신호 및 클러스터 제어">
      <div className="ontology-mode-tabs" role="tablist" aria-label="전략 렌즈 4D 모드">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'live'}
          className={mode === 'live' ? 'active' : undefined}
          data-testid="ontology-strategy-mode-live"
          onClick={() => onModeChange('live')}
        >
          <Sparkles size={14} aria-hidden="true" />
          <span>라이브 신호·포지션 펄스</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'timeline'}
          className={mode === 'timeline' ? 'active' : undefined}
          data-testid="ontology-strategy-mode-timeline"
          onClick={() => onModeChange('timeline')}
        >
          <Play size={14} aria-hidden="true" />
          <span>최근 5거래일 신호 타임라인</span>
        </button>
      </div>

      {mode === 'live' ? (
        <div className="ontology-4d-panel" data-testid="ontology-strategy-live-panel">
          <div className="ontology-cluster-chips" role="group" aria-label="L3 전략 계통 클러스터 접기·펼치기">
            {graph.clusters.map(cluster => {
              const expanded = expandedClusters.has(cluster.id);
              return (
                <button
                  key={cluster.id}
                  type="button"
                  aria-pressed={expanded}
                  className={`ontology-cluster-chip${expanded ? ' active' : ''}`}
                  data-testid={`ontology-cluster-toggle-${cluster.id}`}
                  onClick={() => onToggleCluster(cluster.id)}
                >
                  <strong>{cluster.shortLabel}</strong>
                  <span>{expanded ? '펼침' : '접힘'}</span>
                </button>
              );
            })}
          </div>
          <p className="ontology-4d-summary">
            <strong>6계통 기본 접힘 · 클릭 시 InstancedMesh 펼침</strong> — 전략을 선택하면 L1(시장데이터·유니버스) → L2(지표) → L3(전략) → L4(가드레일·호환) → L5(주문·원장 표시 전용) 관통 경로만 선명하게 강조됩니다.
          </p>
        </div>
      ) : (
        <div className="ontology-4d-panel" data-testid="ontology-strategy-timeline-panel">
          <div className="ontology-4d-row">
            <button
              type="button"
              className="ontology-btn active"
              data-testid="ontology-strategy-timeline-play"
              onClick={onTogglePlaying}
            >
              {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              <span>{playing ? '일시정지' : '5거래일 재생'}</span>
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(0, graph.timelineDays.length - 1)}
              step={1}
              value={safeIdx}
              data-testid="ontology-strategy-timeline-slider"
              aria-label="최근 5거래일 신호 타임라인 선택"
              onChange={e => onTimelineIndexChange(Number(e.target.value))}
            />
            <span className="ontology-phase-badge" data-testid="ontology-strategy-timeline-date">
              {currentDay ? `${currentDay.day} KRX` : '최근 5거래일'}
            </span>
          </div>

          <div className="ontology-timeline-grid" role="group" aria-label="최근 5거래일 슬롯">
            {graph.timelineDays.map((day, idx) => (
              <button
                key={day.day}
                type="button"
                className={`ontology-timeline-cell${idx === safeIdx ? ' active' : ''}${day.isEmpty ? ' is-empty' : ''}`}
                data-testid={`ontology-timeline-day-${idx}`}
                onClick={() => onTimelineIndexChange(idx)}
              >
                <strong>{day.shortLabel}</strong>
                <span>{day.isEmpty ? '빈 칸' : presentationMode ? '신호 ••건' : `신호 ${day.signals.length}건`}</span>
              </button>
            ))}
          </div>

          <div className="ontology-timeline-signals" aria-live={playing ? 'off' : 'polite'}>
            {currentDay && !currentDay.isEmpty ? (
              <ul>
                {currentDay.signals.slice(0, 8).map(sig => (
                  <li key={sig.id}>
                    <button
                      type="button"
                      onClick={() => onSelectSignalNode(sig.nodeId, sig.clusterId)}
                    >
                      <span className={`ontology-status-chip tone-${sig.tone}`}>{sig.signalLabel}</span>
                      <strong>{sig.strategyLabel}</strong>
                      <small>{sig.statusLabel} · {sig.detail}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="ontology-4d-summary" data-testid="ontology-timeline-empty-slot">
                {currentDay?.day ?? '선택 거래일'}에는 저장 전략 평가(evaluations) 또는 SignalBook 관측 신호가 없습니다 (빈 칸).
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

interface StrategyLensInspectorProps {
  graph: StrategyLensGraph;
  selectedNode: OntologyNode | null;
  selectedOverlay: LiveNodeOverlay | null;
  deckMap: ReadonlyMap<string, OntologyDeck>;
  expandedClusters: ReadonlySet<StrategyClusterId>;
  presentationMode: boolean;
  isMicro2D: boolean;
  onNavigate: (to: string) => void;
  onToggleCluster: (clusterId: StrategyClusterId) => void;
  onSelectNode: (nodeId: string) => void;
  onOpenMicro2D: () => void;
}

/** 전략 렌즈 우측 상세 패널 (파라미터·지표·호환성·실가동 배지·4대 미제공 배지·스튜디오 열기). */
export function StrategyLensInspector(props: StrategyLensInspectorProps) {
  const {
    graph,
    selectedNode,
    selectedOverlay,
    deckMap,
    expandedClusters,
    presentationMode,
    isMicro2D,
    onNavigate,
    onToggleCluster,
    onSelectNode,
    onOpenMicro2D,
  } = props;

  const renderUnavailableSection = () => (
    <div className="ontology-unavailable-box" data-testid="ontology-unavailable-badges">
      <h3>
        <ShieldAlert size={13} aria-hidden="true" />
        <span>미제공 항목 (읽기 전용 경계)</span>
      </h3>
      <ul>
        {STRATEGY_UNAVAILABLE_BADGES.map(item => (
          <li key={item.id}>
            <div className="ontology-unavail-head">
              <strong>{item.label}</strong>
              <span className="ontology-unavail-badge">{item.badge}</span>
            </div>
            <small>{item.reason}</small>
          </li>
        ))}
      </ul>
    </div>
  );

  if (!selectedNode || !selectedNode.strategyDetail) {
    return (
      <div className="ontology-inspector-empty">
        <h2>전략 렌즈 탐색기</h2>
        <p>
          L3 계통 클러스터를 클릭해 펼친 뒤 전략을 선택하면 L1~L5 관통 경로, 파라미터, 필요 지표·유니버스, 환경 호환성 및 실가동 상태가 표시됩니다.
        </p>
        <div className="ontology-metrics-box">
          <h3>전략 인벤토리 요약 (읽기 전용)</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>정적 카탈로그</dt>
              <dd>{graph.counts.staticTotal}종 (단일 {graph.counts.staticSingle} · 배분 {graph.counts.staticPortfolio} · P1 {graph.counts.staticP1Ensemble})</dd>
            </div>
            <div>
              <dt>초보 추천 프리셋</dt>
              <dd>{graph.counts.beginnerPresets}종</dd>
            </div>
            <div>
              <dt>저장 사용자 전략</dt>
              <dd>
                {presentationMode
                  ? '•• / •• (실가동 ••)'
                  : `${graph.counts.savedUserShown} / 30 (실가동 ${graph.counts.savedUserActive})`}
              </dd>
            </div>
            <div>
              <dt>SignalBook 4계통</dt>
              <dd>
                {presentationMode
                  ? `활성 •• / ${graph.counts.signalBookFamilies}계통`
                  : `활성 ${graph.counts.signalBookActiveFamilies} / ${graph.counts.signalBookFamilies}계통`}
              </dd>
            </div>
          </dl>
        </div>
        <div className="ontology-quick-jumps">
          <button
            type="button"
            className="ontology-btn"
            onClick={() => {
              if (!expandedClusters.has('user')) onToggleCluster('user');
              onSelectNode('sl-cluster-user');
            }}
          >
            <Layers size={13} aria-hidden="true" />
            <span>저장 사용자 전략 클러스터 펼치기</span>
          </button>
          <button
            type="button"
            className="ontology-btn"
            onClick={() => {
              if (!expandedClusters.has('single')) onToggleCluster('single');
              onSelectNode('sl-cluster-single');
            }}
          >
            <Layers size={13} aria-hidden="true" />
            <span>정적 단일 11종 클러스터 펼치기</span>
          </button>
          <button
            type="button"
            className="ontology-btn"
            onClick={() => onSelectNode('sl-l4-effective-limits')}
          >
            <span>L4 전역 실행 한도 (effectiveLimits)</span>
          </button>
        </div>
        {renderUnavailableSection()}
      </div>
    );
  }

  const detail = selectedNode.strategyDetail;
  const deck = deckMap.get(selectedNode.layer);

  return (
    <>
      <div className="ontology-inspector-head">
        <div>
          <span className="ontology-inspector-layer" style={{ color: deck?.accent }}>
            {deck?.label ?? selectedNode.layer} · {detail.familyLabel}
          </span>
          <h2>{selectedNode.label}</h2>
        </div>
        <span className={`ontology-status-chip tone-${selectedOverlay?.tone ?? 'healthy'}`}>
          {selectedOverlay?.statusBadge ?? detail.environmentBadge}
        </span>
      </div>

      <div className="ontology-strategy-badges" data-testid="ontology-strategy-live-badges">
        <span className="ontology-id-pill">ID: {detail.displayId}</span>
        {detail.liveBadges.map(badge => (
          <span key={badge.label} className={`ontology-status-chip tone-${badge.tone}`}>
            {badge.label}
          </span>
        ))}
      </div>

      <p className="ontology-inspector-summary">{selectedNode.summary}</p>

      <div className="ontology-inspector-actions">
        <button
          type="button"
          className="ontology-primary-btn"
          data-testid="ontology-strategy-open-studio"
          onClick={() => onNavigate(detail.studioRoute)}
        >
          <span>{detail.studioLabel}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`ontology-btn${isMicro2D ? ' active' : ''}`}
          data-testid="ontology-inspector-open-2d"
          onClick={onOpenMicro2D}
        >
          <Cpu size={13} aria-hidden="true" />
          <span>{isMicro2D ? '2D 회로도 표시 중' : '2D 회로도 심화'}</span>
        </button>
        {detail.easyRoute && (
          <button
            type="button"
            className="ontology-btn"
            data-testid="ontology-strategy-open-easy"
            onClick={() => onNavigate(detail.easyRoute!)}
          >
            <span>{detail.easyLabel ?? '쉬운 전략에서 열기'}</span>
          </button>
        )}
        {selectedNode.isClusterHub && selectedNode.clusterId && (
          <button
            type="button"
            className="ontology-btn"
            data-testid="ontology-inspector-cluster-toggle"
            onClick={() => onToggleCluster(selectedNode.clusterId!)}
          >
            <span>{expandedClusters.has(selectedNode.clusterId) ? '클러스터 접기' : '클러스터 펼치기'}</span>
          </button>
        )}
      </div>

      {detail.threeLines && !presentationMode && (
        <div className="ontology-metrics-box">
          <h3>매매 원리 요약</h3>
          <ul className="ontology-three-lines">
            <li><strong>핵심:</strong> {detail.threeLines.coreIdea}</li>
            <li><strong>매수:</strong> {detail.threeLines.buyCondition}</li>
            <li><strong>매도·안전:</strong> {detail.threeLines.sellAndSafety}</li>
            <li><strong>주의:</strong> {detail.threeLines.caution}</li>
          </ul>
        </div>
      )}

      {detail.parameters.length > 0 && (
        <div className="ontology-metrics-box" data-testid="ontology-strategy-params">
          <h3>파라미터 및 상태</h3>
          <dl className="ontology-metrics-grid">
            {detail.parameters.map(param => (
              <div key={param.label}>
                <dt>{param.label}</dt>
                <dd>{param.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {(detail.requiredFields.length > 0 || detail.indicators.length > 0 || detail.universeItems.length > 0) && (
        <div className="ontology-metrics-box" data-testid="ontology-strategy-universe">
          <h3>필요 필드 · 지표 · 유니버스</h3>
          <dl className="ontology-metrics-grid">
            {detail.requiredFields.length > 0 && (
              <div>
                <dt>필요 시세 필드</dt>
                <dd>{detail.requiredFields.join(', ')}</dd>
              </div>
            )}
            {detail.indicators.length > 0 && (
              <div>
                <dt>사용 지표</dt>
                <dd>{detail.indicators.join(', ')}</dd>
              </div>
            )}
            {detail.universeItems.length > 0 && (
              <div>
                <dt>대상 종목·유니버스</dt>
                <dd>{detail.universeItems.join(', ')}</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {detail.compatibility && (
        <div className="ontology-metrics-box">
          <h3>환경 호환성 검증</h3>
          <dl className="ontology-metrics-grid">
            <div>
              <dt>일봉 백테스트</dt>
              <dd>{detail.compatibility.daily}</dd>
            </div>
            <div>
              <dt>DEMO (assertCloseOnly)</dt>
              <dd className={detail.compatibility.closeOnlyOk ? 'tone-active' : 'tone-warning'}>
                {detail.compatibility.demo}
              </dd>
            </div>
            <div>
              <dt>KIS 모의 (assertRealtimeRule)</dt>
              <dd className={detail.compatibility.realtimeOk ? 'tone-active' : 'tone-warning'}>
                {detail.compatibility.kisPaper}
              </dd>
            </div>
            <div>
              <dt>SignalBook 포함</dt>
              <dd className={detail.includedInSignalBook ? 'tone-active' : undefined}>
                {detail.includedInSignalBook ? '포함' : '미포함'}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {detail.guardrailNotes && detail.guardrailNotes.length > 0 && (
        <div className="ontology-metrics-box">
          <h3>포함 가드레일 상세</h3>
          <ul className="ontology-three-lines">
            {detail.guardrailNotes.map(note => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {graph.selectedThroughPath.nodeIds.length > 0 && (
        <div className="ontology-metrics-box" data-testid="ontology-strategy-through-path">
          <h3>L1~L5 관통 경로 ({graph.selectedThroughPath.nodeIds.length}노드)</h3>
          <div className="ontology-path-trail">
            {graph.selectedThroughPath.nodeIds.map(id => {
              const targetNode = graph.nodes.find(n => n.id === id);
              if (!targetNode) return null;
              return (
                <span key={id} className="ontology-path-step">
                  <button type="button" onClick={() => onSelectNode(id)}>
                    [{targetNode.layer}] {targetNode.shortLabel}
                  </button>
                </span>
              );
            })}
          </div>
        </div>
      )}

      {renderUnavailableSection()}
    </>
  );
}
