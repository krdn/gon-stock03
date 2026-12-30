import './PaperAutopilotCockpit.css';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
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
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  MAX_AUTOPILOT_WS_SUBSCRIPTIONS,
  type PaperAutopilotPolicy,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import { useWorkbench } from '../context';
import { formatIsoKst, formatIsoTimeKst, formatSignedPct, formatSignedWon } from '../pages/paper-helpers';
import {
  AUTOPILOT_EVENT_KIND_LABELS,
  AUTOPILOT_HALT_GUIDANCE,
  AUTOPILOT_PHASE_META,
  AUTOPILOT_POLICY_ANCHOR_ID,
  AUTOPILOT_SOCKET_OWNER_LABELS,
  AUTOPILOT_SOURCE_LABELS,
  AUTOPILOT_WS_MODE_META,
  DISARM_UNVERIFIED_MESSAGE,
  arePoliciesEqual,
  buildPolicyUpdatePayload,
  classifyCandidateStatus,
  defaultPolicyFormDraft,
  describeDailyCloseCash,
  describeDefenseMonitorStatus,
  describeSizingStageStatus,
  evaluateArmBlocks,
  evaluatePolicyDraft,
  filterAutopilotEvents,
  formatAutopilotActionError,
  formatAutopilotHaltElapsedLabel,
  formatVoteChip,
  getStopDistanceTone,
  isAlertingChannelExplicitlyDisabled,
  isAutopilotPolicyHash,
  mergeUserChangesOntoLatestPolicy,
  policyToFormDraft,
  readAutopilotSnapshot,
  resolveCandidateLiveHolding,
  summarizeCockpitHoldingsAndOrders,
  verifyDisarmResponse,
  type AutopilotLogFilter,
  type CockpitTone,
  type PolicyFormDraft,
} from './paper-autopilot-helpers';
import { ChartErrorBoundary } from './charts/ChartErrorBoundary';
import { PaperAnalystChartSection } from './charts/PaperAnalystChartSection';

type CockpitTabId = 'candidates' | 'positions' | 'logs';

interface CockpitActionFeedback {
  kind: 'ok' | 'danger';
  action: 'arm' | 'disarm' | 'policy';
  text: string;
}

interface PolicyEditorState {
  baseRevision: number | null;
  basePolicy: PaperAutopilotPolicy | null;
  draft: PolicyFormDraft;
}

interface PaperAutopilotCockpitProps {
  /** 해시 링크(`#paper-ledger`, `#paper-broker`, `#paper-realtime` 등) 클릭 시 동일 페이지 섹션으로 이동하는 콜백. */
  onJumpToSection?: (sectionId: string) => void;
  /** 응답 불명·미확정 주문 복구 링크 클릭 시 원장 재조회 후 필터 초기화·복구 버튼 포커스로 이동하는 콜백. */
  onJumpToUnresolved?: () => void | Promise<void>;
  /** 로컬 원장에서 현재 관측된 미확정(`sending`/`unknown`) 주문 건수. */
  unresolvedOrderCount?: number;
  /** 외부(상단 HUD 등)에서 운용 정책 설정 자동 펼침·이동을 요청할 때 증가하는 시퀀스 값. */
  policyOpenNonce?: number;
}

const MAX_VISIBLE_EVENTS = 20;
const DISARM_TIMEOUT_MS = 10_000;

/**
 * `/paper` 상단에 배치되는 자율 모의매매 통합 관제판(`PaperAutopilotCockpit`).
 *
 * - `useWorkbench().state.autopilot`을 단일 진실 원천으로 렌더링하며 마운트 시 추가 fetch를 수행하지 않는다.
 * - `state.autopilot`이 없는 구 스냅샷 환경에서도 오류 없이 비활성 요약을 표시한다.
 * - 기기 시계를 직접 호출하지 않고 서버 ISO 시각만 KST로 포맷한다.
 */
export function PaperAutopilotCockpit({
  onJumpToSection,
  onJumpToUnresolved,
  unresolvedOrderCount = 0,
  policyOpenNonce = 0,
}: PaperAutopilotCockpitProps) {
  const { state, connection, act, busy, available, paperRisk, refresh, syncStateAfterAction } = useWorkbench();
  const autopilot = readAutopilotSnapshot(state);
  const hasAutopilot = Boolean(autopilot);
  const location = useLocation();
  const policyDetailsRef = useRef<HTMLDetailsElement>(null);
  const policySummaryRef = useRef<HTMLElement>(null);
  const handledPolicyHashKeyRef = useRef<string | null>(null);
  const handledPolicyNonceRef = useRef<number>(0);
  const positionRowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  const [pendingPositionFocus, setPendingPositionFocus] = useState<{ code: string; nonce: number } | null>(null);

  const idPrefix = useId();
  const [activeTab, setActiveTab] = useState<CockpitTabId>('candidates');
  const [logFilter, setLogFilter] = useState<AutopilotLogFilter>('all');
  const [manualChartCode, setManualChartCode] = useState<string | null>(null);
  const [arming, setArming] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [disarming, setDisarming] = useState(false);
  const disarmingRef = useRef(false);
  const [feedback, setFeedback] = useState<CockpitActionFeedback | null>(null);
  const [pendingDisarmSuccess, setPendingDisarmSuccess] = useState<{ message: string } | null>(null);

  const [filledDefaultsWhileArmed, setFilledDefaultsWhileArmed] = useState(false);
  const [liveModeConfirmed, setLiveModeConfirmed] = useState(false);
  const [adoptedHoldingCodes, setAdoptedHoldingCodes] = useState<string[]>([]);

  const { retainedManagedHoldings, unmanagedExternalHoldings } = useMemo(() => {
    const managedCodes = new Set(
      (autopilot?.positions ?? []).filter(p => p.managedByAutopilot).map(p => p.code),
    );
    const seen = new Map<string, { code: string; name: string; qty: number }>();
    for (const p of connection.balance?.positions ?? []) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        seen.set(p.code, { code: p.code, name: p.name || p.code, qty: Math.floor(p.qty) });
      }
    }
    if (seen.size === 0 && autopilot) {
      for (const p of autopilot.positions) {
        if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
          seen.set(p.code, { code: p.code, name: p.name || p.code, qty: p.qty });
        }
      }
    }
    const retained: { code: string; name: string; qty: number }[] = [];
    const unmanaged: { code: string; name: string; qty: number }[] = [];
    for (const item of seen.values()) {
      if (managedCodes.has(item.code)) {
        retained.push(item);
      } else {
        unmanaged.push(item);
      }
    }
    return { retainedManagedHoldings: retained, unmanagedExternalHoldings: unmanaged };
  }, [connection.balance?.positions, autopilot]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const tabRefs = useRef<Record<CockpitTabId, HTMLButtonElement | null>>({
    candidates: null,
    positions: null,
    logs: null,
  });

  const [editor, setEditor] = useState<PolicyEditorState>(() => ({
    baseRevision: autopilot?.revision ?? null,
    basePolicy: autopilot ? autopilot.policy : null,
    draft: autopilot ? policyToFormDraft(autopilot.policy) : defaultPolicyFormDraft(),
  }));

  const effectiveBasePolicy = editor.basePolicy ?? autopilot?.policy ?? null;
  const policyEvaluation = useMemo(() => {
    if (!effectiveBasePolicy) return null;
    return evaluatePolicyDraft(editor.draft, effectiveBasePolicy);
  }, [editor.draft, effectiveBasePolicy]);

  const isDirty = policyEvaluation?.isRawDirty ?? false;

  // 미편집(!isDirty) 및 미저장중(!savingPolicy) 상태에서 서버 리비전·정책이 바뀌면 즉시 자동 동기화한다(가짜 충돌 배너 0건).
  useEffect(() => {
    if (!autopilot || savingPolicy) return;
    const needsInitialSync = editor.baseRevision === null || editor.basePolicy === null;
    const serverChangedWhileClean =
      !isDirty
      && (editor.baseRevision !== autopilot.revision || !arePoliciesEqual(editor.basePolicy, autopilot.policy));

    if (needsInitialSync || serverChangedWhileClean) {
      setEditor({
        baseRevision: autopilot.revision,
        basePolicy: autopilot.policy,
        draft: policyToFormDraft(autopilot.policy),
      });
      setFilledDefaultsWhileArmed(false);
      setLiveModeConfirmed(false);
    }
  }, [autopilot, editor.baseRevision, editor.basePolicy, isDirty, savingPolicy]);

  // 가동('arm') 직후 성공 피드백만 이후 강제정지(halted)나 비가동(!armed) 전환 시 정리한다(정지 중 정책 저장 피드백은 보존).
  useEffect(() => {
    if (!autopilot || !feedback || feedback.kind !== 'ok') return;
    if (feedback.action === 'arm' && (autopilot.phase === 'halted' || !autopilot.armed)) {
      setFeedback(null);
    }
  }, [autopilot, feedback]);

  // 가동 전환 시 인수 선택 체크리스트 초기화, 해제 시 가동 중 기본값 채우기 플래그 초기화
  useEffect(() => {
    if (autopilot?.armed) {
      setAdoptedHoldingCodes([]);
    } else {
      setFilledDefaultsWhileArmed(false);
    }
  }, [autopilot?.armed]);

  // syncStateAfterAction()이 'ok'로 커밋된 직후 최신 스냅샷의 armed === false를 직접 확인해 해제 성공 여부를 확정한다.
  useEffect(() => {
    if (!pendingDisarmSuccess) return;
    setPendingDisarmSuccess(null);
    setFeedback(
      available && autopilot?.armed === false
        ? { kind: 'ok', action: 'disarm', text: pendingDisarmSuccess.message }
        : { kind: 'danger', action: 'disarm', text: DISARM_UNVERIFIED_MESSAGE },
    );
  }, [pendingDisarmSuccess, available, autopilot?.armed]);

  /** 운용 정책 `<details>`를 펼치고 부드럽게 스크롤 이동한 뒤 접근성 포커스를 이동한다(수동 토글 동작 100% 보존). */
  const openAndFocusPolicyDetails = useCallback(() => {
    const details = policyDetailsRef.current;
    if (!details) return;
    details.open = true;
    const prefersReducedMotion =
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    details.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
    const focusTarget = policySummaryRef.current ?? details;
    focusTarget.focus({ preventScroll: true });
  }, []);

  // URL 해시 `#paper-autopilot-policy` 진입 및 해시 전환 시 자동 펼침(폴링 갱신 시 수동으로 닫은 `<details>`를 강제로 다시 열지 않음).
  useEffect(() => {
    if (!hasAutopilot) return;
    const currentHash = location.hash || (typeof window !== 'undefined' ? window.location.hash : '');
    if (!isAutopilotPolicyHash(currentHash)) {
      handledPolicyHashKeyRef.current = null;
      return;
    }
    const entryKey = `${location.key}:${currentHash}`;
    if (handledPolicyHashKeyRef.current === entryKey) return;
    handledPolicyHashKeyRef.current = entryKey;
    openAndFocusPolicyDetails();
  }, [hasAutopilot, location.key, location.hash, openAndFocusPolicyDetails]);

  // `/paper` 상단 HUD `정책 설정 ↗` 링크 등 외부 요청 시 자동 펼침·스크롤·포커스(소비된 nonce는 hasAutopilot 재발화 시 재실행 금지).
  useEffect(() => {
    if (!hasAutopilot || policyOpenNonce <= 0) return;
    if (handledPolicyNonceRef.current === policyOpenNonce) return;
    handledPolicyNonceRef.current = policyOpenNonce;
    openAndFocusPolicyDetails();
  }, [hasAutopilot, policyOpenNonce, openAndFocusPolicyDetails]);

  // 상단 요약 스트립 종목 클릭으로 포지션 탭 전환 후 실제 해당 종목 행으로 포커스 이동(행이 없으면 탭 버튼으로 폴백).
  useEffect(() => {
    if (!pendingPositionFocus || activeTab !== 'positions') return;
    const targetRow = positionRowRefs.current.get(pendingPositionFocus.code);
    const target = targetRow ?? tabRefs.current.positions;
    setPendingPositionFocus(null);
    if (!target) return;
    const prefersReducedMotion =
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'nearest',
    });
    target.focus({ preventScroll: true });
  }, [activeTab, pendingPositionFocus]);

  function handleHashLinkClick(
    event: MouseEvent<HTMLAnchorElement>,
    href: string,
    isUnresolvedJump?: boolean,
  ) {
    if (isUnresolvedJump && onJumpToUnresolved) {
      event.preventDefault();
      onJumpToUnresolved();
      return;
    }
    if (!href.startsWith('#') || !onJumpToSection) return;
    event.preventDefault();
    onJumpToSection(href.slice(1));
  }

  function renderRecoveryLink(
    label: string,
    href: string,
    isHashLink: boolean,
    className: string,
    isUnresolvedJump?: boolean,
  ) {
    if (isHashLink) {
      return (
        <a
          href={href}
          className={className}
          onClick={event => handleHashLinkClick(event, href, isUnresolvedJump)}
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
  const armBlocks = evaluateArmBlocks({
    available,
    state,
    autopilot,
    paperRisk,
    localUnresolvedCount: unresolvedOrderCount,
    hasUnsavedPolicyDraft: isDirty,
  });
  const isRestricted = autopilot.phase === 'restricted_disabled';
  const armDisabled = armBlocks.length > 0 || !available || busy || arming || savingPolicy || disarming;
  // 즉시 해제는 앱 전역 busy로 차단하지 않고 전용 disarming 락으로만 중복 클릭을 방지한다.
  const disarmDisabled = !available || disarming;

  const haltGuide = autopilot.haltReason ? AUTOPILOT_HALT_GUIDANCE[autopilot.haltReason] : null;
  const showHaltBanner = autopilot.haltReason !== null || autopilot.phase === 'halted';
  const haltElapsedLabel = showHaltBanner ? formatAutopilotHaltElapsedLabel(autopilot) : null;
  const alertingExplicitlyDisabled = showHaltBanner
    ? isAlertingChannelExplicitlyDisabled(state, available)
    : false;
  const showProtectiveOnlyBanner =
    autopilot.protectiveOnlyLatch || autopilot.phase === 'protective_only';
  const showDefenseBanner =
    !showProtectiveOnlyBanner &&
    (autopilot.wsMode === 'defense_only_rest' || autopilot.phase === 'defense_only_rest');
  const showLossLatchBanner = autopilot.lossLatch.locked;
  const showCalendarWarning = Boolean(autopilot.calendarWarning);

  const logResult = filterAutopilotEvents(autopilot.events, logFilter, MAX_VISIBLE_EVENTS);
  const candidates = autopilot.signalBook?.candidates ?? [];
  const positions = autopilot.positions;
  const positionByCode = new Map(positions.map(p => [p.code, p]));
  const liveSummary = summarizeCockpitHoldingsAndOrders({
    autopilot,
    paperRisk: available ? paperRisk : undefined,
    instruments: state.instruments,
    balancePositions: connection.balance?.positions,
  });
  const dailyClose = autopilot.dailyClose;

  function jumpToPositionRow(symbolCode: string) {
    setActiveTab('positions');
    setManualChartCode(symbolCode);
    setPendingPositionFocus(prev => ({ code: symbolCode, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  const availableChartCodes = new Set<string>([
    ...positions.map(p => p.code),
    ...candidates.map(c => c.code),
  ]);
  const defaultChartCode = positions[0]?.code ?? candidates[0]?.code ?? null;
  const selectedChartCode =
    manualChartCode && availableChartCodes.has(manualChartCode)
      ? manualChartCode
      : defaultChartCode;
  const selectedChartName =
    selectedChartCode !== null
      ? (positions.find(p => p.code === selectedChartCode)?.name ??
          candidates.find(c => c.code === selectedChartCode)?.name)
      : undefined;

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

  const sizingStatus = describeSizingStageStatus(autopilot, state.risk.halted);
  const defenseStatus = describeDefenseMonitorStatus(autopilot);

  const executionTone: CockpitTone =
    autopilot.wsMode === 'live_ws'
      ? 'ok'
      : autopilot.wsMode === 'defense_only_rest'
        ? 'warn'
        : autopilot.wsMode === 'connecting'
          ? 'info'
          : 'neutral';

  const dailyPnlFormatted = formatSignedWon(
    autopilot.lossLatch.drawdown !== null ? -autopilot.lossLatch.drawdown : null,
  );

  const hasRevisionConflict =
    isDirty && editor.baseRevision !== null && editor.basePolicy !== null && editor.baseRevision !== autopilot.revision;

  // 다중 탭 경합 방어: 비가동 여부를 불문하고 shadow → live_paper 전환 저장은 항상 명시적 확인 체크를 요구한다.
  const switchingShadowToLive =
    (autopilot.policy.executionMode === 'shadow' || editor.basePolicy?.executionMode === 'shadow')
    && editor.draft.executionMode === 'live_paper';
  const requiresLiveModeConfirm =
    switchingShadowToLive
    || (autopilot.armed && filledDefaultsWhileArmed && editor.draft.executionMode === 'live_paper');

  const policyInputsDisabled = isRestricted || savingPolicy;
  const policyErrors = policyEvaluation?.errors ?? {};
  const savePolicyDisabled =
    !available
    || busy
    || arming
    || savingPolicy
    || disarming
    || isRestricted
    || hasRevisionConflict
    || (policyEvaluation?.changedCount ?? 0) === 0
    || Boolean(policyEvaluation?.hasErrors)
    || (requiresLiveModeConfirm && !liveModeConfirmed);

  function updateDraftField<K extends keyof PolicyFormDraft>(key: K, value: PolicyFormDraft[K]) {
    setEditor(prev => ({
      ...prev,
      draft: {
        ...prev.draft,
        [key]: value,
      },
    }));
    if (key === 'executionMode' && value !== 'live_paper') {
      setLiveModeConfirmed(false);
    }
  }

  function handleApplyMyChangesOntoLatest() {
    if (!autopilot || !editor.basePolicy) return;
    const merged = mergeUserChangesOntoLatestPolicy(editor.draft, editor.basePolicy, autopilot.policy);
    setEditor({
      baseRevision: autopilot.revision,
      basePolicy: autopilot.policy,
      draft: merged,
    });
    setLiveModeConfirmed(false);
  }

  function handleOverwriteWithLatest() {
    if (!autopilot) return;
    setEditor({
      baseRevision: autopilot.revision,
      basePolicy: autopilot.policy,
      draft: policyToFormDraft(autopilot.policy),
    });
    setFilledDefaultsWhileArmed(false);
    setLiveModeConfirmed(false);
  }

  function handleFillDefaults() {
    if (!autopilot || policyInputsDisabled) return;
    const defaults = defaultPolicyFormDraft();
    setEditor(prev => ({
      ...prev,
      draft: autopilot.armed
        ? { ...defaults, executionMode: autopilot.policy.executionMode }
        : defaults,
    }));
    setLiveModeConfirmed(false);
    if (autopilot.armed) {
      setFilledDefaultsWhileArmed(true);
    }
  }

  function toggleAdoptedHolding(code: string, checked: boolean) {
    setAdoptedHoldingCodes(prev => {
      if (checked) {
        return prev.includes(code) ? prev : [...prev, code];
      }
      return prev.filter(item => item !== code);
    });
  }

  async function handleArm() {
    if (!autopilot || armDisabled) return;
    setArming(true);
    setFeedback(null);
    try {
      const validAdopted = unmanagedExternalHoldings
        .map(item => item.code)
        .filter(code => adoptedHoldingCodes.includes(code));
      const hasAnyHoldings = unmanagedExternalHoldings.length > 0 || retainedManagedHoldings.length > 0;
      const result = await act<{ autopilot?: PaperAutopilotSnapshot; message?: string }>('autopilot/arm', {
        expectedRevision: autopilot.revision,
        ...(hasAnyHoldings ? { adoptExistingHoldings: validAdopted } : {}),
      });
      setFeedback({
        kind: 'ok',
        action: 'arm',
        text: result?.message ?? '자율 모의매매 감시를 가동했습니다.',
      });
    } catch (error) {
      setFeedback({
        kind: 'danger',
        action: 'arm',
        text: formatAutopilotActionError(error, '자율 모의매매 가동 요청을 처리하지 못했습니다.'),
      });
    } finally {
      setArming(false);
    }
  }

  /**
   * 즉시 해제(`POST /api/autopilot/disarm`)는 앱 전역 `busy`와 독립적으로 즉시 실행된다.
   * 10초 타임아웃, JSON Content-Type·스키마(`armed === false`), `syncStateAfterAction() === 'ok'` 및
   * 커밋된 최신 스냅샷의 `armed === false`를 모두 직접 검증한 뒤에만 해제 성공 문구를 표시한다.
   */
  async function handleDisarm() {
    if (!autopilot || !available || disarmingRef.current) return;
    disarmingRef.current = true;
    setDisarming(true);
    setFeedback(null);
    setPendingDisarmSuccess(null);
    let synced = false;
    const syncAfterDisarm = async (): Promise<'ok' | 'restarted' | 'failed'> => {
      if (syncStateAfterAction) return await syncStateAfterAction();
      await refresh().catch(() => undefined);
      return 'failed';
    };
    try {
      const response = await fetch('/api/autopilot/disarm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify({ reason: '사용자 수동 즉시 해제' }),
        signal: AbortSignal.timeout(DISARM_TIMEOUT_MS),
      });
      const verified = await verifyDisarmResponse(response);
      if (!verified.ok) {
        await syncAfterDisarm();
        synced = true;
        if (mountedRef.current) {
          setFeedback({
            kind: 'danger',
            action: 'disarm',
            text: DISARM_UNVERIFIED_MESSAGE,
          });
        }
        return;
      }
      const syncOutcome = await syncAfterDisarm();
      synced = true;
      if (!mountedRef.current) return;
      if (syncOutcome === 'ok') {
        setPendingDisarmSuccess({ message: verified.message });
      } else {
        setFeedback({
          kind: 'danger',
          action: 'disarm',
          text: DISARM_UNVERIFIED_MESSAGE,
        });
      }
    } catch {
      if (!synced) {
        await syncAfterDisarm().catch(() => undefined);
      }
      if (mountedRef.current) {
        setFeedback({
          kind: 'danger',
          action: 'disarm',
          text: DISARM_UNVERIFIED_MESSAGE,
        });
      }
    } finally {
      disarmingRef.current = false;
      if (mountedRef.current) {
        setDisarming(false);
      }
    }
  }

  async function handlePolicySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!autopilot || !policyEvaluation || savePolicyDisabled) return;

    const expectedRevision = editor.baseRevision ?? autopilot.revision;
    const payload = buildPolicyUpdatePayload(expectedRevision, policyEvaluation.patch);
    if (!payload) {
      setFeedback({
        kind: 'danger',
        action: 'policy',
        text: '정책 입력값이 허용 범위를 벗어났습니다. 표시된 오류 항목을 수정하세요.',
      });
      return;
    }

    setSavingPolicy(true);
    setFeedback(null);
    try {
      const result = await act<{ autopilot?: PaperAutopilotSnapshot; message?: string }>('autopilot/policy', payload);
      if (result?.autopilot) {
        setEditor({
          baseRevision: result.autopilot.revision,
          basePolicy: result.autopilot.policy,
          draft: policyToFormDraft(result.autopilot.policy),
        });
      } else {
        setEditor(prev => ({
          ...prev,
          baseRevision: null,
          basePolicy: null,
        }));
      }
      setFilledDefaultsWhileArmed(false);
      setLiveModeConfirmed(false);
      setFeedback({
        kind: 'ok',
        action: 'policy',
        text: result?.message ?? '자율 모의매매 정책을 저장했습니다.',
      });
    } catch (error) {
      setFeedback({
        kind: 'danger',
        action: 'policy',
        text: formatAutopilotActionError(error, '자율 모의매매 정책을 저장하지 못했습니다.'),
      });
    } finally {
      setSavingPolicy(false);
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

  const numericFieldMeta: {
    key:
      | 'maxOrderAmount'
      | 'maxPositionAmount'
      | 'maxPositions'
      | 'dailyLossLimit'
      | 'minCashReservePct'
      | 'maxSpreadBps'
      | 'maxSlippageTicks'
      | 'stopLossPct'
      | 'takeProfitPct'
      | 'atrPeriod'
      | 'atrMultiplier';
    label: string;
    inputMode: 'numeric' | 'decimal';
    min: number;
    max: number;
    step: number;
    hint: string;
  }[] = [
    {
      key: 'maxOrderAmount',
      label: '1회 최대 주문금액 (원)',
      inputMode: 'numeric',
      min: 10_000,
      max: 100_000_000,
      step: 10_000,
      hint: `적용 한도 ${won(autopilot.effectiveLimits.maxOrderAmount)}원 (위험 설정과 최솟값)`,
    },
    {
      key: 'maxPositionAmount',
      label: '종목당 최대 금액 (원)',
      inputMode: 'numeric',
      min: 10_000,
      max: 100_000_000,
      step: 10_000,
      hint: `적용 한도 ${won(autopilot.effectiveLimits.maxPositionAmount)}원`,
    },
    {
      key: 'maxPositions',
      label: '최대 동시 보유 종목 수',
      inputMode: 'numeric',
      min: 1,
      max: 10,
      step: 1,
      hint: '허용 범위 1~10종목',
    },
    {
      key: 'dailyLossLimit',
      label: '일일 손실 한도 (원)',
      inputMode: 'numeric',
      min: 1_000,
      max: 100_000_000,
      step: 1_000,
      hint: `적용 한도 ${won(autopilot.effectiveLimits.dailyLossLimit)}원`,
    },
    {
      key: 'minCashReservePct',
      label: '최소 현금 예비율 (%)',
      inputMode: 'decimal',
      min: AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
      max: 80,
      step: 0.5,
      hint: `허용 범위 ${AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT}~80%`,
    },
    {
      key: 'maxSpreadBps',
      label: '최대 허용 스프레드 (bps)',
      inputMode: 'numeric',
      min: 5,
      max: 300,
      step: 5,
      hint: '허용 범위 5~300bps',
    },
    {
      key: 'maxSlippageTicks',
      label: '최대 허용 슬리피지 (호가)',
      inputMode: 'numeric',
      min: 0,
      max: 5,
      step: 1,
      hint: '허용 범위 0~5호가',
    },
    {
      key: 'stopLossPct',
      label: '손절률 (%)',
      inputMode: 'decimal',
      min: 0.5,
      max: 30,
      step: 0.1,
      hint: '허용 범위 0.5~30%',
    },
    {
      key: 'takeProfitPct',
      label: '익절률 (%)',
      inputMode: 'decimal',
      min: 1,
      max: 100,
      step: 0.1,
      hint: '허용 범위 1~100%',
    },
    {
      key: 'atrPeriod',
      label: 'ATR 기간 (일)',
      inputMode: 'numeric',
      min: 7,
      max: 30,
      step: 1,
      hint: '허용 범위 7~30일',
    },
    {
      key: 'atrMultiplier',
      label: 'ATR 배수',
      inputMode: 'decimal',
      min: 1.5,
      max: 5,
      step: 0.1,
      hint: '허용 범위 1.5~5배',
    },
  ];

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
            <span
              className={`ap-pill ${autopilot.policy.executionMode === 'shadow' ? 'tone-info' : 'tone-warn'}`}
              data-testid="autopilot-execution-mode-badge"
            >
              {autopilot.policy.executionMode === 'shadow' ? 'Shadow 관찰' : 'KIS 모의 자동발주'}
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
              {disarming ? '해제 처리 중…' : '자율 모의매매 즉시 해제'}
            </button>
          ) : (
            <button
              type="button"
              className="button ap-master-btn arm"
              disabled={armDisabled}
              onClick={() => void handleArm()}
            >
              <Power size={16} aria-hidden="true" />
              {arming ? '가동 준비 중…' : '자율 모의매매 가동'}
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

      {/* 액션 피드백 & 상시 상태 배너 (폴링 갱신 배너는 role="status" polite로 스크린리더 소음 방지) */}
      {(feedback ||
        showHaltBanner ||
        showProtectiveOnlyBanner ||
        showDefenseBanner ||
        showLossLatchBanner ||
        showCalendarWarning) && (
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
            <div className="ap-banner tone-danger" data-testid="autopilot-halt-banner">
              <div className="ap-banner-body">
                <ShieldAlert size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong role="status" aria-live="polite">
                    직전 강제 정지 이력 ({haltGuide ? haltGuide.title : '안전 정지 상태'})
                    {autopilot.isProlongedHalt ? ' · 장기 정지 지속 중' : ''}
                  </strong>
                  <p>
                    {haltGuide
                      ? haltGuide.description
                      : '직전 실행에서 안전 정지가 발생했습니다. 원인이 해소되었으면 다시 가동할 수 있습니다.'}
                  </p>
                  {(haltElapsedLabel ||
                    Boolean(autopilot.autoReconcileStatus?.summary) ||
                    alertingExplicitlyDisabled) && (
                    <p data-testid="autopilot-halt-meta">
                      {haltElapsedLabel && (
                        <span data-testid="autopilot-halt-elapsed">{haltElapsedLabel}</span>
                      )}
                      {haltElapsedLabel && autopilot.autoReconcileStatus?.summary ? ' · ' : ''}
                      {autopilot.autoReconcileStatus?.summary && (
                        <span data-testid="autopilot-auto-reconcile-summary">
                          {autopilot.autoReconcileStatus.summary}
                        </span>
                      )}
                      {alertingExplicitlyDisabled && (
                        <>
                          {haltElapsedLabel || autopilot.autoReconcileStatus?.summary ? ' ' : ''}
                          <span
                            className="ap-pill tone-warn"
                            data-testid="autopilot-alerting-disabled-badge"
                          >
                            외부 웹훅 알림 비활성
                          </span>
                        </>
                      )}
                    </p>
                  )}
                </div>
              </div>
              {renderRecoveryLink(
                haltGuide ? haltGuide.actionLabel : '위험 관리(/risk)로 이동',
                haltGuide ? haltGuide.actionHref : '/risk',
                haltGuide ? haltGuide.isHashLink : false,
                'ap-banner-link',
                haltGuide?.isUnresolvedJump,
              )}
            </div>
          )}

          {showProtectiveOnlyBanner && (
            <div className="ap-banner tone-warn" data-testid="autopilot-protective-only-banner">
              <div className="ap-banner-body">
                <AlertTriangle size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong role="status" aria-live="polite">
                    조건부 보호 전용(protective_only) 모드 — 모든 자동 경로 신규 매수가 잠겨 있으며 기존 관리 포지션 손절·보호매도만 감시합니다.
                  </strong>
                  <p>
                    장중 재시작 후 8대 안전 게이트를 통과해 보호 감시만 재개되었습니다. 신규 매수까지 재개하려면 명시적으로 정식 재가동을 실행하세요.
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="button primary small-button"
                disabled={armDisabled}
                onClick={() => void handleArm()}
              >
                {arming ? '재가동 준비 중…' : '정식 자율 모의매매 재가동'}
              </button>
            </div>
          )}

          {showDefenseBanner && (
            <div className="ap-banner tone-warn" data-testid="autopilot-defense-banner">
              <div className="ap-banner-body">
                <AlertTriangle size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong role="status" aria-live="polite">
                    방어 전용 모드(REST 폴백) — 신규 매수는 중단하고 보유 종목 손절·추적손절 방어만 수행 중입니다.
                  </strong>
                  <p data-testid="autopilot-defense-poll-meta">
                    {autopilot.session.lastDefensePollAt
                      ? `최근 방어 REST 점검 ${formatIsoKst(autopilot.session.lastDefensePollAt)}`
                      : '실시간 WebSocket 복구 전까지 보유 포지션 보호 청산 감시만 유지합니다.'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {showLossLatchBanner && (
            <div className="ap-banner tone-danger" data-testid="autopilot-loss-latch-banner">
              <div className="ap-banner-body">
                <ShieldAlert size={16} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong role="status" aria-live="polite">
                    당일 일일 손실 한도 도달 — 오늘 신규 매수는 잠겼으며 보유 종목 보호 청산만 허용됩니다.
                  </strong>
                  <p data-testid="autopilot-loss-latch-meta">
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
            <div className="ap-banner tone-warn" data-testid="autopilot-calendar-banner">
              <div className="ap-banner-body">
                <AlertTriangle size={15} aria-hidden="true" />
                <div className="ap-banner-text" role="status" aria-live="polite">
                  <strong>KRX 거래일 달력 경고</strong>
                  <p>{autopilot.calendarWarning}</p>
                </div>
              </div>
              {renderRecoveryLink('데이터 상태 확인', '/data', false, 'ap-banner-link')}
            </div>
          )}
        </div>
      )}

      {/* 비가동 상태에서 기존 자율 진입·인수 관리 종목은 자동 손절 관리 유지로 별도 표시하고, 비관리 외부 보유분만 추가 편입 체크리스트에 노출 */}
      {!autopilot.armed && retainedManagedHoldings.length > 0 && (
        <div
          className="ap-adopt-box ap-retained-box"
          role="region"
          aria-label="자동 손절 관리 유지 종목"
          data-testid="autopilot-retained-holdings-box"
        >
          <div className="ap-adopt-head">
            <ShieldAlert size={14} aria-hidden="true" />
            <strong>자동 손절 관리 유지 종목 ({retainedManagedHoldings.length}종목)</strong>
          </div>
          <p className="ap-adopt-desc">
            자율 모의매매가 직접 진입했거나 이전에 편입한 종목은 재가동 시 별도 선택 없이도 자동 손절·청산 관리가 그대로 유지됩니다.
          </p>
          <div className="ap-retained-chips">
            {retainedManagedHoldings.map(item => (
              <span key={item.code} className="ap-pill tone-ok">
                {item.name} ({item.code}) · {item.qty.toLocaleString('ko-KR')}주 · 자동 손절 관리 유지
              </span>
            ))}
          </div>
        </div>
      )}

      {!autopilot.armed && unmanagedExternalHoldings.length > 0 && (
        <div
          className="ap-adopt-box"
          role="group"
          aria-label="외부 보유 종목 자율 방어 인수 선택"
          data-testid="autopilot-adopt-holdings-box"
        >
          <div className="ap-adopt-head">
            <ShieldAlert size={14} aria-hidden="true" />
            <strong>외부 계좌 보유분({unmanagedExternalHoldings.length}종목) 자율 손절·청산 편입 선택</strong>
          </div>
          <p className="ap-adopt-desc">
            체크하지 않은 외부 보유 종목은 비관리 보호 상태로 유지되어 자율 모의매매가 자동 손절·청산하지 않습니다. 자율 방어를 맡길 외부 보유분만 직접 선택하세요.
          </p>
          <div className="ap-checks-grid">
            {unmanagedExternalHoldings.map(item => {
              const checkId = `${idPrefix}-adopt-${item.code}`;
              const checked = adoptedHoldingCodes.includes(item.code);
              return (
                <label key={item.code} className="ap-check-field" htmlFor={checkId}>
                  <input
                    id={checkId}
                    type="checkbox"
                    disabled={arming || savingPolicy || disarming || isRestricted}
                    checked={checked}
                    onChange={e => toggleAdoptedHolding(item.code, e.target.checked)}
                  />
                  <span>
                    {item.name} ({item.code}) · {item.qty.toLocaleString('ko-KR')}주 자율 손절 편입
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* 비가동 상태에서 현재 시점 유효 가동 차단 사유 안내 */}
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
                  renderRecoveryLink(
                    block.actionLabel,
                    block.actionHref,
                    Boolean(block.isHashLink),
                    'ap-block-inline-link',
                    block.isUnresolvedJump,
                  )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 1-b. 보유 포지션 · 당일 서버 대조 주문 즉시 가시화 요약 스트립 (탭 전환 없이 상단 노출) */}
      {liveSummary.shouldShow && (
        <div
          className="ap-live-summary-strip"
          role="region"
          aria-label="보유 포지션 및 당일 서버 대조 주문 요약"
          data-testid="autopilot-holdings-summary-strip"
        >
          <div className="ap-live-summary-head">
            <strong className="ap-live-summary-title">보유 포지션 · 당일 서버 대조 주문 요약</strong>
            <div className="ap-live-summary-badges">
              <span className={`ap-pill ${liveSummary.holdings.length > 0 ? 'tone-ok' : 'tone-neutral'}`}>
                보유 {liveSummary.holdings.length}종목
              </span>
              {liveSummary.todayOrders.hasOrders && (
                <>
                  <span className="ap-pill tone-info">{liveSummary.todayOrders.summaryLabel}</span>
                  {liveSummary.todayOrders.openCount > 0 && (
                    <span className="ap-pill tone-warn">미체결 잔량 {liveSummary.todayOrders.openCount}건</span>
                  )}
                  {liveSummary.todayOrders.cancelledCount > 0 && (
                    <span className="ap-pill tone-neutral">취소 {liveSummary.todayOrders.cancelledCount}건</span>
                  )}
                  <span className="ap-price-sub">
                    대조 {formatIsoTimeKst(liveSummary.todayOrders.observedAt)}
                  </span>
                  <a
                    href="#paper-broker"
                    className="ap-summary-jump-link"
                    onClick={event => handleHashLinkClick(event, '#paper-broker')}
                  >
                    당일 주문 대조 보기
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </a>
                </>
              )}
            </div>
          </div>

          {liveSummary.holdings.length > 0 ? (
            <div className="ap-holding-chips">
              {liveSummary.holdings.map(h => (
                <button
                  key={h.code}
                  type="button"
                  className="ap-holding-chip-btn"
                  data-testid={`autopilot-holding-chip-${h.code}`}
                  onClick={() => jumpToPositionRow(h.code)}
                >
                  <span className="ap-holding-chip-main">
                    <strong>{h.displayTitle}</strong>
                    <span className="ap-holding-chip-qty">{h.qty.toLocaleString('ko-KR')}주</span>
                  </span>
                  <span className="ap-holding-chip-meta">
                    <span className={`ap-holding-chip-pnl ${h.evalPnl.tone}`}>
                      {h.evalPnl.text}
                      {h.returnPct ? ` (${h.returnPct.text})` : ''}
                    </span>
                    <span className={`ap-pill tone-${h.statusTone}`}>{h.statusLabel}</span>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="ap-price-sub">
              현재 보유 잔고는 0종목이며 당일 서버 대조 주문 {liveSummary.todayOrders.totalCount}건이 기록되어 있습니다.
            </p>
          )}
          {liveSummary.todayOrders.hasOrders && (
            <p className="ap-price-sub" data-testid="autopilot-summary-reconcile-note">
              {liveSummary.todayOrders.reconcileGuidance}
            </p>
          )}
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

        <li className={`ap-stage tone-${sizingStatus.tone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">③ 다중 전략·사이징</span>
            <span className={`ap-pill tone-${sizingStatus.tone}`}>{sizingStatus.badgeLabel}</span>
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
          <button
            type="button"
            className="ap-stage-policy-btn"
            onClick={openAndFocusPolicyDetails}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            정책 설정 열기
          </button>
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
            <li>실행 모드: {autopilot.policy.executionMode === 'shadow' ? 'Shadow 관찰' : 'KIS 모의 자동발주'}</li>
          </ul>
        </li>

        <li className={`ap-stage tone-${defenseStatus.tone}`}>
          <div className="ap-stage-head">
            <span className="ap-stage-title">⑤ 포지션 방어·장후 마감</span>
            <span className={`ap-pill tone-${defenseStatus.tone}`}>{defenseStatus.badgeLabel}</span>
          </div>
          <strong className="ap-stage-main">
            {autopilot.lossLatch.drawdown !== null
              ? `당일 ${dailyPnlFormatted.text}`
              : `보유 ${positions.length}종목`}
          </strong>
          <ul className="ap-stage-lines">
            <li>
              기준자산:{' '}
              {autopilot.lossLatch.baselineEquity !== null
                ? `${won(autopilot.lossLatch.baselineEquity)}원`
                : '미확정'}
            </li>
            <li>{defenseStatus.statusLine}</li>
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

      {/* 2-b. 애널리스트 통합 차트 패널 (독립 ErrorBoundary 격리 · 일봉 기본 · 온디맨드 분봉) */}
      <ChartErrorBoundary resetKey={selectedChartCode} symbolLabel={selectedChartName}>
        <PaperAnalystChartSection
          selectedCode={selectedChartCode}
          signalBook={autopilot.signalBook}
          positions={positions}
          policy={autopilot.policy}
        />
      </ChartErrorBoundary>

      {/* 3. 기회 큐 · 자율 방어 포지션 · 판단 로그/장후 마감 탭 패널 */}
      <div className="ap-tabs-section">
        <div className="ap-tablist" role="tablist" aria-label="자율 모의매매 상세 관제 탭">
          {(
            [
              { id: 'candidates', label: '포착된 기회 큐', count: candidates.length },
              { id: 'positions', label: '자율 방어 포지션', count: positions.length },
              { id: 'logs', label: '최근 판단 로그 · 마감', count: Math.min(autopilot.events.length, MAX_VISIBLE_EVENTS) },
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
          tabIndex={0}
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
                        const liveHolding = resolveCandidateLiveHolding(cand, positionByCode);
                        const statusBadge = classifyCandidateStatus(cand, liveHolding);
                        const voteItems = [
                          { label: '추세', ...formatVoteChip(cand.votes.trend) },
                          { label: '스퀴즈', ...formatVoteChip(cand.votes.squeeze) },
                          { label: '회귀', ...formatVoteChip(cand.votes.meanReversion) },
                          { label: '돌파', ...formatVoteChip(cand.votes.breakout) },
                          { label: '스튜디오', ...formatVoteChip(cand.votes.studio) },
                        ];
                        const isSelected = selectedChartCode === cand.code;
                        return (
                          <tr
                            key={cand.code}
                            tabIndex={0}
                            aria-current={isSelected ? 'true' : undefined}
                            data-selected-symbol={isSelected ? 'true' : 'false'}
                            data-symbol-code={cand.code}
                            className={[
                              cand.vetoed ? 'is-vetoed' : '',
                              liveHolding.boughtIntraday ? 'is-live-held' : '',
                              'ap-row-selectable',
                              isSelected ? 'ap-row-selected' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() => setManualChartCode(cand.code)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                setManualChartCode(cand.code);
                              }
                            }}
                          >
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
                                  {liveHolding.isHeld &&
                                    (liveHolding.boughtIntraday ? (
                                      <span
                                        className="ap-pill tone-ok ap-live-holding-badge"
                                        data-testid={`candidate-live-holding-${cand.code}`}
                                      >
                                        {liveHolding.badgeLabel} · 장중 매수
                                      </span>
                                    ) : (
                                      <span
                                        className="ap-source-chip holding"
                                        data-testid={`candidate-live-holding-${cand.code}`}
                                      >
                                        {liveHolding.badgeLabel}
                                      </span>
                                    ))}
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
                                <span className={`ap-pill tone-${statusBadge.tone}`}>{statusBadge.label}</span>
                                {cand.vetoed && cand.vetoReasons.length > 0 ? (
                                  <ul className="ap-reason-list veto">
                                    {cand.vetoReasons.map(reason => (
                                      <li key={reason}>{reason}</li>
                                    ))}
                                  </ul>
                                ) : statusBadge.reason ? (
                                  <span className="ap-price-sub">{statusBadge.reason}</span>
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
          tabIndex={0}
          hidden={activeTab !== 'positions'}
        >
          {positions.length === 0 ? (
            <div className="ap-empty-box" role="status">
              <strong>자율 방어 대상 포지션 없음</strong>
              <span>보유 종목이 대조되면 고정 손절선과 샹들리에 ATR 추적손절선 중 높은 유효 방어선을 표시합니다.</span>
            </div>
          ) : (
            <>
              <div className="ap-subbar" role="status">
                <span>방어 감시 상태: {defenseStatus.statusLine}</span>
              </div>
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
                      const hasCurrentPrice = pos.currentPrice !== null;
                      const distTone = hasCurrentPrice ? getStopDistanceTone(pos.distanceToStopPct) : 'neutral';
                      const isSelected = selectedChartCode === pos.code;
                      return (
                        <tr
                          key={pos.code}
                          ref={el => {
                            if (el) {
                              positionRowRefs.current.set(pos.code, el);
                            } else {
                              positionRowRefs.current.delete(pos.code);
                            }
                          }}
                          tabIndex={0}
                          aria-current={isSelected ? 'true' : undefined}
                          data-selected-symbol={isSelected ? 'true' : 'false'}
                          data-symbol-code={pos.code}
                          className={[
                            'ap-row-selectable',
                            isSelected ? 'ap-row-selected' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          onClick={() => setManualChartCode(pos.code)}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              setManualChartCode(pos.code);
                            }
                          }}
                        >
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
                                {!pos.managedByAutopilot && (
                                  <span className="ap-pill tone-neutral">비관리 보호 (자동손절 제외)</span>
                                )}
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
                                현재 {pos.currentPrice !== null ? `${won(pos.currentPrice)}원` : '시세 미수신'}
                              </span>
                              <span className="ap-price-sub">
                                평균 {won(pos.averagePrice)}원 · 최고 {won(pos.highestPrice)}원
                              </span>
                              <span className="ap-price-sub">갱신 {formatIsoTimeKst(pos.updatedAt)}</span>
                            </div>
                          </td>

                          <td data-label="유효 손절선">
                            <div className="ap-cell-stack">
                              {pos.managedByAutopilot ? (
                                <>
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
                                </>
                              ) : (
                                <>
                                  <span className="ap-pill tone-neutral">자동 손절·청산 제외</span>
                                  <span className="ap-price-sub">가동 시 미인수 보호 포지션</span>
                                </>
                              )}
                            </div>
                          </td>

                          <td data-label="손절 거리 · 익절">
                            <div className="ap-cell-stack">
                              <span className={`ap-pill tone-${distTone}`}>
                                {!hasCurrentPrice
                                  ? '시세 미수신'
                                  : pos.distanceToStopPct !== null
                                    ? `손절까지 ${pos.distanceToStopPct >= 0 ? '+' : ''}${pos.distanceToStopPct.toFixed(2)}%`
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
            </>
          )}
        </div>

        {/* 탭 C: 최근 자율 판단 로그 & 장후 마감 요약 */}
        <div
          id={`${idPrefix}-panel-logs`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-logs`}
          className="ap-tabpanel"
          tabIndex={0}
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
                {(() => {
                  const closeCash = describeDailyCloseCash(dailyClose);
                  return (
                    <div>
                      <dt>{closeCash.label}</dt>
                      <dd>
                        {closeCash.equityText} /{' '}
                        <span className={closeCash.cashTone || undefined}>{closeCash.cashText}</span>
                        {closeCash.subNote && <span className="ap-price-sub"> {closeCash.subNote}</span>}
                      </dd>
                    </div>
                  );
                })()}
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
                      <Link className="text-link ap-journal-link" to="/journal">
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

          {liveSummary.todayOrders.hasOrders && (
            <section
              className="ap-today-orders-card"
              aria-label="당일 서버 대조 주문 요약"
              data-testid="autopilot-logs-today-orders"
            >
              <div className="ap-today-orders-head">
                <strong>당일 서버 대조 주문 요약</strong>
                <div className="ap-chip-row">
                  <span className="ap-pill tone-info">
                    {liveSummary.todayOrders.summaryLabel}
                    {liveSummary.todayOrders.openCount > 0 ? ` · 미체결 잔량 ${liveSummary.todayOrders.openCount}건` : ''}
                    {liveSummary.todayOrders.cancelledCount > 0 ? ` · 취소 ${liveSummary.todayOrders.cancelledCount}건` : ''}
                  </span>
                  <span className="ap-price-sub">대조 {formatIsoTimeKst(liveSummary.todayOrders.observedAt)}</span>
                </div>
              </div>
              <p className="ap-price-sub">{liveSummary.todayOrders.reconcileGuidance}</p>
              <ul className="ap-today-orders-list">
                {liveSummary.todayOrders.rows.map(row => (
                  <li key={row.key} className="ap-today-order-row">
                    <span className="ap-today-order-title">{row.displayTitle}</span>
                    <span>
                      {row.sideLabel} · {row.priceText}
                    </span>
                    <span className="ap-pill tone-neutral">{row.statusLabel}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="ap-events-box">
            <div className="ap-events-head">
              <div className="ap-events-title-group">
                <strong>최근 자율 판단 로그</strong>
                <div
                  className="ap-log-filter-bar"
                  role="group"
                  aria-label="판단 로그 필터"
                  data-testid="autopilot-log-filters"
                >
                  {(
                    [
                      { id: 'all', label: `전체 (${logResult.totalCount})` },
                      { id: 'non_blocked', label: `주문 차단 제외 (${logResult.nonBlockedCount})` },
                      { id: 'non_warning', label: `비경고만 (${logResult.nonWarningCount})` },
                    ] as const
                  ).map(option => (
                    <button
                      key={option.id}
                      type="button"
                      className={`ap-log-filter-btn${logFilter === option.id ? ' active' : ''}`}
                      aria-pressed={logFilter === option.id}
                      onClick={() => setLogFilter(option.id)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>
              <span className="ap-price-sub">
                {logFilter === 'all'
                  ? `전체 ${logResult.totalCount}건 중 최근 ${logResult.visibleEvents.length}건 표시${
                      logResult.blockedCount > 0 ? ` · 주문 차단 ${logResult.blockedCount}건` : ''
                    }`
                  : `필터 일치 ${logResult.filteredCount}건 중 최근 ${logResult.visibleEvents.length}건 표시 (전체 ${logResult.totalCount}건)`}
              </span>
            </div>
            {logResult.totalCount === 0 ? (
              <div className="ap-empty-box" role="status">
                <strong>기록된 자율 판단 로그 없음</strong>
                <span>가동·신호 포착·주문 차단·모드 전환·마감 이벤트가 시간순으로 기록됩니다.</span>
              </div>
            ) : logResult.visibleEvents.length === 0 ? (
              <div className="ap-empty-box" role="status">
                <strong>선택한 필터에 해당하는 판단 로그가 없습니다</strong>
                <span>차단·경고 로그 외 이벤트가 아직 기록되지 않았거나 최근 200건 보관 범위를 지났습니다.</span>
                <div className="ap-empty-actions">
                  <button
                    type="button"
                    className="button secondary small-button ap-log-reset-btn"
                    onClick={() => setLogFilter('all')}
                  >
                    전체 로그 보기
                  </button>
                </div>
              </div>
            ) : (
              <ol className="ap-events-list" aria-label="최근 자율 판단 로그 목록">
                {logResult.visibleEvents.map(ev => (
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

      {/* 4. 기본 접힘 운용 정책 설정 폼 (CAS expectedRevision + 충돌 병합 + 저장 중 잠금) */}
      <details
        id={AUTOPILOT_POLICY_ANCHOR_ID}
        ref={policyDetailsRef}
        className="ap-policy-details paper-anchor"
      >
        <summary ref={policySummaryRef} className="ap-policy-summary">
          <span className="ap-policy-summary-left">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>운용 정책 설정</span>
            <span className="ap-pill tone-neutral">리비전 r{autopilot.revision}</span>
            {isDirty && (
              <span className="ap-pill tone-info">
                {policyEvaluation?.hasErrors ? '편집 중 (오류 확인)' : `변경 ${policyEvaluation?.changedCount ?? 0}건`}
              </span>
            )}
          </span>
          <span className="ap-policy-summary-right">
            <span>
              {autopilot.policy.executionMode === 'shadow' ? 'Shadow' : 'KIS 모의 자동발주'} ·{' '}
              {autopilot.policy.buyOrderMode === 'marketable_limit' ? '즉시체결 지정가' : '시장가'} · 1회{' '}
              {won(autopilot.policy.maxOrderAmount)}원 · 손절 {autopilot.policy.stopLossPct}% / 익절{' '}
              {autopilot.policy.takeProfitPct}%
            </span>
            <ChevronDown size={16} className="ap-policy-chevron" aria-hidden="true" />
          </span>
        </summary>

        <form
          className="ap-policy-form"
          aria-busy={savingPolicy}
          onSubmit={event => void handlePolicySubmit(event)}
          noValidate
        >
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

          {hasRevisionConflict && (
            <div className="ap-banner tone-warn" role="status" data-testid="autopilot-policy-conflict">
              <div className="ap-banner-body">
                <AlertTriangle size={14} aria-hidden="true" />
                <div className="ap-banner-text">
                  <strong>서버 정책 리비전 충돌 (편집 기준 r{editor.baseRevision} → 최신 r{autopilot.revision})</strong>
                  <p>
                    편집 중 서버 정책이 갱신되었습니다. 충돌 해결 전까지 저장이 잠깁니다. 내 변경 항목만 최신 정책 위에
                    병합하거나 서버 최신값으로 덮어쓰세요.
                  </p>
                </div>
              </div>
              <div className="ap-conflict-actions">
                <button
                  type="button"
                  className="button primary small-button"
                  disabled={savingPolicy}
                  onClick={handleApplyMyChangesOntoLatest}
                >
                  내 변경 항목만 최신 정책 위에 적용
                </button>
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={savingPolicy}
                  onClick={handleOverwriteWithLatest}
                >
                  서버 최신값으로 덮어쓰기
                </button>
              </div>
            </div>
          )}

          <div className="ap-policy-grid">
            <div className="ap-field">
              <label htmlFor={`${idPrefix}-executionMode`}>실행 모드</label>
              <select
                id={`${idPrefix}-executionMode`}
                value={editor.draft.executionMode}
                disabled={policyInputsDisabled || autopilot.armed}
                aria-describedby={autopilot.armed ? `${idPrefix}-executionMode-desc` : undefined}
                onChange={e =>
                  updateDraftField('executionMode', e.target.value as PolicyFormDraft['executionMode'])
                }
              >
                <option value="live_paper">KIS 모의 자동발주 (KIS 모의 전송)</option>
                <option value="shadow">Shadow 관찰 (가상 신호·감사 기록 전용)</option>
              </select>
              {autopilot.armed && (
                <span id={`${idPrefix}-executionMode-desc`} className="ap-field-hint" data-testid="autopilot-mode-locked-hint">
                  가동 중에는 실행 모드를 변경할 수 없습니다. 해제 후 모드를 변경하고 재가동하세요.
                </span>
              )}
            </div>

            <div className="ap-field">
              <label htmlFor={`${idPrefix}-buyOrderMode`}>매수 방식</label>
              <select
                id={`${idPrefix}-buyOrderMode`}
                value={editor.draft.buyOrderMode}
                disabled={policyInputsDisabled}
                onChange={e =>
                  updateDraftField('buyOrderMode', e.target.value as PolicyFormDraft['buyOrderMode'])
                }
              >
                <option value="marketable_limit">호가 깊이 확인 즉시체결 지정가</option>
                <option value="market">시장가</option>
              </select>
            </div>

            {numericFieldMeta.map(field => {
              const inputId = `${idPrefix}-${field.key}`;
              const descId = `${idPrefix}-${field.key}-desc`;
              const errorText = policyErrors[field.key];
              return (
                <div key={field.key} className="ap-field">
                  <label htmlFor={inputId}>{field.label}</label>
                  <input
                    id={inputId}
                    type="number"
                    inputMode={field.inputMode}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    disabled={policyInputsDisabled}
                    aria-invalid={Boolean(errorText)}
                    aria-describedby={descId}
                    value={editor.draft[field.key]}
                    onChange={e => updateDraftField(field.key, e.target.value)}
                  />
                  {errorText ? (
                    <span id={descId} className="ap-field-error" role="alert">
                      {errorText}
                    </span>
                  ) : (
                    <span id={descId} className="ap-field-hint">
                      {field.hint}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          <div className="ap-checks-grid">
            <label className="ap-check-field" htmlFor={`${idPrefix}-useChandelierTrail`}>
              <input
                id={`${idPrefix}-useChandelierTrail`}
                type="checkbox"
                disabled={policyInputsDisabled}
                checked={editor.draft.useChandelierTrail}
                onChange={e => updateDraftField('useChandelierTrail', e.target.checked)}
              />
              <span>샹들리에 ATR 추적손절 사용</span>
            </label>

            <label className="ap-check-field" htmlFor={`${idPrefix}-useStudioCandidates`}>
              <input
                id={`${idPrefix}-useStudioCandidates`}
                type="checkbox"
                disabled={policyInputsDisabled}
                checked={editor.draft.useStudioCandidates}
                onChange={e => updateDraftField('useStudioCandidates', e.target.checked)}
              />
              <span>전략 스튜디오 후보 연동</span>
            </label>

            <label className="ap-check-field" htmlFor={`${idPrefix}-autoPostClose`}>
              <input
                id={`${idPrefix}-autoPostClose`}
                type="checkbox"
                disabled={policyInputsDisabled}
                checked={editor.draft.autoPostClose}
                onChange={e => updateDraftField('autoPostClose', e.target.checked)}
              />
              <span>장후 자동 마감·이월·일지 기록</span>
            </label>

            <label className="ap-check-field" htmlFor={`${idPrefix}-protectiveResumeOnRestart`}>
              <input
                id={`${idPrefix}-protectiveResumeOnRestart`}
                type="checkbox"
                disabled={policyInputsDisabled}
                checked={editor.draft.protectiveResumeOnRestart}
                onChange={e => updateDraftField('protectiveResumeOnRestart', e.target.checked)}
              />
              <span>재시작 시 조건부 보호 전용(protective_only) 감시 재개 허용 (OPT-IN)</span>
            </label>
          </div>

          {requiresLiveModeConfirm && (
            <div className="ap-armed-confirm-box" role="status" data-testid="autopilot-armed-live-confirm">
              <strong>KIS 모의 자동발주(live_paper) 모드 전환·적용 주의</strong>
              <p>
                {autopilot.armed
                  ? '현재 자율 모의매매가 가동 중입니다. 저장하면 즉시 KIS 모의 계좌로 실제 모의 주문이 전송될 수 있습니다.'
                  : 'Shadow 관찰 모드에서 KIS 모의 자동발주(live_paper) 모드로 전환합니다. 다른 탭에서 가동 중이거나 향후 가동 시 KIS 모의 계좌로 실제 모의 주문이 전송됩니다.'}
              </p>
              <label className="ap-check-field" htmlFor={`${idPrefix}-liveModeConfirm`}>
                <input
                  id={`${idPrefix}-liveModeConfirm`}
                  type="checkbox"
                  disabled={savingPolicy}
                  checked={liveModeConfirmed}
                  onChange={e => setLiveModeConfirmed(e.target.checked)}
                />
                <span>실제 모의 주문 전송 모드(live_paper)로 전환·적용됨을 확인했습니다</span>
              </label>
            </div>
          )}

          <div className="ap-policy-footer">
            <span className="ap-price-sub">
              저장 시 CAS 리비전(r{editor.baseRevision ?? autopilot.revision}) 검증이 적용되며, 전역 위험 한도와 더
              보수적인 값이 최종 반영됩니다.
            </span>
            <div className="ap-policy-actions">
              <button
                type="button"
                className="button secondary"
                disabled={policyInputsDisabled}
                onClick={handleFillDefaults}
              >
                기본값 채우기
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!isDirty || savingPolicy}
                onClick={handleOverwriteWithLatest}
              >
                <RotateCcw size={14} aria-hidden="true" />
                변경 되돌리기
              </button>
              <button type="submit" className="button primary" disabled={savePolicyDisabled}>
                <Save size={14} aria-hidden="true" />
                {savingPolicy ? '정책 저장 중…' : '정책 저장'}
              </button>
            </div>
          </div>
        </form>
      </details>
    </section>
  );
}
