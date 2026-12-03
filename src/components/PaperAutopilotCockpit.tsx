import './PaperAutopilotCockpit.css';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  ChevronDown,
  Power,
  PowerOff,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { won } from '../../shared/model';
import {
  AUTOPILOT_LEDGER_HARD_CAP,
  MAX_AUTOPILOT_WS_SUBSCRIPTIONS,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import { useWorkbench } from '../context';
import { formatIsoKst, formatIsoTimeKst, formatSignedPct, formatSignedWon } from '../pages/paper-helpers';
import {
  AUTOPILOT_EVENT_KIND_LABELS,
  AUTOPILOT_HALT_GUIDANCE,
  AUTOPILOT_PHASE_META,
  AUTOPILOT_SOCKET_OWNER_LABELS,
  AUTOPILOT_SOURCE_LABELS,
  AUTOPILOT_WS_MODE_META,
  buildPolicyUpdatePayload,
  defaultPolicyFormDraft,
  evaluateArmBlocks,
  evaluatePolicyDraft,
  formatAutopilotActionError,
  formatVoteChip,
  getStopDistanceTone,
  policyToFormDraft,
  readAutopilotSnapshot,
  type CockpitTone,
  type PolicyFormDraft,
} from './paper-autopilot-helpers';

type CockpitTabId = 'candidates' | 'positions' | 'logs';

interface CockpitActionFeedback {
  kind: 'ok' | 'danger';
  text: string;
}

interface PaperAutopilotCockpitProps {
  /** 해시 링크(`#paper-cancel` 등) 클릭 시 동일 페이지 섹션으로 스크롤·포커스 이동시키는 콜백. */
  onJumpToSection?: (sectionId: string) => void;
}

const MAX_VISIBLE_EVENTS = 20;

/**
 * `/paper` 상단에 배치되는 자율 모의매매 통합 관제판(`PaperAutopilotCockpit`).
 *
 * - `useWorkbench().state.autopilot`을 단일 진실 원천으로 렌더링하며 마운트 시 추가 fetch를 수행하지 않는다.
 * - `state.autopilot`이 없는 구 스냅샷 환경에서도 오류 없이 비활성 요약을 표시한다.
 * - 기기 시계를 직접 호출하지 않고 서버 ISO 시각만 KST로 포맷한다.
 */
export function PaperAutopilotCockpit({ onJumpToSection }: PaperAutopilotCockpitProps) {
  const { state, act, busy, available } = useWorkbench();
  const autopilot = readAutopilotSnapshot(state);

  const idPrefix = useId();
  const [activeTab, setActiveTab] = useState<CockpitTabId>('candidates');
  const [pendingAction, setPendingAction] = useState<'arm' | 'disarm' | 'policy' | null>(null);
  const [feedback, setFeedback] = useState<CockpitActionFeedback | null>(null);

  const tabRefs = useRef<Record<CockpitTabId, HTMLButtonElement | null>>({
    candidates: null,
    positions: null,
    logs: null,
  });

  const [draft, setDraft] = useState<PolicyFormDraft>(() =>
    autopilot ? policyToFormDraft(autopilot.policy) : defaultPolicyFormDraft(),
  );
  const [draftRevision, setDraftRevision] = useState<number | null>(() => autopilot?.revision ?? null);

  const policyEvaluation = useMemo(() => {
    if (!autopilot) return null;
    return evaluatePolicyDraft(draft, autopilot.policy);
  }, [autopilot, draft]);

  const isDirty = (policyEvaluation?.changedCount ?? 0) > 0;

  // 서버 정책이 새로 로드되거나 편집 중이 아닐 때 최신 리비전에 초안을 자동 동기화한다.
  useEffect(() => {
    if (!autopilot) return;
    if (draftRevision === null || (!isDirty && draftRevision !== autopilot.revision)) {
      setDraft(policyToFormDraft(autopilot.policy));
      setDraftRevision(autopilot.revision);
    }
  }, [autopilot, draftRevision, isDirty]);

  function handleHashLinkClick(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!href.startsWith('#') || !onJumpToSection) return;
    event.preventDefault();
    onJumpToSection(href.slice(1));
  }

  function renderRecoveryLink(label: string, href: string, isHashLink: boolean, className: string) {
    if (isHashLink) {
      return (
        <a
          href={href}
          className={className}
          onClick={event => handleHashLinkClick(event, href)}
        >
          {label}
          <ArrowUpRight size={13} aria-hidden="true" />
        </a>
      );
    }
    return (
      <Link to={href} className={className}>
        {label}
        <ArrowUpRight size={13} aria-hidden="true" />
      </Link>
    );
  }

  // 구 스냅샷(`state.autopilot === undefined`) 하위 호환 비활성 요약 카드
  if (!autopilot) {
    return (
      <section
        id="paper-autopilot"
        className="panel ap-cockpit ap-cockpit-fallback paper-anchor"
        aria-label="자율 모의매매 통합 관제판"
        tabIndex={-1}
      >
        <div className="ap-header">
          <div className="ap-title-block">
            <div className="ap-title-row">
              <Bot size={18} aria-hidden="true" />
              <h2>자율 모의매매 통합 관제판</h2>
              <span className="ap-pill tone-neutral">
                <span className="ap-pill-dot" aria-hidden="true" />
                미연결 · 대기
              </span>
            </div>
            <p className="ap-status-message">자율 모의매매 미연결/대기 — 서버 최신 상태에서 활성화 가능</p>
            <p className="ap-meta-line">
              로컬 서버가 자율 모의매매 스냅샷을 제공하면 원클릭 가동·기회 큐·방어 포지션·정책 편집이 활성화됩니다. 하단
              수동 KIS 모의 주문과 원장 대조는 그대로 사용할 수 있습니다.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const phaseMeta = AUTOPILOT_PHASE_META[autopilot.phase];
  const wsMeta = AUTOPILOT_WS_MODE_META[autopilot.wsMode];
  const armBlocks = evaluateArmBlocks({ available, state, autopilot });
  const isRestricted = autopilot.phase === 'restricted_disabled';
  const armDisabled = armBlocks.length > 0 || !available || busy || pendingAction !== null;
  const disarmDisabled = !available || busy || pendingAction !== null;

  const haltGuide = autopilot.haltReason ? AUTOPILOT_HALT_GUIDANCE[autopilot.haltReason] : null;
  const showHaltBanner = autopilot.haltReason !== null || autopilot.phase === 'halted';
  const showDefenseBanner = autopilot.wsMode === 'defense_only_rest' || autopilot.phase === 'defense_only_rest';
  const showLossLatchBanner = autopilot.lossLatch.locked;
  const showCalendarWarning = Boolean(autopilot.calendarWarning);

  const visibleEvents = autopilot.events.slice(0, MAX_VISIBLE_EVENTS);
  const candidates = autopilot.signalBook?.candidates ?? [];
  const positions = autopilot.positions;
  const dailyClose = autopilot.dailyClose;

  const sessionTone: CockpitTone =
    !autopilot.session.hasKisCredentials
      ? 'danger'
      : autopilot.session.socketOwner === 'morning' || autopilot.session.socketOwner === 'manual'
        ? 'warn'
        : autopilot.session.wsOwned || autopilot.session.reconciledAt
          ? 'ok'
          : 'neutral';

  const signalBookTone: CockpitTone =
    !autopilot.signalBook
      ? 'neutral'
      : autopilot.signalBook.cautiousMacro || autopilot.signalBook.warnings.length > 0
        ? 'warn'
        : 'ok';

  const sizingTone: CockpitTone = !autopilot.effectiveLimits.ledgerBuyAllowed
    ? 'warn'
    : autopilot.effectiveLimits.ledgerProtectiveExitSlotsRemaining <= 25
      ? 'danger'
      : 'ok';

  const executionTone: CockpitTone =
    autopilot.wsMode === 'live_ws'
      ? 'ok'
      : autopilot.wsMode === 'defense_only_rest'
        ? 'warn'
        : autopilot.wsMode === 'connecting'
          ? 'info'
          : 'neutral';

  const defenseTone: CockpitTone = autopilot.lossLatch.locked
    ? 'danger'
    : dailyClose
      ? dailyClose.completeness === 'complete'
        ? 'ok'
        : 'warn'
      : positions.length > 0
        ? 'info'
        : 'neutral';

  const dailyPnlFormatted = formatSignedWon(
    autopilot.lossLatch.drawdown !== null ? -autopilot.lossLatch.drawdown : null,
  );

  async function handleArm() {
    if (!autopilot || armDisabled) return;
    setPendingAction('arm');
    setFeedback(null);
    try {
      const result = await act<{ autopilot?: PaperAutopilotSnapshot; message?: string }>('autopilot/arm', {
        expectedRevision: autopilot.revision,
      });
      setFeedback({
        kind: 'ok',
        text: result?.message ?? '자율 모의매매 감시를 가동했습니다.',
      });
    } catch (error) {
      setFeedback({
        kind: 'danger',
        text: formatAutopilotActionError(error, '자율 모의매매 가동 요청을 처리하지 못했습니다.'),
      });
    } finally {
      setPendingAction(null);
    }
  }

  async function handleDisarm() {
    if (!autopilot || disarmDisabled) return;
    setPendingAction('disarm');
    setFeedback(null);
    try {
      const result = await act<{ autopilot?: PaperAutopilotSnapshot; message?: string }>('autopilot/disarm', {
        reason: '사용자 UI 즉시 해제 요청',
      });
      setFeedback({
        kind: 'ok',
        text: result?.message ?? '자율 모의매매를 즉시 해제했습니다.',
      });
    } catch (error) {
      setFeedback({
        kind: 'danger',
        text: formatAutopilotActionError(error, '자율 모의매매 해제 요청을 처리하지 못했습니다.'),
      });
    } finally {
      setPendingAction(null);
    }
  }

  async function handlePolicySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!autopilot || !policyEvaluation || isRestricted || !available || busy || pendingAction !== null) return;
    if (policyEvaluation.hasErrors || policyEvaluation.changedCount === 0) return;

    const expectedRevision = draftRevision ?? autopilot.revision;
    const payload = buildPolicyUpdatePayload(expectedRevision, policyEvaluation.patch);
    if (!payload) {
      setFeedback({
        kind: 'danger',
        text: '정책 입력값이 허용 범위를 벗어났습니다. 표시된 오류 항목을 수정하세요.',
      });
      return;
    }

    setPendingAction('policy');
    setFeedback(null);
    try {
      const result = await act<{ autopilot?: PaperAutopilotSnapshot; message?: string }>('autopilot/policy', payload);
      if (result?.autopilot) {
        setDraft(policyToFormDraft(result.autopilot.policy));
        setDraftRevision(result.autopilot.revision);
      }
      setFeedback({
        kind: 'ok',
        text: result?.message ?? '자율 모의매매 정책을 저장했습니다.',
      });
    } catch (error) {
      setFeedback({
        kind: 'danger',
        text: formatAutopilotActionError(error, '자율 모의매매 정책을 저장하지 못했습니다.'),
      });
    } finally {
      setPendingAction(null);
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, currentId: CockpitTabId) {
    const order: CockpitTabId[] = ['candidates', 'positions', 'logs'];
    const idx = order.indexOf(currentId);
    let nextId: CockpitTabId | null = null;
    if (event.key === 'ArrowRight') nextId = order[(idx + 1) % order.length];
    else if (event.key === 'ArrowLeft') nextId = order[(idx - 1 + order.length) % order.length];
    else if (event.key === 'Home') nextId = order[0];
    else if (event.key === 'End') nextId = order[order.length - 1];

    if (nextId) {
      event.preventDefault();
      setActiveTab(nextId);
      tabRefs.current[nextId]?.focus();
    }
  }

  const revisionDrift = draftRevision !== null && draftRevision !== autopilot.revision && isDirty;
  const policyErrors = policyEvaluation?.errors ?? {};
  const savePolicyDisabled =
    !available
    || busy
    || pendingAction !== null
    || isRestricted
    || !isDirty
    || Boolean(policyEvaluation?.hasErrors);

  return (
    <section
      id="paper-autopilot"
      className="panel ap-cockpit paper-anchor"
      aria-label="자율 모의매매 통합 관제판"
      tabIndex={-1}
    >
      {/* 1. 마스터 컨트롤 헤더 & 즉시 가동/해제 스위치 */}
      <header className="ap-header">
        <div className="ap-title-block">
          <div className="ap-title-row">
            <Bot size={18} aria-hidden="true" />
            <h2>자율 모의매매 통합 관제판</h2>
            <span className={`ap-pill tone-${phaseMeta.tone}`} data-testid="autopilot-phase-badge">
              <span className="ap-pill-dot" aria-hidden="true" />
              {phaseMeta.label}
            </span>
            <span className={`ap-pill tone-${wsMeta.tone}`} data-testid="autopilot-wsmode-badge">
              연결 · {wsMeta.label}
            </span>
            <span className={`ap-pill ${autopilot.policy.executionMode === 'shadow' ? 'tone-info' : 'tone-neutral'}`}>
              {autopilot.policy.executionMode === 'shadow' ? 'Shadow 관찰' : '실전형 모의'}
            </span>
          </div>
          <p className="ap-status-message">{autopilot.message}</p>
          <div className="ap-meta-line">
            <span>거래일 {autopilot.day}</span>
            <span>정책 리비전 r{autopilot.revision}</span>
            <span>{autopilot.armed ? `가동 시각 ${formatIsoKst(autopilot.armedAt)}` : '비가동 대기'}</span>
          </div>
        </div>

        <div className="ap-master-controls">
          {autopilot.armed ? (
            <button
              type="button"
              className="button ap-master-btn disarm"
              disabled={disarmDisabled}
              onClick={() => void handleDisarm()}
            >
              <PowerOff size={16} aria-hidden="true" />
              {pendingAction === 'disarm' ? '해제 처리 중…' : '자율 모의매매 즉시 해제'}
            </button>
          ) : (
            <button
              type="button"
              className="button ap-master-btn arm"
              disabled={armDisabled}
              onClick={() => void handleArm()}
            >
              <Power size={16} aria-hidden="true" />
              {pendingAction === 'arm' ? '가동 준비 중…' : '자율 모의매매 가동'}
            </button>
          )}
          <span className="ap-master-hint">
            {autopilot.armed
              ? '해제 시 신규 진입·WS 구독이 즉시 중단됩니다.'
              : armBlocks.length > 0
                ? `가동 차단 조건 ${armBlocks.length}건 확인 필요`
                : `명시적 가동 전 주문 미전송 · CAS r${autopilot.revision}`}
          </span>
        </div>
      </header>

      {/* 액션 피드백 & 조건부 안전 배너 */}
      {(feedback || showHaltBanner || showDefenseBanner || showLossLatchBanner || showCalendarWarning) && (
        <div className="ap-banners">
          {feedback && (
            <div
              className={`ap-banner tone-${feedback.kind}`}
              role={feedback.kind === 'danger' ? 'alert' : 'status'}
              aria-live={feedback.kind === 'danger' ? 'assertive' : 'polite'}
            >
              <div className="ap-banner-body">
                {feedback.kind === 'danger' ? (
                  <AlertTriangle size={15} aria-hidden="true" />
                ) : (
                  <ShieldCheck size={15} aria-hidden="true" />
                )}
                <div className="ap-banner-text">
                  <p>{feedback.text}</p>
                </div>
              </div>
            </div>
          )}

          {showHaltBanner && (
            <div className="ap-banner tone-danger" role="alert" data-testid="autopilot-halt-banner">
              <div className="ap-banner-body">
                <ShieldAlert size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong>
                    강제 정지 ({haltGuide ? haltGuide.title : '안전 정지 상태'})
                  </strong>
                  <p>
                    {haltGuide
                      ? haltGuide.description
                      : '안전 정지 상태입니다. 원장과 위험 설정을 확인한 뒤 수동 복구하세요.'}
                  </p>
                </div>
              </div>
              {renderRecoveryLink(
                haltGuide ? haltGuide.actionLabel : '위험 관리(/risk)로 이동',
                haltGuide ? haltGuide.actionHref : '/risk',
                haltGuide ? haltGuide.isHashLink : false,
                'ap-banner-link',
              )}
            </div>
          )}

          {showDefenseBanner && (
            <div className="ap-banner tone-warn" role="alert" data-testid="autopilot-defense-banner">
              <div className="ap-banner-body">
                <AlertTriangle size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong>방어 전용 모드(REST 폴백) — 신규 매수는 중단하고 보유 종목 손절·추적손절 방어만 수행 중입니다.</strong>
                  <p>
                    {autopilot.session.lastDefensePollAt
                      ? `최근 방어 REST 점검 ${formatIsoKst(autopilot.session.lastDefensePollAt)}`
                      : '실시간 WebSocket 복구 전까지 보유 포지션 보호 청산 감시만 유지합니다.'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {showLossLatchBanner && (
            <div className="ap-banner tone-danger" role="alert" data-testid="autopilot-loss-latch-banner">
              <div className="ap-banner-body">
                <ShieldAlert size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong>당일 일일 손실 한도 도달 — 오늘 신규 매수는 잠겼으며 보유 종목 보호 청산만 허용됩니다.</strong>
                  <p>
                    기준자산{' '}
                    {autopilot.lossLatch.baselineEquity !== null
                      ? `${won(autopilot.lossLatch.baselineEquity)}원`
                      : '미확정'}{' '}
                    · 현재 평가손실{' '}
                    {autopilot.lossLatch.drawdown !== null
                      ? `${won(Math.max(0, autopilot.lossLatch.drawdown))}원`
                      : '미확인'}{' '}
                    / 한도 {won(autopilot.lossLatch.dailyLossLimit)}원
                  </p>
                </div>
              </div>
              {renderRecoveryLink('위험 한도 확인', '/risk', false, 'ap-banner-link')}
            </div>
          )}

          {showCalendarWarning && (
            <div className="ap-banner tone-warn" role="status" data-testid="autopilot-calendar-banner">
              <div className="ap-banner-body">
                <AlertTriangle size={15} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong>KRX 거래일 달력 경고</strong>
                  <p>{autopilot.calendarWarning}</p>
                </div>
              </div>
              {renderRecoveryLink('데이터 상태 확인', '/data', false, 'ap-banner-link')}
            </div>
          )}
        </div>
      )}

      {/* 비가동 상태에서 가동 차단 사유 안내 */}
      {!autopilot.armed && armBlocks.length > 0 && (
        <div className="ap-block-box" role="note" aria-label="자율 모의매매 가동 차단 사유">
          <div className="ap-block-box-head">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>가동 차단 사유 ({armBlocks.length}건)</span>
          </div>
          <ul className="ap-block-list">
            {armBlocks.map(block => (
              <li key={block.id}>
                <span>{block.reason}</span>
                {block.actionLabel && block.actionHref &&
                  renderRecoveryLink(block.actionLabel, block.actionHref, Boolean(block.isHashLink), 'ap-block-inline-link')}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 2. 5단계 자율 순환 파이프라인 상태 스트립 */}
      <ol className="ap-pipeline" role="list" aria-label="5단계 자율 순환 파이프라인">
        <li className={`ap-stage tone-${sessionTone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">① 세션·자격증명</span>
            <span className={`ap-pill tone-${sessionTone}`}>
              {autopilot.session.hasKisCredentials ? '준비' : '미설정'}
            </span>
          </div>
          <strong className="ap-stage-main">
            {autopilot.session.socketOwner
              ? AUTOPILOT_SOCKET_OWNER_LABELS[autopilot.session.socketOwner]
              : '소켓 유휴'}
          </strong>
          <ul className="ap-stage-lines">
            <li>KIS 자격증명: {autopilot.session.hasKisCredentials ? '설정됨' : '미설정'}</li>
            <li>실시간 HTS ID: {autopilot.session.hasHtsId ? '주입됨' : '미주입'}</li>
            <li>최근 대조: {formatIsoTimeKst(autopilot.session.reconciledAt, '대조 전')}</li>
          </ul>
        </li>

        <li className={`ap-stage tone-${signalBookTone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">② 기회 발굴 (SignalBook)</span>
            <span className={`ap-pill tone-${signalBookTone}`}>
              {autopilot.signalBook ? `${candidates.length}종목` : '미생성'}
            </span>
          </div>
          <strong className="ap-stage-main">
            {autopilot.signalBook
              ? `생성 ${formatIsoTimeKst(autopilot.signalBook.generatedAt)}`
              : '생성 대기'}
          </strong>
          <ul className="ap-stage-lines">
            <li>
              구분:{' '}
              {autopilot.signalBook
                ? autopilot.signalBook.midSession
                  ? '장중 중도가동'
                  : '정규 기준'
                : '대기'}
            </li>
            <li>
              거시 레짐:{' '}
              {autopilot.signalBook
                ? autopilot.signalBook.cautiousMacro
                  ? '거시 주의'
                  : '정상'
                : '미확인'}
            </li>
            <li>
              전략 스튜디오 반영:{' '}
              {autopilot.signalBook ? `${autopilot.signalBook.studioCandidatesUsed}건` : '0건'}
            </li>
          </ul>
        </li>

        <li className={`ap-stage tone-${sizingTone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">③ 다중 전략·사이징</span>
            <span className={`ap-pill tone-${sizingTone}`}>
              {autopilot.effectiveLimits.ledgerBuyAllowed ? '매수 허용' : '매수 잠금'}
            </span>
          </div>
          <strong className="ap-stage-main">
            1회 {won(autopilot.effectiveLimits.maxOrderAmount)}원
          </strong>
          <ul className="ap-stage-lines">
            <li>종목당 한도: {won(autopilot.effectiveLimits.maxPositionAmount)}원</li>
            <li>
              최대 {autopilot.effectiveLimits.maxPositions}종목 · 현금예비{' '}
              {autopilot.effectiveLimits.minCashReservePct}%
            </li>
            <li>
              보호매도 잔여 {autopilot.effectiveLimits.ledgerProtectiveExitSlotsRemaining}슬롯 (
              {autopilot.effectiveLimits.ledgerOrderCount}/{AUTOPILOT_LEDGER_HARD_CAP})
            </li>
          </ul>
        </li>

        <li className={`ap-stage tone-${executionTone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">④ VTS 즉시체결·대조</span>
            <span className={`ap-pill tone-${executionTone}`}>{wsMeta.label}</span>
          </div>
          <strong className="ap-stage-main">
            {autopilot.policy.buyOrderMode === 'marketable_limit' ? '즉시체결 지정가' : '시장가 매수'}
          </strong>
          <ul className="ap-stage-lines">
            <li>
              가드: 스프레드 ≤ {autopilot.policy.maxSpreadBps}bps · {autopilot.policy.maxSlippageTicks}호가
            </li>
            <li>
              WS 구독: {autopilot.session.subscribedCodes.length} / {MAX_AUTOPILOT_WS_SUBSCRIPTIONS}종목
            </li>
            <li>실행 모드: {autopilot.policy.executionMode === 'shadow' ? 'Shadow 관찰' : '실전형 모의'}</li>
          </ul>
        </li>

        <li className={`ap-stage tone-${defenseTone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">⑤ 포지션 방어·장후 마감</span>
            <span className={`ap-pill tone-${defenseTone}`}>
              {autopilot.lossLatch.locked ? '손실 잠금' : dailyClose ? '마감됨' : `방어 ${positions.length}`}
            </span>
          </div>
          <strong className="ap-stage-main">
            {autopilot.lossLatch.drawdown !== null
              ? `당일 ${dailyPnlFormatted.text}`
              : `방어 ${positions.length}종목`}
          </strong>
          <ul className="ap-stage-lines">
            <li>
              기준자산:{' '}
              {autopilot.lossLatch.baselineEquity !== null
                ? `${won(autopilot.lossLatch.baselineEquity)}원`
                : '미확정'}
            </li>
            <li>보유 방어: {positions.length}종목 감시</li>
            <li>
              장후 마감:{' '}
              {dailyClose
                ? `${dailyClose.completeness === 'complete' ? '완료' : '부분'} · 이월 ${dailyClose.carriedPositions.length} · ${dailyClose.journalId ? '일지 연결' : '일지 미기록'}`
                : autopilot.policy.autoPostClose
                  ? '자동 마감 예약'
                  : '자동 마감 꺼짐'}
            </li>
          </ul>
        </li>
      </ol>

      {/* 3. 기회 큐 · 자율 방어 포지션 · 판단 로그/장후 마감 탭 패널 */}
      <div className="ap-tabs-section">
        <div className="ap-tablist" role="tablist" aria-label="자율 모의매매 상세 관제 탭">
          {(
            [
              { id: 'candidates', label: '포착된 기회 큐', count: candidates.length },
              { id: 'positions', label: '자율 방어 포지션', count: positions.length },
              { id: 'logs', label: '최근 판단 로그 · 마감', count: visibleEvents.length },
            ] as const
          ).map(tab => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[tab.id] = el;
                }}
                id={`${idPrefix}-tab-${tab.id}`}
                type="button"
                role="tab"
                className={`ap-tab${selected ? ' active' : ''}`}
                aria-selected={selected}
                aria-controls={`${idPrefix}-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={event => handleTabKeyDown(event, tab.id)}
              >
                <span>{tab.label}</span>
                <span className="ap-tab-count">{tab.count}</span>
              </button>
            );
          })}
        </div>

        {/* 탭 A: 포착된 기회 큐 (SignalBook) */}
        <div
          id={`${idPrefix}-panel-candidates`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-candidates`}
          className="ap-tabpanel"
          hidden={activeTab !== 'candidates'}
        >
          {autopilot.signalBook === null ? (
            <div className="ap-empty-box" role="status">
              <strong>당일 SignalBook 미생성</strong>
              <span>
                자율 모의매매를 가동하면 보유·장전·전략스튜디오·관심종목·유동성 후보를 집계해 기회 큐를 생성합니다.
              </span>
            </div>
          ) : (
            <>
              <div className="ap-subbar">
                <span>기준일 {autopilot.signalBook.day}</span>
                <span>생성 {formatIsoKst(autopilot.signalBook.generatedAt)}</span>
                <span>{autopilot.signalBook.midSession ? '장중 중도가동' : '정규 개장 기준'}</span>
                <span>{autopilot.signalBook.cautiousMacro ? '거시 주의 레짐' : '정상 레짐'}</span>
                <span>전략 스튜디오 {autopilot.signalBook.studioCandidatesUsed}건</span>
                <span>구독 {autopilot.signalBook.subscribedCodes.length}종목</span>
              </div>

              {autopilot.signalBook.warnings.length > 0 && (
                <div className="ap-banner tone-warn" role="status">
                  <div className="ap-banner-body">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <div className="ap-banner-text">
                      <strong>SignalBook 주의 메모</strong>
                      <p>{autopilot.signalBook.warnings.join(' · ')}</p>
                    </div>
                  </div>
                </div>
              )}

              {candidates.length === 0 ? (
                <div className="ap-empty-box" role="status">
                  <strong>포착된 기회 후보가 없습니다</strong>
                  <span>생성된 SignalBook 기준 진입 조건을 만족하는 후보 종목이 0건입니다.</span>
                </div>
              ) : (
                <div className="ap-table-wrap">
                  <table className="ap-table" aria-label="SignalBook 포착 기회 큐">
                    <thead>
                      <tr>
                        <th scope="col">종목 · 출처</th>
                        <th scope="col">5대 투표 · 점수</th>
                        <th scope="col">진입 · 손절 · 익절</th>
                        <th scope="col">배정 예산</th>
                        <th scope="col">판정 · 사유</th>
                      </tr>
                    </thead>
                    <tbody>
                      {candidates.map(cand => {
                        const voteItems = [
                          { label: '추세', ...formatVoteChip(cand.votes.trend) },
                          { label: '스퀴즈', ...formatVoteChip(cand.votes.squeeze) },
                          { label: '회귀', ...formatVoteChip(cand.votes.meanReversion) },
                          { label: '돌파', ...formatVoteChip(cand.votes.breakout) },
                          { label: '스튜디오', ...formatVoteChip(cand.votes.studio) },
                        ];
                        return (
                          <tr key={cand.code} className={cand.vetoed ? 'is-vetoed' : undefined}>
                            <td data-label="종목 · 출처">
                              <div className="ap-cell-stack">
                                <div className="ap-stock-title">
                                  <span>{cand.name}</span>
                                  <span className="ap-code-text">{cand.code}</span>
                                  <span className="ap-code-text">{cand.kind === 'etf' ? 'ETF' : '주식'}</span>
                                </div>
                                <div className="ap-chip-row">
                                  {cand.sources.map(src => (
                                    <span
                                      key={src}
                                      className={`ap-source-chip${src === 'studio' ? ' studio' : src === 'holding' ? ' holding' : ''}`}
                                    >
                                      {AUTOPILOT_SOURCE_LABELS[src]}
                                    </span>
                                  ))}
                                  {cand.heldQty > 0 && (
                                    <span className="ap-source-chip holding">보유 {cand.heldQty}주</span>
                                  )}
                                  {cand.subscribed && <span className="ap-source-chip">WS 구독</span>}
                                </div>
                                {cand.studioEvidence && (
                                  <span className="ap-price-sub">
                                    스튜디오 {cand.studioEvidence.stage === 'paper_probation' ? '모의검증' : '후보'} ·{' '}
                                    {cand.studioEvidence.genomeId}
                                  </span>
                                )}
                              </div>
                            </td>

                            <td data-label="5대 투표 · 점수">
                              <div className="ap-cell-stack">
                                <div className="ap-vote-grid">
                                  {voteItems.map(item => (
                                    <span key={item.label} className={`ap-vote-chip ${item.tone}`}>
                                      {item.label} {item.text}
                                    </span>
                                  ))}
                                </div>
                                <span className="ap-score-line">
                                  합산 {cand.votes.totalScore > 0 ? `+${cand.votes.totalScore}` : cand.votes.totalScore}점
                                </span>
                              </div>
                            </td>

                            <td data-label="진입 · 손절 · 익절">
                              <div className="ap-cell-stack">
                                <span className="ap-price-line">
                                  진입 {won(cand.entryTriggerPrice)}원
                                  {cand.breakoutOnly ? ' (돌파전용)' : ''}
                                </span>
                                <span className="ap-price-sub">
                                  손절 {won(cand.stopPrice)}원 · 익절 {won(cand.takeProfitPrice)}원
                                </span>
                                {cand.chandelierStop !== null && (
                                  <span className="ap-price-sub">샹들리에 {won(cand.chandelierStop)}원</span>
                                )}
                              </div>
                            </td>

                            <td data-label="배정 예산">
                              <div className="ap-cell-stack">
                                <span className="ap-price-line">{won(cand.allocatedBudget)}원</span>
                                <span className="ap-price-sub">노출 여력 {won(cand.exposureRoom)}원</span>
                              </div>
                            </td>

                            <td data-label="판정 · 사유">
                              <div className="ap-cell-stack">
                                <span className={`ap-pill ${cand.vetoed ? 'tone-danger' : 'tone-ok'}`}>
                                  {cand.vetoed ? '거부됨' : '진입 후보'}
                                </span>
                                {cand.vetoed && cand.vetoReasons.length > 0 ? (
                                  <ul className="ap-reason-list veto">
                                    {cand.vetoReasons.map(reason => (
                                      <li key={reason}>{reason}</li>
                                    ))}
                                  </ul>
                                ) : cand.reasons.length > 0 ? (
                                  <ul className="ap-reason-list">
                                    {cand.reasons.map(reason => (
                                      <li key={reason}>{reason}</li>
                                    ))}
                                  </ul>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>

        {/* 탭 B: 자율 방어 포지션 */}
        <div
          id={`${idPrefix}-panel-positions`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-positions`}
          className="ap-tabpanel"
          hidden={activeTab !== 'positions'}
        >
          {positions.length === 0 ? (
            <div className="ap-empty-box" role="status">
              <strong>자율 방어 중인 포지션 없음</strong>
              <span>보유 종목이 대조되면 고정 손절선과 샹들리에 ATR 추적손절선 중 높은 유효 방어선을 표시합니다.</span>
            </div>
          ) : (
            <div className="ap-table-wrap">
              <table className="ap-table" aria-label="자율 방어 포지션 목록">
                <thead>
                  <tr>
                    <th scope="col">종목 · 이월</th>
                    <th scope="col">보유 / 매도가능</th>
                    <th scope="col">평균 · 현재 · 최고가</th>
                    <th scope="col">유효 손절선 (고정 vs 추적)</th>
                    <th scope="col">손절 거리 · 익절 목표</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map(pos => {
                    const chandelierActive =
                      pos.chandelierStopPrice !== null && pos.chandelierStopPrice >= pos.stopLossPrice;
                    const distTone = getStopDistanceTone(pos.distanceToStopPct);
                    return (
                      <tr key={pos.code}>
                        <td data-label="종목 · 이월">
                          <div className="ap-cell-stack">
                            <div className="ap-stock-title">
                              <span>{pos.name}</span>
                              <span className="ap-code-text">{pos.code}</span>
                            </div>
                            <div className="ap-chip-row">
                              <span className={`ap-pill ${pos.carriedOver ? 'tone-warn' : 'tone-neutral'}`}>
                                {pos.carriedOver ? '이월 보유' : '당일 진입'}
                              </span>
                              <span className="ap-price-sub">진입일 {pos.entryDay}</span>
                            </div>
                          </div>
                        </td>

                        <td data-label="보유 / 매도가능">
                          <div className="ap-cell-stack">
                            <span className="ap-price-line">{pos.qty.toLocaleString('ko-KR')}주</span>
                            <span className="ap-price-sub">
                              매도가능 {pos.sellableQty.toLocaleString('ko-KR')}주
                            </span>
                          </div>
                        </td>

                        <td data-label="평균 · 현재 · 최고가">
                          <div className="ap-cell-stack">
                            <span className="ap-price-line">
                              현재 {pos.currentPrice !== null ? `${won(pos.currentPrice)}원` : '미수신'}
                            </span>
                            <span className="ap-price-sub">
                              평균 {won(pos.averagePrice)}원 · 최고 {won(pos.highestPrice)}원
                            </span>
                            <span className="ap-price-sub">갱신 {formatIsoTimeKst(pos.updatedAt)}</span>
                          </div>
                        </td>

                        <td data-label="유효 손절선">
                          <div className="ap-cell-stack">
                            <span className="ap-stop-highlight">유효 손절 {won(pos.effectiveStopPrice)}원</span>
                            <span className={`ap-pill ${chandelierActive ? 'tone-info' : 'tone-neutral'}`}>
                              {chandelierActive ? '샹들리에 ATR 추적손절' : '고정 손절선'}
                            </span>
                            <span className="ap-price-sub">
                              고정 {won(pos.stopLossPrice)}원
                              {pos.chandelierStopPrice !== null
                                ? ` · 추적 ${won(pos.chandelierStopPrice)}원`
                                : ' · 추적 미적용'}
                            </span>
                          </div>
                        </td>

                        <td data-label="손절 거리 · 익절">
                          <div className="ap-cell-stack">
                            <span className={`ap-pill tone-${distTone}`}>
                              손절까지{' '}
                              {pos.distanceToStopPct !== null
                                ? `${pos.distanceToStopPct >= 0 ? '+' : ''}${pos.distanceToStopPct.toFixed(2)}%`
                                : '계산 불가'}
                            </span>
                            <span className="ap-price-line">익절 목표 {won(pos.takeProfitPrice)}원</span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 탭 C: 최근 자율 판단 로그 & 장후 마감 요약 */}
        <div
          id={`${idPrefix}-panel-logs`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-logs`}
          className="ap-tabpanel"
          hidden={activeTab !== 'logs'}
        >
          {dailyClose ? (
            <section className="ap-close-card" aria-label="장후 마감 요약">
              <div className="ap-close-head">
                <h3>장후 마감 요약 ({dailyClose.day})</h3>
                <div className="ap-chip-row">
                  <span className={`ap-pill ${dailyClose.completeness === 'complete' ? 'tone-ok' : 'tone-warn'}`}>
                    {dailyClose.completeness === 'complete' ? '마감 완료' : '부분 마감'}
                  </span>
                  <span className="ap-price-sub">완료 {formatIsoKst(dailyClose.completedAt)}</span>
                </div>
              </div>
              {dailyClose.completenessNote && (
                <p className="ap-event-detail">{dailyClose.completenessNote}</p>
              )}
              <dl className="ap-close-grid">
                <div>
                  <dt>당일 손익</dt>
                  <dd className={formatSignedWon(dailyClose.pnlAmount).tone}>
                    {formatSignedWon(dailyClose.pnlAmount).text} ({formatSignedPct(dailyClose.pnlPct).text})
                  </dd>
                </div>
                <div>
                  <dt>마감 자산 / 현금</dt>
                  <dd>
                    {dailyClose.closingEquity !== null ? `${won(dailyClose.closingEquity)}원` : '미확인'} /{' '}
                    {dailyClose.closingCash !== null ? `${won(dailyClose.closingCash)}원` : '미확인'}
                  </dd>
                </div>
                <div>
                  <dt>주문 · 체결 건수</dt>
                  <dd>
                    총 {dailyClose.ordersCount}건 (매수 {dailyClose.filledBuyCount} · 매도 {dailyClose.filledSellCount})
                  </dd>
                </div>
                <div>
                  <dt>매매일지 · 시세 동기화</dt>
                  <dd>
                    {dailyClose.journalId ? (
                      <Link className="text-link" to="/journal">
                        일지 기록됨 ({dailyClose.journalId}) ↗
                      </Link>
                    ) : (
                      '일지 미기록'
                    )}{' '}
                    · {dailyClose.syncTriggered ? (dailyClose.syncStatus ?? '동기화 요청됨') : '동기화 미실행'}
                  </dd>
                </div>
              </dl>
              <div>
                <span className="ap-price-sub">이월 포지션 ({dailyClose.carriedPositions.length}종목)</span>
                {dailyClose.carriedPositions.length > 0 ? (
                  <ul className="ap-carried-list">
                    {dailyClose.carriedPositions.map(item => (
                      <li key={item.code}>
                        {item.code} · {item.qty}주 · 최고 {won(item.highestPrice)}원 · 유효손절{' '}
                        {won(item.effectiveStopPrice)}원
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ap-event-detail">이월된 보유 종목이 없습니다.</p>
                )}
              </div>
            </section>
          ) : (
            <div className="ap-subbar" role="status">
              <span>오늘({autopilot.day}) 장후 마감 요약이 아직 생성되지 않았습니다.</span>
              <span>
                장후 자동 마감: {autopilot.policy.autoPostClose ? '활성 (장 마감 후 자동 집계·일지 기록)' : '비활성'}
              </span>
            </div>
          )}

          <div className="ap-events-box">
            <div className="ap-events-head">
              <strong>최근 자율 판단 로그</strong>
              <span className="ap-price-sub">
                전체 {autopilot.events.length}건 중 최근 {visibleEvents.length}건 표시
              </span>
            </div>
            {visibleEvents.length === 0 ? (
              <div className="ap-empty-box" role="status">
                <strong>기록된 자율 판단 로그 없음</strong>
                <span>가동·신호 포착·주문 차단·모드 전환·마감 이벤트가 시간순으로 기록됩니다.</span>
              </div>
            ) : (
              <ol className="ap-events-list" aria-label="최근 자율 판단 로그 목록">
                {visibleEvents.map(ev => (
                  <li key={ev.id} className={`ap-event-item level-${ev.level}`}>
                    <div className="ap-event-top">
                      <span
                        className={`ap-pill ${
                          ev.level === 'error' ? 'tone-danger' : ev.level === 'warning' ? 'tone-warn' : 'tone-neutral'
                        }`}
                      >
                        {AUTOPILOT_EVENT_KIND_LABELS[ev.kind]}
                      </span>
                      {ev.code && <span className="ap-source-chip">{ev.code}</span>}
                      <strong>{ev.title}</strong>
                      <time dateTime={ev.at}>{formatIsoKst(ev.at)}</time>
                    </div>
                    {ev.detail && <p className="ap-event-detail">{ev.detail}</p>}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      </div>

      {/* 4. 기본 접힘 운용 정책 설정 폼 (CAS expectedRevision) */}
      <details className="ap-policy-details">
        <summary className="ap-policy-summary">
          <span className="ap-policy-summary-left">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>운용 정책 설정</span>
            <span className="ap-pill tone-neutral">리비전 r{autopilot.revision}</span>
            {isDirty && <span className="ap-pill tone-info">변경 {policyEvaluation?.changedCount ?? 0}건</span>}
          </span>
          <span className="ap-policy-summary-right">
            <span>
              {autopilot.policy.executionMode === 'shadow' ? 'Shadow' : '실전형'} ·{' '}
              {autopilot.policy.buyOrderMode === 'marketable_limit' ? '즉시체결 지정가' : '시장가'} · 1회{' '}
              {won(autopilot.policy.maxOrderAmount)}원 · 손절 {autopilot.policy.stopLossPct}% / 익절{' '}
              {autopilot.policy.takeProfitPct}%
            </span>
            <ChevronDown size={16} className="ap-policy-chevron" aria-hidden="true" />
          </span>
        </summary>

        <form className="ap-policy-form" onSubmit={event => void handlePolicySubmit(event)} noValidate>
          {isRestricted && (
            <div className="ap-banner tone-warn" role="status">
              <div className="ap-banner-body">
                <AlertTriangle size={14} aria-hidden="true" />
                <div className="ap-banner-text">
                  <p>전용 실행 모드에서는 자율 모의매매 정책을 변경할 수 없습니다.</p>
                </div>
              </div>
            </div>
          )}

          {revisionDrift && (
            <div className="ap-banner tone-warn" role="status">
              <div className="ap-banner-body">
                <AlertTriangle size={14} aria-hidden="true" />
                <div className="ap-banner-text">
                  <p>
                    편집 중 서버 정책이 리비전 r{autopilot.revision}(으)로 갱신되었습니다. 최신값을 불러오거나 변경
                    내용을 검토한 뒤 저장하세요.
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="button secondary small-button"
                onClick={() => {
                  setDraft(policyToFormDraft(autopilot.policy));
                  setDraftRevision(autopilot.revision);
                }}
              >
                최신 정책 불러오기
              </button>
            </div>
          )}

          <div className="ap-policy-grid">
            <label className="ap-field" htmlFor={`${idPrefix}-executionMode`}>
              실행 모드
              <select
                id={`${idPrefix}-executionMode`}
                value={draft.executionMode}
                disabled={isRestricted}
                onChange={e =>
                  setDraft(prev => ({
                    ...prev,
                    executionMode: e.target.value as PolicyFormDraft['executionMode'],
                  }))
                }
              >
                <option value="live_paper">실전형 모의 주문 (KIS 모의 전송)</option>
                <option value="shadow">Shadow 관찰 (가상 신호·감사 기록 전용)</option>
              </select>
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-buyOrderMode`}>
              매수 방식
              <select
                id={`${idPrefix}-buyOrderMode`}
                value={draft.buyOrderMode}
                disabled={isRestricted}
                onChange={e =>
                  setDraft(prev => ({
                    ...prev,
                    buyOrderMode: e.target.value as PolicyFormDraft['buyOrderMode'],
                  }))
                }
              >
                <option value="marketable_limit">호가 깊이 확인 즉시체결 지정가</option>
                <option value="market">시장가</option>
              </select>
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-maxOrderAmount`}>
              1회 최대 주문금액 (원)
              <input
                id={`${idPrefix}-maxOrderAmount`}
                type="number"
                inputMode="numeric"
                min={10_000}
                max={100_000_000}
                step={10_000}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.maxOrderAmount)}
                value={draft.maxOrderAmount}
                onChange={e => setDraft(prev => ({ ...prev, maxOrderAmount: e.target.value }))}
              />
              {policyErrors.maxOrderAmount ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.maxOrderAmount}
                </span>
              ) : (
                <span className="ap-field-hint">
                  적용 한도 {won(autopilot.effectiveLimits.maxOrderAmount)}원 (위험 설정과 최솟값)
                </span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-maxPositionAmount`}>
              종목당 최대 금액 (원)
              <input
                id={`${idPrefix}-maxPositionAmount`}
                type="number"
                inputMode="numeric"
                min={10_000}
                max={100_000_000}
                step={10_000}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.maxPositionAmount)}
                value={draft.maxPositionAmount}
                onChange={e => setDraft(prev => ({ ...prev, maxPositionAmount: e.target.value }))}
              />
              {policyErrors.maxPositionAmount ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.maxPositionAmount}
                </span>
              ) : (
                <span className="ap-field-hint">
                  적용 한도 {won(autopilot.effectiveLimits.maxPositionAmount)}원
                </span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-maxPositions`}>
              최대 동시 보유 종목 수
              <input
                id={`${idPrefix}-maxPositions`}
                type="number"
                inputMode="numeric"
                min={1}
                max={10}
                step={1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.maxPositions)}
                value={draft.maxPositions}
                onChange={e => setDraft(prev => ({ ...prev, maxPositions: e.target.value }))}
              />
              {policyErrors.maxPositions ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.maxPositions}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 1~10종목</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-dailyLossLimit`}>
              일일 손실 한도 (원)
              <input
                id={`${idPrefix}-dailyLossLimit`}
                type="number"
                inputMode="numeric"
                min={1_000}
                max={100_000_000}
                step={10_000}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.dailyLossLimit)}
                value={draft.dailyLossLimit}
                onChange={e => setDraft(prev => ({ ...prev, dailyLossLimit: e.target.value }))}
              />
              {policyErrors.dailyLossLimit ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.dailyLossLimit}
                </span>
              ) : (
                <span className="ap-field-hint">
                  적용 한도 {won(autopilot.effectiveLimits.dailyLossLimit)}원
                </span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-minCashReservePct`}>
              최소 현금 예비율 (%)
              <input
                id={`${idPrefix}-minCashReservePct`}
                type="number"
                inputMode="decimal"
                min={5}
                max={80}
                step={0.5}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.minCashReservePct)}
                value={draft.minCashReservePct}
                onChange={e => setDraft(prev => ({ ...prev, minCashReservePct: e.target.value }))}
              />
              {policyErrors.minCashReservePct ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.minCashReservePct}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 5~80%</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-maxSpreadBps`}>
              최대 허용 스프레드 (bps)
              <input
                id={`${idPrefix}-maxSpreadBps`}
                type="number"
                inputMode="numeric"
                min={5}
                max={300}
                step={5}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.maxSpreadBps)}
                value={draft.maxSpreadBps}
                onChange={e => setDraft(prev => ({ ...prev, maxSpreadBps: e.target.value }))}
              />
              {policyErrors.maxSpreadBps ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.maxSpreadBps}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 5~300bps</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-maxSlippageTicks`}>
              최대 허용 슬리피지 (호가)
              <input
                id={`${idPrefix}-maxSlippageTicks`}
                type="number"
                inputMode="numeric"
                min={0}
                max={5}
                step={1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.maxSlippageTicks)}
                value={draft.maxSlippageTicks}
                onChange={e => setDraft(prev => ({ ...prev, maxSlippageTicks: e.target.value }))}
              />
              {policyErrors.maxSlippageTicks ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.maxSlippageTicks}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 0~5호가</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-stopLossPct`}>
              손절률 (%)
              <input
                id={`${idPrefix}-stopLossPct`}
                type="number"
                inputMode="decimal"
                min={0.5}
                max={30}
                step={0.1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.stopLossPct)}
                value={draft.stopLossPct}
                onChange={e => setDraft(prev => ({ ...prev, stopLossPct: e.target.value }))}
              />
              {policyErrors.stopLossPct ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.stopLossPct}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 0.5~30%</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-takeProfitPct`}>
              익절률 (%)
              <input
                id={`${idPrefix}-takeProfitPct`}
                type="number"
                inputMode="decimal"
                min={1}
                max={100}
                step={0.1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.takeProfitPct)}
                value={draft.takeProfitPct}
                onChange={e => setDraft(prev => ({ ...prev, takeProfitPct: e.target.value }))}
              />
              {policyErrors.takeProfitPct ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.takeProfitPct}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 1~100%</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-atrPeriod`}>
              ATR 기간 (일)
              <input
                id={`${idPrefix}-atrPeriod`}
                type="number"
                inputMode="numeric"
                min={7}
                max={30}
                step={1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.atrPeriod)}
                value={draft.atrPeriod}
                onChange={e => setDraft(prev => ({ ...prev, atrPeriod: e.target.value }))}
              />
              {policyErrors.atrPeriod ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.atrPeriod}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 7~30일</span>
              )}
            </label>

            <label className="ap-field" htmlFor={`${idPrefix}-atrMultiplier`}>
              ATR 배수
              <input
                id={`${idPrefix}-atrMultiplier`}
                type="number"
                inputMode="decimal"
                min={1.5}
                max={5}
                step={0.1}
                disabled={isRestricted}
                aria-invalid={Boolean(policyErrors.atrMultiplier)}
                value={draft.atrMultiplier}
                onChange={e => setDraft(prev => ({ ...prev, atrMultiplier: e.target.value }))}
              />
              {policyErrors.atrMultiplier ? (
                <span className="ap-field-error" role="alert">
                  {policyErrors.atrMultiplier}
                </span>
              ) : (
                <span className="ap-field-hint">허용 범위 1.5~5배</span>
              )}
            </label>
          </div>

          <div className="ap-checks-grid">
            <label className="ap-check-field" htmlFor={`${idPrefix}-useChandelierTrail`}>
              <input
                id={`${idPrefix}-useChandelierTrail`}
                type="checkbox"
                disabled={isRestricted}
                checked={draft.useChandelierTrail}
                onChange={e => setDraft(prev => ({ ...prev, useChandelierTrail: e.target.checked }))}
              />
              <span>샹들리에 ATR 추적손절 사용</span>
            </label>

            <label className="ap-check-field" htmlFor={`${idPrefix}-useStudioCandidates`}>
              <input
                id={`${idPrefix}-useStudioCandidates`}
                type="checkbox"
                disabled={isRestricted}
                checked={draft.useStudioCandidates}
                onChange={e => setDraft(prev => ({ ...prev, useStudioCandidates: e.target.checked }))}
              />
              <span>전략 스튜디오 후보 연동</span>
            </label>

            <label className="ap-check-field" htmlFor={`${idPrefix}-autoPostClose`}>
              <input
                id={`${idPrefix}-autoPostClose`}
                type="checkbox"
                disabled={isRestricted}
                checked={draft.autoPostClose}
                onChange={e => setDraft(prev => ({ ...prev, autoPostClose: e.target.checked }))}
              />
              <span>장후 자동 마감·이월·일지 기록</span>
            </label>
          </div>

          <div className="ap-policy-footer">
            <span className="ap-price-sub">
              저장 시 CAS 리비전(r{draftRevision ?? autopilot.revision}) 검증이 적용되며, 전역 위험 한도와 더 보수적인
              값이 최종 반영됩니다.
            </span>
            <div className="ap-policy-actions">
              <button
                type="button"
                className="button secondary"
                disabled={isRestricted || pendingAction !== null}
                onClick={() => setDraft(defaultPolicyFormDraft())}
              >
                기본값 채우기
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!isDirty || pendingAction !== null}
                onClick={() => {
                  setDraft(policyToFormDraft(autopilot.policy));
                  setDraftRevision(autopilot.revision);
                }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                변경 되돌리기
              </button>
              <button type="submit" className="button primary" disabled={savePolicyDisabled}>
                <Save size={14} aria-hidden="true" />
                {pendingAction === 'policy' ? '정책 저장 중…' : '정책 저장'}
              </button>
            </div>
          </div>
        </form>
      </details>
    </section>
  );
}
