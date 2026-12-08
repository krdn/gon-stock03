import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CalendarCheck2,
  CheckCircle2,
  Compass,
  Cpu,
  Database,
  Info,
  Layers,
  Lock,
  Search,
  ShieldAlert,
  ShieldCheck,
  Workflow,
  X,
} from 'lucide-react';
import { useServerNow, useWorkbench } from '../context';
import { Panel, confirmedAt } from '../components/ui';
import {
  GUIDE_MUTUAL_EXCLUSION_MODES,
  GUIDE_SCREEN_CARDS,
  GUIDE_SCREEN_GROUPS,
  GUIDE_TROUBLESHOOT_CATEGORIES,
  GUIDE_TROUBLESHOOT_ROWS,
  GUIDE_WORKFLOW_STEPS,
  buildGuideLiveSummary,
  filterScreenCards,
  filterTroubleshootRows,
  type GuideScreenGroup,
  type GuideTone,
  type GuideTroubleshootCategory,
} from './guide-helpers';
import './guide.css';

const GUIDE_SECTIONS = [
  { id: 'guide-live', label: '실시간 안전 요약' },
  { id: 'guide-flow', label: '6단계 사용 흐름' },
  { id: 'guide-gates', label: '왜 주문이 안 나가지?' },
  { id: 'guide-screens', label: '16개 화면 지도' },
  { id: 'guide-architecture', label: '핵심 동작 원리' },
] as const;

const TONE_SVG_COLORS: Record<GuideTone, { stroke: string; fill: string; pillBg: string; pillText: string; dot: string }> = {
  ok: { stroke: '#087d72', fill: '#f0faf6', pillBg: '#dcf3ea', pillText: '#086455', dot: '#0b8a7a' },
  info: { stroke: '#2f62ad', fill: '#f3f7fd', pillBg: '#e1ecfb', pillText: '#234c8a', dot: '#2f62ad' },
  warn: { stroke: '#b7791f', fill: '#fffaf0', pillBg: '#fceccb', pillText: '#7c5012', dot: '#c58421' },
  danger: { stroke: '#b23b44', fill: '#fdf3f4', pillBg: '#fadce0', pillText: '#8f2830', dot: '#b23b44' },
  neutral: { stroke: '#7b8d98', fill: '#f5f7f9', pillBg: '#e7edf1', pillText: '#4d606c', dot: '#7b8d98' },
};

/**
 * `/guide` 100% 읽기 전용 시각화 사용 가이드 페이지.
 *
 * - 추가 네트워크 `fetch` 0건, `POST`/`PUT`/`DELETE` 0건으로 동작한다.
 * - `useWorkbench()`가 3초마다 검증·공급하는 `GET /api/state` 상태만 소비해 실시간 배지를 표시한다.
 * - 실행·토글·주문·긴급정지 버튼을 두지 않으며 모든 조치 동선은 기존 화면 `<Link>`로만 안내한다.
 */
export function Guide() {
  const { state, status, connection, paperRisk, realtime, available } = useWorkbench();
  const serverNow = useServerNow();

  const [selectedStep, setSelectedStep] = useState<number>(1);
  const [troubleshootCategory, setTroubleshootCategory] = useState<GuideTroubleshootCategory>('all');
  const [troubleshootQuery, setTroubleshootQuery] = useState('');
  const [screenGroup, setScreenGroup] = useState<GuideScreenGroup>('all');
  const [screenQuery, setScreenQuery] = useState('');

  const troubleshootSearchId = useId();
  const screenSearchId = useId();

  const live = useMemo(
    () =>
      buildGuideLiveSummary({
        state,
        status,
        connection,
        paperRisk,
        realtime,
        available,
        serverNow,
      }),
    [state, status, connection, paperRisk, realtime, available, serverNow],
  );

  const activeStepSpec =
    GUIDE_WORKFLOW_STEPS.find((step) => step.number === selectedStep) ?? GUIDE_WORKFLOW_STEPS[0];
  const activeStepStatus =
    live.stepStatuses.find((item) => item.stepNumber === activeStepSpec.number) ?? live.stepStatuses[0];

  const filteredTroubleshoot = useMemo(
    () => filterTroubleshootRows(GUIDE_TROUBLESHOOT_ROWS, troubleshootCategory, troubleshootQuery),
    [troubleshootCategory, troubleshootQuery],
  );

  const filteredScreens = useMemo(
    () => filterScreenCards(GUIDE_SCREEN_CARDS, screenGroup, screenQuery),
    [screenGroup, screenQuery],
  );

  const dangerBlockers = live.blockers.filter((b) => b.severity === 'danger');
  const warnBlockers = live.blockers.filter((b) => b.severity === 'warn');

  return (
    <div className="guide-page">
      {/* 상단 안내 히어로 & 섹션 빠른 이동 */}
      <section className="guide-hero" aria-label="사용 가이드 안내">
        <div className="guide-hero-copy">
          <div className="guide-hero-kicker">
            <BookOpen size={15} aria-hidden="true" />
            <span>100% 읽기 전용 · 추가 API 요청 0건 · 실전 80% + 핵심 원리 20%</span>
          </div>
          <h2>GON Stock 한눈에 이해하기</h2>
          <p>
            처음 사용하는 운영자도 10분 안에 전체 화면 구조, 6단계 운영 순서, 주문이 차단되는 Fail-Closed 안전장치,
            그리고 로컬 4303/4304·KIS 모의(VTS) 동작 원리를 실시간 상태 배지와 함께 확인할 수 있습니다.
          </p>
        </div>
        <div className="guide-hero-meta" aria-label="실시간 스냅샷 기준">
          <div className="guide-meta-row">
            <span>로컬 상태</span>
            <span className={`guide-pill tone-${live.localPhaseTone}`}>{live.localPhaseLabel}</span>
          </div>
          <div className="guide-meta-row">
            <span>최근 관측 (KST)</span>
            <strong>{confirmedAt(status.observedAt)}</strong>
          </div>
          <div className="guide-meta-row">
            <span>현재 서버 시각</span>
            <strong>{live.serverNowLabel}</strong>
          </div>
        </div>
      </section>

      <nav className="guide-jump-nav" aria-label="가이드 섹션 바로가기">
        {GUIDE_SECTIONS.map((section) => (
          <a key={section.id} href={`#${section.id}`} className="guide-jump-link">
            {section.label}
          </a>
        ))}
      </nav>

      {/* 상단 실시간 상태 보드 (Live Fail-Closed 요약) */}
      <section id="guide-live" className="guide-section" aria-labelledby="guide-live-heading">
        <Panel
          eyebrow="LIVE FAIL-CLOSED BOARD"
          title="실시간 안전 상태 요약 (GET /api/state)"
          action={
            <span className={`guide-pill tone-${live.trustworthy ? 'ok' : live.localPhaseTone}`}>
              {live.trustworthy ? '실시간 연동 중 (3초 폴링)' : `실시간 ${live.localPhaseLabel}`}
            </span>
          }
        >
          <h2 id="guide-live-heading" className="sr-only">
            실시간 안전 상태 요약
          </h2>

          {!live.trustworthy && (
            <div className="guide-banner tone-warn" role="status">
              <AlertTriangle size={18} aria-hidden="true" />
              <div>
                <strong>로컬 상태 API({live.localPhaseLabel})를 아직 신뢰할 수 없어 실시간 배지를 미확인으로 표시합니다.</strong>
                <p>
                  서버가 응답하지 않거나 최신 확인 전에는 정상(녹색)으로 표시하지 않습니다. 아래 6단계 흐름도·16개 화면 지도·점검표·동작 원리는 오프라인에서도 그대로 볼 수 있습니다.
                </p>
              </div>
              <Link className="button secondary small-button" to="/settings">
                연결 점검
              </Link>
            </div>
          )}

          <div className="guide-live-grid">
            {live.summaryBadges.map((item) => (
              <article key={item.id} className={`guide-live-card tone-${item.tone}`}>
                <div className="guide-live-card-head">
                  <span className="guide-live-label">{item.label}</span>
                  <span className={`guide-pill tone-${item.tone}`}>{item.badgeText}</span>
                </div>
                <strong className="guide-live-value">{item.value}</strong>
                <p className="guide-live-detail">{item.detail}</p>
                <Link className="guide-card-link" to={item.to}>
                  <span>{item.actionLabel}</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </article>
            ))}
          </div>

          {/* 지금 기준으로 주문이 막혀 있는 조건 자동 진단 */}
          <div className="guide-blockers-box" aria-label="현재 주문 차단 조건 자동 진단">
            <div className="guide-blockers-head">
              <div className="guide-blockers-title">
                {dangerBlockers.length > 0 ? (
                  <ShieldAlert size={18} className="guide-icon-danger" aria-hidden="true" />
                ) : warnBlockers.length > 0 ? (
                  <AlertTriangle size={18} className="guide-icon-warn" aria-hidden="true" />
                ) : live.trustworthy ? (
                  <CheckCircle2 size={18} className="guide-icon-ok" aria-hidden="true" />
                ) : (
                  <Info size={18} className="guide-icon-neutral" aria-hidden="true" />
                )}
                <h3>지금 기준으로 주문·가동에 영향을 주는 조건 ({live.blockers.length}건)</h3>
              </div>
              <span className="muted tiny">조치는 읽기 전용인 이 화면이 아니라 각 담당 화면에서 실행합니다.</span>
            </div>

            {live.blockers.length === 0 ? (
              <p className="guide-blockers-empty">
                현재 스냅샷 기준으로 사전 차단 조건이 감지되지 않았습니다. 실제 주문 전송 직전에도 서버가 정규장 시간창·실시간 호가(2초)·위험 한도를 한 번 더 검증합니다.
              </p>
            ) : (
              <ul className="guide-blockers-list">
                {live.blockers.map((blocker) => (
                  <li key={blocker.id} className={`guide-blocker-item severity-${blocker.severity}`}>
                    <div className="guide-blocker-body">
                      <div className="guide-blocker-top">
                        <span className={`guide-pill tone-${blocker.severity === 'danger' ? 'danger' : blocker.severity === 'warn' ? 'warn' : 'info'}`}>
                          {blocker.severity === 'danger' ? '차단' : blocker.severity === 'warn' ? '주의' : '안내'}
                        </span>
                        <strong>{blocker.title}</strong>
                      </div>
                      <p>{blocker.reason}</p>
                      <code className="guide-field-chip">{blocker.field}</code>
                    </div>
                    <Link className="button secondary small-button guide-blocker-cta" to={blocker.to}>
                      <span>{blocker.actionLabel}</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Panel>
      </section>

      {/* 섹션 1: 한눈에 보는 6단계 실전 사용 흐름 */}
      <section id="guide-flow" className="guide-section" aria-labelledby="guide-flow-heading">
        <Panel
          eyebrow="END-TO-END WORKFLOW · 80% CORE"
          title="한눈에 보는 6단계 실전 사용 흐름"
          action={
            <span className="guide-inline-caption">
              <Workflow size={14} aria-hidden="true" />
              <span>단계를 선택해 세부 절차와 바로가기를 확인하세요</span>
            </span>
          }
        >
          <h2 id="guide-flow-heading" className="sr-only">
            한눈에 보는 6단계 실전 사용 흐름
          </h2>

          {/* 커스텀 인라인 SVG 6단계 흐름도 */}
          <div className="guide-svg-frame">
            <svg
              className="guide-flow-svg"
              viewBox="0 0 960 210"
              role="img"
              aria-label="GON Stock 6단계 실전 운영 흐름도: 연결·한도에서 데이터·종목, 검증·승격, Shadow에서 모의 실행, 장중 관제, 장후 마감까지"
            >
              <defs>
                <marker
                  id="guide-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#7c9690" />
                </marker>
              </defs>

              {GUIDE_WORKFLOW_STEPS.map((step, index) => {
                const x = 16 + index * 158;
                const y = 26;
                const width = 138;
                const height = 152;
                const stepLive = live.stepStatuses[index];
                const palette = TONE_SVG_COLORS[stepLive?.tone ?? 'neutral'];
                const isSelected = step.number === selectedStep;

                return (
                  <g key={step.id}>
                    {index < GUIDE_WORKFLOW_STEPS.length - 1 && (
                      <line
                        x1={x + width + 2}
                        y1={y + height / 2}
                        x2={x + 154}
                        y2={y + height / 2}
                        stroke="#7c9690"
                        strokeWidth="2"
                        markerEnd="url(#guide-arrow)"
                      />
                    )}
                    <rect
                      x={x}
                      y={y}
                      width={width}
                      height={height}
                      rx="12"
                      fill={isSelected ? palette.fill : '#ffffff'}
                      stroke={isSelected ? palette.stroke : '#d6e0e5'}
                      strokeWidth={isSelected ? '2.5' : '1.4'}
                    />
                    <rect
                      x={x + 12}
                      y={y + 12}
                      width="52"
                      height="20"
                      rx="10"
                      fill={isSelected ? palette.stroke : '#101d29'}
                    />
                    <text
                      x={x + 38}
                      y={y + 26}
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight="700"
                      fill="#ffffff"
                    >
                      STEP {step.number}
                    </text>
                    <circle cx={x + width - 18} cy={y + 22} r="5" fill={palette.dot} />
                    <text
                      x={x + 12}
                      y={y + 62}
                      fontSize="14"
                      fontWeight="700"
                      fill="#162834"
                    >
                      {step.shortTitle}
                    </text>
                    <text x={x + 12} y={y + 84} fontSize="10.5" fill="#576975">
                      {step.links[0]?.to.replace(/\?.*$/, '')}
                    </text>
                    {step.links[1] && (
                      <text x={x + 12} y={y + 100} fontSize="10.5" fill="#576975">
                        {step.links[1].to.replace(/\?.*$/, '')}
                      </text>
                    )}
                    <rect
                      x={x + 10}
                      y={y + 116}
                      width={width - 20}
                      height="24"
                      rx="6"
                      fill={palette.pillBg}
                    />
                    <text
                      x={x + width / 2}
                      y={y + 132}
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight="600"
                      fill={palette.pillText}
                    >
                      {(stepLive?.badgeLabel ?? '미확인').slice(0, 14)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* 키보드 접근 가능한 6단계 선택 버튼 */}
          <div className="guide-step-selector" role="group" aria-label="운영 단계 선택">
            {GUIDE_WORKFLOW_STEPS.map((step, idx) => {
              const stepLive = live.stepStatuses[idx];
              const isSelected = step.number === selectedStep;
              return (
                <button
                  key={step.id}
                  type="button"
                  className={`guide-step-btn ${isSelected ? 'active' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => setSelectedStep(step.number)}
                >
                  <span className="guide-step-btn-top">
                    <small>STEP {step.number}</small>
                    <span className={`guide-dot tone-${stepLive?.tone ?? 'neutral'}`} aria-hidden="true" />
                  </span>
                  <strong>{step.shortTitle}</strong>
                  <span className={`guide-pill tone-${stepLive?.tone ?? 'neutral'}`}>
                    {stepLive?.badgeLabel ?? '미확인'}
                  </span>
                </button>
              );
            })}
          </div>

          {/* 선택된 단계 상세 카드 */}
          <article className="guide-step-detail" aria-live="polite">
            <div className="guide-step-detail-head">
              <div>
                <span className="eyebrow">STEP {activeStepSpec.number} / 6</span>
                <h3>{activeStepSpec.title}</h3>
                <p className="muted">{activeStepSpec.summary}</p>
              </div>
              <div className="guide-step-live-pill">
                <span className={`guide-pill tone-${activeStepStatus.tone}`}>
                  {activeStepStatus.badgeLabel}
                </span>
                <small>{activeStepStatus.liveNote}</small>
              </div>
            </div>

            <div className="guide-step-detail-grid">
              <div className="guide-step-tasks">
                <h4>이 단계에서 할 일</h4>
                <ol>
                  {activeStepSpec.tasks.map((task) => (
                    <li key={task}>{task}</li>
                  ))}
                </ol>
              </div>
              <div className="guide-step-caution">
                <h4>
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span>주의할 안전장치</span>
                </h4>
                <p>{activeStepSpec.caution}</p>
                <div className="guide-step-links">
                  {activeStepSpec.links.map((link) => (
                    <Link key={link.to} className="button secondary small-button" to={link.to}>
                      <span>{link.label}</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  ))}
                </div>
              </div>
            </div>
          </article>

          {/* 5대 실행 주체 상호 배타 규칙 (409 MODE_CONFLICT) */}
          <div className="guide-mutex-section">
            <div className="guide-mutex-head">
              <Lock size={16} aria-hidden="true" />
              <div>
                <h3>5대 실행 주체 상호 배타 규칙 (409 MODE_CONFLICT)</h3>
                <p>
                  동일 KIS 모의 계좌·WebSocket 소켓·원장 충돌을 막기 위해 아래 5개 실행 경로는 동시에 가동할 수 없습니다.
                </p>
              </div>
            </div>
            <div className="guide-mutex-grid">
              {GUIDE_MUTUAL_EXCLUSION_MODES.map((mode, idx) => (
                <article key={mode.id} className="guide-mutex-card">
                  <span className="guide-mutex-index">0{idx + 1}</span>
                  <strong>{mode.title}</strong>
                  <p>{mode.desc}</p>
                  <Link className="guide-card-link" to={mode.path}>
                    <span>{mode.path.replace(/\?.*$/, '')} 이동</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </Link>
                </article>
              ))}
            </div>
          </div>
        </Panel>
      </section>

      {/* 섹션 2: 왜 주문이 안 나가지? Fail-Closed 8중 안전 게이트 & 트러블슈팅 점검표 */}
      <section id="guide-gates" className="guide-section" aria-labelledby="guide-gates-heading">
        <Panel
          eyebrow="FAIL-CLOSED SAFETY GATES"
          title="왜 주문이 안 나가지? 8중 안전 게이트 & 즉시 점검표"
        >
          <h2 id="guide-gates-heading" className="sr-only">
            Fail-Closed 8중 안전 게이트와 트러블슈팅 점검표
          </h2>

          <p className="guide-section-intro">
            GON Stock은 확인되지 않은 상태를 허용하지 않는 <strong>Fail-Closed</strong> 구조입니다. 주문이 실행되려면 아래 8개 관문을 모두 통과해야 합니다.
          </p>

          <div className="guide-gates-grid">
            {live.gates.map((gate) => (
              <article key={gate.id} className={`guide-gate-card tone-${gate.tone}`}>
                <div className="guide-gate-head">
                  <span className="guide-gate-num">GATE {gate.order}</span>
                  <span className={`guide-pill tone-${gate.tone}`}>{gate.statusLabel}</span>
                </div>
                <h3>{gate.title}</h3>
                <code className="guide-field-chip">{gate.stateField}</code>
                <p className="guide-gate-summary">{gate.summary}</p>
                <p className="guide-gate-detail">{gate.detail}</p>
                <Link className="guide-card-link" to={gate.to}>
                  <span>{gate.actionLabel}</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </article>
            ))}
          </div>

          {/* 증상별 트러블슈팅 점검표 */}
          <div className="guide-troubleshoot-block">
            <div className="guide-subhead">
              <div>
                <h3>증상별 즉시 점검표</h3>
                <p className="muted">막힌 증상을 선택하거나 검색하면 확인할 GET /api/state 필드와 이동할 화면을 바로 찾을 수 있습니다.</p>
              </div>
              <span className="muted tiny">
                {filteredTroubleshoot.length} / {GUIDE_TROUBLESHOOT_ROWS.length}건
              </span>
            </div>

            <div className="guide-filter-bar">
              <div className="tabs" role="group" aria-label="트러블슈팅 분류 필터">
                {GUIDE_TROUBLESHOOT_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    className={troubleshootCategory === cat.id ? 'active' : ''}
                    aria-pressed={troubleshootCategory === cat.id}
                    onClick={() => setTroubleshootCategory(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <label className="search-field guide-search" htmlFor={troubleshootSearchId}>
                <Search size={14} aria-hidden="true" />
                <input
                  id={troubleshootSearchId}
                  type="search"
                  placeholder="증상·필드 검색 (예: shadow, halted, 20만원)"
                  value={troubleshootQuery}
                  onChange={(e) => setTroubleshootQuery(e.target.value)}
                />
                {troubleshootQuery && (
                  <button
                    type="button"
                    className="guide-clear-btn"
                    aria-label="트러블슈팅 검색어 지우기"
                    onClick={() => setTroubleshootQuery('')}
                  >
                    <X size={13} />
                  </button>
                )}
              </label>
            </div>

            {filteredTroubleshoot.length === 0 ? (
              <div className="guide-empty-inline" role="status">
                조건에 맞는 점검 항목이 없습니다. 분류를 전체로 바꾸거나 검색어를 지워 보세요.
              </div>
            ) : (
              <div className="guide-troubleshoot-list" role="region" aria-label="트러블슈팅 점검 결과">
                {filteredTroubleshoot.map((row) => (
                  <article key={row.id} className="guide-ts-row">
                    <div className="guide-ts-symptom">
                      <strong>{row.symptom}</strong>
                      <code className="guide-field-chip">{row.field}</code>
                    </div>
                    <p className="guide-ts-action">{row.action}</p>
                    <Link className="button secondary small-button guide-ts-link" to={row.to}>
                      <span>{row.linkLabel}</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  </article>
                ))}
              </div>
            )}
          </div>
        </Panel>
      </section>

      {/* 섹션 3: 전체 16개 화면 한눈에 지도 */}
      <section id="guide-screens" className="guide-section" aria-labelledby="guide-screens-heading">
        <Panel
          eyebrow="ALL 16 SCREENS DIRECTORY"
          title="전체 16개 화면 한눈에 지도"
          action={
            <span className="muted tiny">
              <Compass size={14} className="guide-inline-icon" aria-hidden="true" />
              {filteredScreens.length} / {GUIDE_SCREEN_CARDS.length}개 화면
            </span>
          }
        >
          <h2 id="guide-screens-heading" className="sr-only">
            전체 16개 화면 한눈에 지도
          </h2>

          <div className="guide-filter-bar">
            <div className="tabs" role="group" aria-label="화면 그룹 필터">
              {GUIDE_SCREEN_GROUPS.map((group) => (
                <button
                  key={group}
                  type="button"
                  className={screenGroup === group ? 'active' : ''}
                  aria-pressed={screenGroup === group}
                  onClick={() => setScreenGroup(group)}
                >
                  {group === 'all' ? '전체 (16)' : group}
                </button>
              ))}
            </div>
            <label className="search-field guide-search" htmlFor={screenSearchId}>
              <Search size={14} aria-hidden="true" />
              <input
                id={screenSearchId}
                type="search"
                placeholder="화면명·경로·역할 검색 (예: /paper, 전략)"
                value={screenQuery}
                onChange={(e) => setScreenQuery(e.target.value)}
              />
              {screenQuery && (
                <button
                  type="button"
                  className="guide-clear-btn"
                  aria-label="화면 지도 검색어 지우기"
                  onClick={() => setScreenQuery('')}
                >
                  <X size={13} />
                </button>
              )}
            </label>
          </div>

          {filteredScreens.length === 0 ? (
            <div className="guide-empty-inline" role="status">
              검색 조건과 일치하는 화면이 없습니다.
            </div>
          ) : (
            <div className="guide-screens-grid">
              {filteredScreens.map((screen) => (
                <article key={screen.id} className="guide-screen-card">
                  <div className="guide-screen-head">
                    <span className="badge">{screen.group}</span>
                    <code className="guide-route-chip">{screen.path}</code>
                  </div>
                  <h3>{screen.title}</h3>
                  <p className="guide-screen-role">{screen.role}</p>
                  <dl className="guide-screen-dl">
                    <div>
                      <dt>핵심 조작</dt>
                      <dd>{screen.keyActions}</dd>
                    </div>
                    <div>
                      <dt>다음 연결</dt>
                      <dd>{screen.nextFlow}</dd>
                    </div>
                  </dl>
                  <Link className="button secondary small-button guide-screen-cta" to={screen.path}>
                    <span>{screen.title} 열기</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </Link>
                </article>
              ))}
            </div>
          )}
        </Panel>
      </section>

      {/* 섹션 4: 핵심 동작 원리 (20%) */}
      <section id="guide-architecture" className="guide-section" aria-labelledby="guide-arch-heading">
        <Panel
          eyebrow="ARCHITECTURE & SAFETY PRINCIPLES · 20% CORE"
          title="핵심 동작 원리 & 운영 구조"
        >
          <h2 id="guide-arch-heading" className="sr-only">
            핵심 동작 원리 및 운영 구조
          </h2>

          {/* 커스텀 인라인 SVG 시스템 구조도 */}
          <div className="guide-svg-frame">
            <svg
              className="guide-arch-svg"
              viewBox="0 0 960 300"
              role="img"
              aria-label="GON Stock 운영 아키텍처: 4303 Vite 웹에서 4304 Node API로 프록시하고, Infisical 메모리 키와 flock 단일 잠금 아래 KIS 모의 VTS만 호출하며 운영 SQLite와 연구 SQLite를 물리 격리합니다"
            >
              <defs>
                <marker
                  id="guide-arch-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#4f746b" />
                </marker>
              </defs>

              {/* 4303 Vite Web */}
              <rect x="20" y="24" width="220" height="128" rx="12" fill="#f2f8f6" stroke="#087d72" strokeWidth="1.8" />
              <text x="36" y="50" fontSize="11" fontWeight="700" fill="#087d72">PORT 4303 · DEV WEB</text>
              <text x="36" y="74" fontSize="15" fontWeight="700" fill="#101d29">Vite 프론트엔드</text>
              <text x="36" y="96" fontSize="11" fill="#4b5e6a">• /api → 127.0.0.1:4304 프록시</text>
              <text x="36" y="114" fontSize="11" fill="#4b5e6a">• KIS_* / INFISICAL_* 환경 제거</text>
              <text x="36" y="132" fontSize="11" fill="#4b5e6a">• 3초 폴링 + Zod 스키마 검증</text>

              {/* Arrow 4303 -> 4304 */}
              <line x1="242" y1="88" x2="296" y2="88" stroke="#4f746b" strokeWidth="2" markerEnd="url(#guide-arch-arrow)" />
              <text x="269" y="78" textAnchor="middle" fontSize="10" fontWeight="600" fill="#4f746b">/api</text>

              {/* 4304 Node API */}
              <rect x="300" y="24" width="276" height="128" rx="12" fill="#ffffff" stroke="#101d29" strokeWidth="1.8" />
              <text x="316" y="50" fontSize="11" fontWeight="700" fill="#101d29">PORT 4304 · LOCAL API SERVER</text>
              <text x="316" y="74" fontSize="15" fontWeight="700" fill="#101d29">Node HTTP API · PaperBroker</text>
              <text x="316" y="96" fontSize="11" fill="#4b5e6a">• Infisical dev /kis 메모리 전용 주입</text>
              <text x="316" y="114" fontSize="11" fill="#4b5e6a">• KisClient 직렬 큐 (spacing 1100ms)</text>
              <text x="316" y="132" fontSize="11" fill="#4b5e6a">• 주문 POST 자동 재전송 0회(불명 보존)</text>

              {/* Arrow 4304 -> KIS VTS */}
              <line x1="578" y1="88" x2="634" y2="88" stroke="#4f746b" strokeWidth="2" markerEnd="url(#guide-arch-arrow)" />
              <text x="606" y="78" textAnchor="middle" fontSize="10" fontWeight="600" fill="#4f746b">VTS</text>

              {/* KIS VTS */}
              <rect x="638" y="24" width="302" height="128" rx="12" fill="#fdf6f0" stroke="#b7791f" strokeWidth="1.8" />
              <text x="654" y="50" fontSize="11" fontWeight="700" fill="#8f5b14">KIS PAPER ONLY · VTS</text>
              <text x="654" y="74" fontSize="15" fontWeight="700" fill="#101d29">한국투자증권 모의투자 서버</text>
              <text x="654" y="96" fontSize="11" fill="#5e492e">• 허용: VTTC* · FHKST* (29443 / WS 31000)</text>
              <text x="654" y="114" fontSize="11" fontWeight="700" fill="#a12f38">• 차단: 실전 도메인 · TTTC* 원천 예외</text>
              <text x="654" y="132" fontSize="11" fill="#5e492e">• 외부 배치 잠금: flock /tmp/gon-stock03-kis.lock</text>

              {/* Vertical arrows down to storage */}
              <line x1="382" y1="154" x2="382" y2="188" stroke="#4f746b" strokeWidth="1.8" markerEnd="url(#guide-arch-arrow)" />
              <line x1="520" y1="154" x2="520" y2="188" stroke="#4f746b" strokeWidth="1.8" markerEnd="url(#guide-arch-arrow)" />

              {/* Workspace SQLite */}
              <rect x="20" y="192" width="420" height="90" rx="10" fill="#f7fafc" stroke="#5b7382" strokeWidth="1.5" />
              <text x="36" y="216" fontSize="11" fontWeight="700" fill="#355162">운영 원장 · .local/workspace.sqlite (WAL · 0600 · O_NOFOLLOW)</text>
              <text x="36" y="238" fontSize="11" fill="#4b5e6a">• DEMO 원장 · KIS 주문/감사 원장 · 장전 계획 · 자율 모의매매 상태</text>
              <text x="36" y="258" fontSize="11" fill="#4b5e6a">• 공개 마스터 · KIS 저장 일봉 · 백테스트 실험 · 매매일지</text>

              {/* Isolation badge */}
              <rect x="448" y="220" width="60" height="32" rx="6" fill="#fadce0" stroke="#b23b44" strokeWidth="1.2" />
              <text x="478" y="240" textAnchor="middle" fontSize="10" fontWeight="700" fill="#8f2830">물리 격리</text>

              {/* Research SQLite */}
              <rect x="516" y="192" width="424" height="90" rx="10" fill="#f3f7fd" stroke="#2f62ad" strokeWidth="1.5" />
              <text x="532" y="216" fontSize="11" fontWeight="700" fill="#234c8a">연구 원장 · .local/research.sqlite (FORBIDDEN_SHARED_WORKSPACE_DB)</text>
              <text x="532" y="238" fontSize="11" fill="#4b5e6a">• 전략 스튜디오 진화 라운드 · 게놈 · Shadow Arena · 승격 후보</text>
              <text x="532" y="258" fontSize="11" fill="#4b5e6a">• Append-Only corporate_action_factors 원장 (운영 API는 readOnly 조회만)</text>
            </svg>
          </div>

          <div className="guide-arch-facts">
            <article className="guide-fact-card">
              <div className="guide-fact-icon"><Cpu size={18} aria-hidden="true" /></div>
              <h3>4303 vs 4304 vs E2E(4314)</h3>
              <p>
                개발 시 <code>4303</code>은 Vite 화면(비밀키 제거)이며 <code>/api</code>를 <code>4304</code> 로컬 API로 프록시합니다.
                <code>npm start</code>는 <code>4304</code> 단독으로 <code>dist/</code>와 API를 함께 서빙하고, Playwright E2E는 <code>4314</code>(또는 <code>E2E_PORT</code>)의 메모리 DB와 빈 키로 완전 격리됩니다.
              </p>
            </article>
            <article className="guide-fact-card">
              <div className="guide-fact-icon"><Database size={18} aria-hidden="true" /></div>
              <h3>SQLite 2원장 격리 &amp; flock 잠금</h3>
              <p>
                <code>workspace.sqlite</code>와 <code>research.sqlite</code>는 심볼릭·하드링크 충돌까지 차단해 물리 격리합니다.
                외부 일봉 수집 CLI는 <code>flock -n /tmp/gon-stock03-kis.lock</code>으로 단일 실행을 보장하며 타 프로세스 락 파일 inode를 절대 덮어쓰지 않습니다.
              </p>
            </article>
            <article className="guide-fact-card">
              <div className="guide-fact-icon"><CalendarCheck2 size={18} aria-hidden="true" /></div>
              <h3>2027 KRX 달력 · 2028 Fail-Closed</h3>
              <p>
                2022~2027 다년 검증 스냅샷과 2026~2027 운영 창을 분리하고, 만료 30일 전 경고를 표시합니다.
                2028년 이후 및 미공지 특수일(<code>2027-01-04</code>, <code>2027-11-18</code>)은 자동 차단합니다.
              </p>
            </article>
            <article className="guide-fact-card">
              <div className="guide-fact-icon"><Layers size={18} aria-hidden="true" /></div>
              <h3>기업행위 원장 &amp; 자율 모의매매 보호</h3>
              <p>
                <code>corporate_action_factors</code>는 공시 원천 기반 Append-Only 원장으로 KIS 비율 역산을 금지하고 <code>RawExecutionEvidence</code> 진단 코드를 제공합니다.
                <code>/paper</code> 자율 모의매매는 3단 우선순위 큐, <code>defense_only_rest</code> 강등, 원장 950/1,000건 보호매도 슬롯을 적용합니다.
              </p>
            </article>
          </div>
        </Panel>
      </section>
    </div>
  );
}
