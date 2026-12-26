/**
 * `/ontology?lens=paper` 실시간 막힘 진단 엔진 (100% 프론트엔드 읽기 전용 · `/paper` SSOT 직접 재사용).
 *
 * - `src/components/paper-autopilot-helpers.ts`의 `evaluateArmBlocks`, `AUTOPILOT_PHASE_META`,
 *   `AUTOPILOT_WS_MODE_META`, `AUTOPILOT_HALT_GUIDANCE`, `AUTOPILOT_SOCKET_OWNER_LABELS`,
 *   `AUTOPILOT_EXECUTION_MODE_LABELS`, `summarizeAutopilotLimits`, `readAutopilotSnapshot`을 직접 재사용한다.
 * - `src/pages/paper-helpers.ts`의 `describeBlockingGates`, `describeAccountBalanceFreshness`,
 *   `summarizePaperRiskTodayOrders`, `buildSymbolNameMap`을 직접 재사용한다.
 * - PM-04 준수: 프레젠테이션 모드 활성화 시 보유 종목명/코드·금액·손익·전략명·집계 건수를 100% 마스킹한다.
 */
import type { State } from '../../../shared/model';
import {
  AUTOPILOT_EXECUTION_MODE_LABELS,
  AUTOPILOT_HALT_GUIDANCE,
  AUTOPILOT_PHASE_META,
  AUTOPILOT_SOCKET_OWNER_LABELS,
  AUTOPILOT_WS_MODE_META,
  evaluateArmBlocks,
  readAutopilotSnapshot,
  summarizeAutopilotLimits,
  type CockpitTone,
} from '../../components/paper-autopilot-helpers';
import {
  buildSymbolNameMap,
  describeAccountBalanceFreshness,
  describeBlockingGates,
  summarizePaperRiskTodayOrders,
} from '../../pages/paper-helpers';
import {
  formatOntologyCount,
  formatOntologyHoldingLabel,
  formatOntologyQty,
  formatOntologyRatio,
  formatOntologyStrategyLabel,
  formatOntologyWon,
  sanitizeOntologyText,
  type OntologyWorkbenchSlice,
} from '../liveAdapter';
import type {
  LiveAuxiliaryData,
  LiveHealthTone,
  PaperLiveDiagnosis,
  PaperSocketConflictView,
  PaperStepDiagnosis,
  PaperTripleSafetyLimits,
} from '../types';

function mapCockpitTone(tone: CockpitTone): LiveHealthTone {
  if (tone === 'ok') return 'active';
  if (tone === 'warn') return 'warning';
  if (tone === 'danger') return 'alert';
  return 'healthy';
}

function normalizeAnchorHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  if (href.startsWith('#')) return `/paper${href}`;
  return href;
}

/** `/paper` SSOT 순수 헬퍼를 조합해 초보자용 실시간 막힘 진단 모델을 파생한다. */
export function derivePaperLiveDiagnosis(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  presentationMode: boolean,
): PaperLiveDiagnosis {
  const { state, connection, paperRisk, realtime, available } = slice;
  const autopilot = slice.autopilot ?? readAutopilotSnapshot(state);
  const stateExt = state as State & {
    executionBuyHalt?: { locked?: boolean };
    foreignOrderBuyBlocked?: boolean;
    protectiveOnlyLatch?: boolean;
  };

  const unresolvedCount = paperRisk?.unresolvedCount ?? (aux.ledger.sending + aux.ledger.unknown);
  const executionBuyHaltLocked =
    slice.executionBuyHaltLocked ?? stateExt.executionBuyHalt?.locked === true;
  const foreignOrderBuyBlocked =
    slice.foreignOrderBuyBlocked ?? stateExt.foreignOrderBuyBlocked === true;
  const protectiveOnlyLatch =
    slice.protectiveOnlyLatch ?? (stateExt.protectiveOnlyLatch === true || autopilot?.protectiveOnlyLatch === true);
  const lossLatchLocked = autopilot?.lossLatch.locked === true;
  const halted = state.risk.halted === true;

  // ── 1단계 SSOT: 잔고 신선도 & 미조회 정직 표기 ──
  const accountFreshness = describeAccountBalanceFreshness(available, connection, autopilot);
  const accountBalanceUnqueried = available && !connection.balance;
  const paperOrdersUnqueried = !paperRisk || paperRisk.orders == null;
  const hasKisCredentials = autopilot ? autopilot.session.hasKisCredentials : connection.configured;
  const accountFreshnessTone = mapCockpitTone(accountFreshness.hudTone);
  const accountFreshnessLabel = accountBalanceUnqueried
    ? '수동 조회 전'
    : sanitizeOntologyText(accountFreshness.hudFreshLabel, '미확인');

  // ── 2단계 SSOT: 전역 · 자율 실효 · 수동 수량 3중 안전 한도 ──
  const apLimits = summarizeAutopilotLimits(autopilot);
  const manualMaxQtyRaw = state.paperManualMaxQty ?? 1;
  const executionModeLabel = autopilot
    ? AUTOPILOT_EXECUTION_MODE_LABELS[autopilot.policy.executionMode]
    : 'Shadow 관찰 (기본)';

  const tripleLimits: PaperTripleSafetyLimits = {
    globalMaxOrder: formatOntologyWon(state.risk.maxOrder, presentationMode),
    globalMaxPosition: formatOntologyWon(state.risk.maxPosition, presentationMode),
    globalDailyLoss: formatOntologyWon(state.risk.dailyLoss, presentationMode),
    autopilotMaxOrder: apLimits
      ? formatOntologyWon(apLimits.effectiveMaxOrderAmount, presentationMode)
      : formatOntologyWon(state.risk.maxOrder, presentationMode),
    autopilotMaxPosition: apLimits
      ? formatOntologyWon(apLimits.effectiveMaxPositionAmount, presentationMode)
      : formatOntologyWon(state.risk.maxPosition, presentationMode),
    autopilotDailyLoss: apLimits
      ? formatOntologyWon(apLimits.effectiveDailyLossLimit, presentationMode)
      : formatOntologyWon(state.risk.dailyLoss, presentationMode),
    autopilotExecutionModeLabel: presentationMode ? '운용 모드 비공개' : executionModeLabel,
    manualMaxQty: formatOntologyQty(manualMaxQtyRaw, presentationMode),
    hasMinimumRun: Boolean(aux.ledger.hasMinimumRun || aux.tradingSettings.hasActiveOnceContract),
    cancelProbeEnabled: Boolean(aux.tradingSettings.cancelProbeEnabled),
  };

  // ── 3단계 SSOT: 자율 가동 차단 사유(evaluateArmBlocks) + 소켓 충돌 + 수동 11게이트(describeBlockingGates) ──
  const phaseMeta = autopilot
    ? AUTOPILOT_PHASE_META[autopilot.phase]
    : { label: '대기 (스냅샷 없음)', tone: 'neutral' as CockpitTone };
  const wsModeMeta = autopilot
    ? AUTOPILOT_WS_MODE_META[autopilot.wsMode]
    : { label: '대기 (미연결)', tone: 'neutral' as CockpitTone };

  const rawArmBlocks = autopilot
    ? evaluateArmBlocks({
        available,
        state,
        autopilot,
        paperRisk,
        localUnresolvedCount: aux.ledger.sending + aux.ledger.unknown,
      })
    : [
        ...(!available
          ? [{ id: 'offline', reason: '로컬 서버 최신 상태가 확인되지 않아 가동할 수 없습니다.' }]
          : []),
        ...(halted
          ? [
              {
                id: 'risk-halted',
                reason: '전역 긴급정지가 활성화되어 자율 모의매매 가동이 차단되었습니다.',
                actionLabel: '위험 관리(/risk)에서 해제',
                actionHref: '/risk',
              },
            ]
          : []),
        ...(unresolvedCount > 0
          ? [
              {
                id: 'unresolved-orders',
                reason: `미확정(응답 불명·전송 중) 주문 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}이 남아 있어 가동할 수 없습니다.`,
                actionLabel: '불명 주문 복구로 이동',
                actionHref: '/paper#paper-ledger',
              },
            ]
          : []),
        ...(!hasKisCredentials
          ? [
              {
                id: 'no-credentials',
                reason: 'KIS 모의 계좌 자격증명이 설정되지 않아 가동할 수 없습니다.',
                actionLabel: '연결·설정으로 이동',
                actionHref: '/settings',
              },
            ]
          : []),
      ];

  const armBlocks = rawArmBlocks.map(block => ({
    id: block.id,
    reason:
      block.id === 'unresolved-orders' && presentationMode
        ? '미확정(응답 불명·전송 중) 주문 ••건이 남아 있어 가동할 수 없습니다. 원장에서 먼저 복구·대조하세요.'
        : sanitizeOntologyText(block.reason, '가동 조건 확인 필요'),
    actionLabel: block.actionLabel,
    actionHref: normalizeAnchorHref(block.actionHref),
  }));

  // 수동 단건 실시간(#paper-realtime) ↔ 자동 자율매매(#paper-autopilot) 소켓 충돌 감지
  const realtimeManualOccupied =
    autopilot?.session.socketOwner === 'manual' ||
    armBlocks.some(b => b.id === 'socket-manual') ||
    (realtime?.phase !== undefined &&
      realtime.phase !== 'stopped' &&
      !autopilot?.session.wsOwned &&
      autopilot?.session.socketOwner !== 'morning');
  const socketOwner: PaperSocketConflictView['owner'] = realtimeManualOccupied
    ? 'manual'
    : autopilot?.session.socketOwner === 'morning'
      ? 'morning'
      : autopilot?.session.socketOwner === 'autopilot'
        ? 'autopilot'
        : 'none';
  const ownerLabel =
    socketOwner === 'none'
      ? '비어 있음 (충돌 없음)'
      : AUTOPILOT_SOCKET_OWNER_LABELS[socketOwner];

  const socketConflict: PaperSocketConflictView = realtimeManualOccupied
    ? {
        conflictActive: true,
        owner: 'manual',
        ownerLabel,
        badgeText: '충돌 감지! 수동 실시간 점유 중 (socket-manual)',
        explanation:
          '지금 #paper-realtime 수동 실시간이 소켓을 점유하고 있어 자동 자율매매 가동이 차단(socket-manual)됩니다. 수동 실시간 수신을 중지한 뒤 자율매매를 가동하세요.',
        actionLabel: '실시간 대조(#paper-realtime)에서 중지',
        actionHref: '/paper#paper-realtime',
      }
    : socketOwner === 'morning'
      ? {
          conflictActive: true,
          owner: 'morning',
          ownerLabel,
          badgeText: '주의 · 장전 포트폴리오 소켓 점유 중 (socket-morning)',
          explanation:
            '장전·이월 운용이 실시간 소켓을 사용 중입니다. 승인된 장전 계획이 있으면 장 마감 이후에 자율매매를 가동하세요.',
          actionLabel: '장전 운용 계획 확인',
          actionHref: '/portfolio?environment=kis-paper',
        }
      : {
          conflictActive: false,
          owner: socketOwner,
          ownerLabel,
          badgeText:
            socketOwner === 'autopilot'
              ? '자율매매 실시간 점유 중 · 수동 실시간 동시 사용 금지'
              : '충돌 주의 규칙 · 수동 실시간 ON 시 자동매매 차단(socket-manual)',
          explanation:
            'KIS 모의 실시간 소켓은 한 번에 한 곳만 사용합니다. #paper-realtime 수동 실시간을 켜 두면 #paper-autopilot 자동 가동이 socket-manual로 막히니, 자동매매 전엔 수동 실시간을 꼭 꺼 두세요.',
          actionLabel: '실시간 대조(#paper-realtime) 확인',
          actionHref: '/paper#paper-realtime',
        };

  // 수동 모의주문 11개 게이트 실시간 프리뷰 (SSOT describeBlockingGates 직접 호출)
  const manualRealtimeBlocked = Boolean(
    realtime && realtime.phase !== 'stopped' && (!realtime.fresh || !realtime.ordersAllowed),
  );
  const manualBlockingGates = describeBlockingGates({
    available,
    storageError: false,
    ledger: 'ready',
    halted,
    hasPending: aux.ledger.sending > 0,
    unknown: unresolvedCount > 0,
    realtimeBlocked: manualRealtimeBlocked,
    realtimeMismatch: false,
    realtimeCode: presentationMode ? null : (realtime?.code ?? null),
    checkedCode: presentationMode ? '005930' : (realtime?.code ?? '005930'),
    overLimit: false,
    effectiveLimit: manualMaxQtyRaw,
    // 읽기 전용 온톨로지에서는 수동 시세 POST 조회를 수행하지 않으므로,
    // `/paper` 최초 진입 시 왜 주문 확인 버튼이 잠겨 있는지(현재가 선행 조회 필수)를 SSOT로 그대로 보여준다.
    quote: null,
    code: '005930',
    busy: false,
  });

  // ── 4단계 SSOT: 당일 브로커 주문 · 앱 원장 · 보유 잔고 요약 ──
  const symbolNameByCode = buildSymbolNameMap({
    positions: autopilot?.positions,
    balancePositions: connection.balance?.positions,
    candidates: autopilot?.signalBook?.candidates,
    instruments: state.instruments,
  });
  const todayOrders = summarizePaperRiskTodayOrders(paperRisk, symbolNameByCode);
  const todayOrdersSummaryLabel = paperOrdersUnqueried
    ? '수동 조회 전 (계좌·주문 조회 필요)'
    : todayOrders.hasOrders
      ? presentationMode
        ? '당일 주문 ••건 (발표 마스킹)'
        : todayOrders.summaryLabel
      : '당일 브로커 주문 0건';

  const ledgerSummaryLabel = aux.ledger.available
    ? presentationMode
      ? '앱 원장 ••건 (체결 •• · 미확정 ••)'
      : `앱 원장 총 ${aux.ledger.total}건 (체결 ${aux.ledger.filled} · 접수 ${aux.ledger.accepted} · 미확정 ${aux.ledger.sending + aux.ledger.unknown})`
    : '원장 요약 대기';

  const kisPositions = connection.balance?.positions ?? [];
  const demoPositions = state.positions.map(p => {
    const inst = state.instruments.find(i => i.code === p.code);
    return { code: p.code, name: inst?.name ?? p.code, qty: p.qty };
  });
  const effectiveHoldings = connection.balance ? kisPositions : demoPositions;
  const holdingPreviews = effectiveHoldings.slice(0, 4).map((pos, idx) => ({
    label: formatOntologyHoldingLabel(pos.name, idx, presentationMode),
    qtyText: formatOntologyQty(pos.qty, presentationMode),
  }));
  const holdingsSummaryLabel = accountBalanceUnqueried
    ? `KIS 계좌 수동 조회 전 (DEMO 참고 ${formatOntologyCount(demoPositions.length, '종목', presentationMode)})`
    : `보유 ${formatOntologyCount(effectiveHoldings.length, '종목', presentationMode)} · 예수금 ${formatOntologyWon(connection.balance?.cash, presentationMode)}`;

  const activeStrategyCount = state.strategies.filter(s => s.active).length;
  const strategyPreviewLabel =
    state.strategies.length > 0
      ? `${formatOntologyRatio(activeStrategyCount, state.strategies.length, presentationMode, '개')} · ${formatOntologyStrategyLabel(state.strategies[0].name, 0, presentationMode)}`
      : '등록 전략 0개';

  // ── 5단계 SSOT: 5종 자동 정지 사유 + 매수 차단 래치 ──
  const activeHaltReason = autopilot?.haltReason ?? null;
  const haltGuidanceItems: PaperLiveDiagnosis['haltGuidanceItems'] = [
    {
      id: 'daily_loss_limit',
      title: '일일 손실 한도 도달 (lossLatch)',
      description:
        '당일 평가손실이 실효 일일 손실 한도에 도달하면 추가 손실을 막기 위해 신규 매수가 자동 잠깁니다.',
      active: lossLatchLocked,
      actionLabel: '자율 관제판(#paper-autopilot) 확인',
      actionHref: '/paper#paper-autopilot',
    },
    ...(
      ['unknown_order', 'calendar_stale', 'reconcile_failed', 'auth_failed', 'risk_halted'] as const
    ).map(reasonKey => {
      const meta = AUTOPILOT_HALT_GUIDANCE[reasonKey];
      const isActive =
        activeHaltReason === reasonKey ||
        (reasonKey === 'risk_halted' && halted) ||
        (reasonKey === 'unknown_order' && unresolvedCount > 0) ||
        (reasonKey === 'calendar_stale' && autopilot?.calendarFresh === false);
      return {
        id: reasonKey,
        title: meta.title,
        description: meta.description,
        active: isActive,
        actionLabel: meta.actionLabel,
        actionHref: normalizeAnchorHref(meta.actionHref) ?? '/paper#paper-autopilot',
      };
    }),
  ];

  const activeLatchBadges: { label: string; tone: LiveHealthTone }[] = [];
  if (halted) activeLatchBadges.push({ label: '전역 긴급정지 ON', tone: 'alert' });
  if (unresolvedCount > 0) {
    activeLatchBadges.push({
      label: `응답 불명·전송 중 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`,
      tone: 'alert',
    });
  }
  if (lossLatchLocked) activeLatchBadges.push({ label: '일일 손실 한도 래치 ON', tone: 'alert' });
  if (executionBuyHaltLocked) {
    activeLatchBadges.push({ label: '체결 이상 매수 정지 (executionBuyHalt)', tone: 'alert' });
  }
  if (foreignOrderBuyBlocked) {
    activeLatchBadges.push({ label: '외부 주문 감지 매수 차단 (foreignOrderBuyBlocked)', tone: 'warning' });
  }
  if (protectiveOnlyLatch) {
    activeLatchBadges.push({ label: '보호 매도 전용 모드 (protectiveOnlyLatch)', tone: 'warning' });
  }
  if (activeLatchBadges.length === 0) {
    activeLatchBadges.push({ label: '비상 정지·매수 차단 래치 없음 (정상)', tone: 'active' });
  }

  // ── 최상단 실시간 막힘 진단 헤드라인 ("지금 내 화면 상태 → 다음에 누를 곳") ──
  let headlineTone: LiveHealthTone = 'active';
  let headlineBadge = '준비 양호';
  let headlineNow = '모의매매 안전 가드가 정상 작동 중입니다. 아래 1~5단계 흐름을 따라 시작해 보세요.';
  let headlineNextLabel = '자율 모의매매(#paper-autopilot) 열기';
  let headlineNextHref = '/paper#paper-autopilot';

  if (!available) {
    headlineTone = 'alert';
    headlineBadge = '서버 확인 필요';
    headlineNow = '로컬 서버 연결이 확인되지 않아 모의매매 조회·주문이 일시 잠겨 있습니다.';
    headlineNextLabel = '연결·설정(/settings) 확인';
    headlineNextHref = '/settings';
  } else if (unresolvedCount > 0) {
    headlineTone = 'alert';
    headlineBadge = '미확정 주문 복구 우선';
    headlineNow = `응답 불명·전송 중 주문 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}이 남아 신규 주문과 자동 가동이 잠겨 있습니다.`;
    headlineNextLabel = '불명 복구 조회(#paper-ledger) 이동';
    headlineNextHref = '/paper#paper-ledger';
  } else if (halted || executionBuyHaltLocked || lossLatchLocked) {
    headlineTone = 'alert';
    headlineBadge = '안전 정지·래치 작동 중';
    headlineNow = halted
      ? '전역 긴급정지가 켜져 있어 모든 신규 모의 주문이 차단된 상태입니다.'
      : executionBuyHaltLocked
        ? '체결 이상 감지(executionBuyHalt)로 신규 매수가 자동 잠겨 있습니다.'
        : '당일 손실 한도 도달(lossLatch)로 신규 매수가 자동 차단되었습니다.';
    headlineNextLabel = halted ? '위험 관리(/risk) 확인' : '정지 안내(#paper-autopilot) 확인';
    headlineNextHref = halted ? '/risk' : '/paper#paper-autopilot';
  } else if (socketConflict.conflictActive && socketConflict.owner === 'manual') {
    headlineTone = 'warning';
    headlineBadge = '소켓 충돌 감지 (socket-manual)';
    headlineNow = '수동 실시간(#paper-realtime)이 켜져 있어 자동 자율매매 가동이 차단됩니다. 먼저 수동 실시간을 중지하세요.';
    headlineNextLabel = '실시간 대조(#paper-realtime) 이동';
    headlineNextHref = '/paper#paper-realtime';
  } else if (!hasKisCredentials) {
    headlineTone = 'warning';
    headlineBadge = 'KIS 모의 키 미등록';
    headlineNow = 'KIS 모의투자 자격증명이 아직 등록되지 않아 연결 전 상태입니다. /settings에서 모의 앱키를 연결하거나 4D 가상 상황 재생으로 먼저 연습해 보세요.';
    headlineNextLabel = '연결·설정(/settings) 이동';
    headlineNextHref = '/settings';
  } else if (accountBalanceUnqueried) {
    headlineTone = 'healthy';
    headlineBadge = '계좌 수동 조회 전';
    headlineNow = '처음 열면 잔고가 "수동 조회 전"으로 보이는 것이 정상입니다. /paper에서 "계좌·주문 조회"를 누르면 모의 예수금과 보유 종목이 바로 표시됩니다.';
    headlineNextLabel = '계좌·주문 조회(#paper-broker) 이동';
    headlineNextHref = '/paper#paper-broker';
  } else if (autopilot?.armed) {
    headlineTone = 'active';
    headlineBadge = presentationMode ? '자율 가동 중 (비공개)' : `자율 가동 중 · ${phaseMeta.label}`;
    headlineNow = presentationMode
      ? '자율 모의매매가 실시간 감시 중입니다. 원할 때 언제든 즉시 해제로 멈출 수 있습니다.'
      : `자율 모의매매가 "${executionModeLabel}" 모드로 가동 중입니다. 원할 때 언제든 "즉시 해제"로 안전하게 멈출 수 있습니다.`;
    headlineNextLabel = '관제판·차트(#paper-autopilot) 보기';
    headlineNextHref = '/paper#paper-autopilot';
  }

  // ── 5단계 카드용 실시간 진단 배열 (L1~L5 1:1) ──
  const steps: PaperStepDiagnosis[] = [
    {
      layer: 'L1',
      stepNumber: 1,
      title: '연결·계좌 준비 확인',
      subtitle: 'KIS 모의 신호등 & "조회 전" 이유 이해',
      primaryNodeId: accountBalanceUnqueried ? 'pl-account-freshness' : 'pl-kis-credentials',
      uiTerm: '/settings 자격증명 등록 vs /paper "계좌·주문 조회"',
      plainTranslation:
        '처음 화면이 빈 칸("수동 조회 전")이어도 오류가 아닙니다. /settings는 열쇠 등록, /paper의 "계좌·주문 조회"는 모의 잔고를 새로 불러오는 버튼입니다.',
      tone: !hasKisCredentials ? 'warning' : accountBalanceUnqueried ? 'healthy' : accountFreshnessTone,
      statusBadge: !hasKisCredentials
        ? '모의 키 미등록'
        : accountBalanceUnqueried
          ? '수동 조회 전'
          : accountFreshnessLabel,
      nowSummary: !hasKisCredentials
        ? '지금 상태: KIS 모의 자격증명 미설정 → /settings에서 모의 키를 연결하세요.'
        : accountBalanceUnqueried
          ? '지금 상태: 모의 계좌가 아직 조회 전 상태입니다 → /paper에서 "계좌·주문 조회"를 누르세요.'
          : `지금 상태: 계좌 ${accountFreshnessLabel} · ${holdingsSummaryLabel}`,
      nextActionLabel: !hasKisCredentials ? '연결·설정(/settings) 열기' : '계좌·주문 조회(#paper-broker)',
      nextActionHref: !hasKisCredentials ? '/settings' : '/paper#paper-broker',
      highlights: [
        { label: 'KIS 자격증명', value: hasKisCredentials ? '등록됨' : '미등록', tone: hasKisCredentials ? 'active' : 'warning' },
        { label: '모의 계좌 잔고', value: accountFreshnessLabel, tone: accountBalanceUnqueried ? 'healthy' : accountFreshnessTone },
      ],
    },
    {
      layer: 'L2',
      stepNumber: 2,
      title: '전략·예산·3중 안전 한도',
      subtitle: '전역 ∩ 자율 실효 한도 · 수동 수량 상한',
      primaryNodeId: 'pl-autopilot-limits',
      uiTerm: '전역 한도(/risk) · min(전역, 자율정책) · paperManualMaxQty',
      plainTranslation:
        '가장 바깥 전역 한도, 그 안의 자율 실효 한도(작은 값 자동 적용), 수동 최대 주수 상한까지 3겹 안전망이 과다 주문을 막습니다.',
      tone: halted ? 'alert' : 'healthy',
      statusBadge: halted ? '긴급정지 잠금' : '3중 한도 활성',
      nowSummary: `전역 1회 ${tripleLimits.globalMaxOrder} · 자율 실효 ${tripleLimits.autopilotMaxOrder} · 수동 최대 ${tripleLimits.manualMaxQty}`,
      nextActionLabel: '자율 한도·후보(#paper-autopilot)',
      nextActionHref: '/paper#paper-autopilot',
      highlights: [
        { label: '전역 1회 / 일손실', value: `${tripleLimits.globalMaxOrder} / ${tripleLimits.globalDailyLoss}` },
        { label: '자율 실효 1회', value: tripleLimits.autopilotMaxOrder, tone: 'active' },
        { label: '수동 수량 한도', value: tripleLimits.manualMaxQty },
      ],
    },
    {
      layer: 'L3',
      stepNumber: 3,
      title: '매매 실행 두 갈래 길 (자동 vs 수동)',
      subtitle: '길 A(Shadow/자동발주 권장) · 길 B(수동 11게이트) · 소켓 충돌 주의',
      primaryNodeId: socketConflict.conflictActive ? 'pl-realtime-socket' : 'pl-track-a-autopilot',
      uiTerm: 'Shadow 관찰 vs KIS 모의 자동발주 · 수동 11게이트 · socket-manual',
      plainTranslation:
        '평소엔 길 A(Shadow 관전→자동발주)를 권장합니다. 수동 체험(길 B)은 시세 조회를 해야 버튼이 열리며, 수동 실시간을 켜면 자동매매 소켓이 차단됩니다.',
      tone: socketConflict.conflictActive
        ? 'alert'
        : armBlocks.length > 0
          ? 'warning'
          : autopilot?.armed
            ? 'active'
            : 'healthy',
      statusBadge: socketConflict.conflictActive
        ? '소켓 충돌!'
        : autopilot?.armed
          ? presentationMode
            ? '가동 중 (비공개)'
            : phaseMeta.label
          : armBlocks.length > 0
            ? `가동 차단 ${formatOntologyCount(armBlocks.length, '건', presentationMode)}`
            : '가동 준비 가능',
      nowSummary: socketConflict.conflictActive
        ? socketConflict.explanation
        : armBlocks.length > 0
          ? `자동 가동 차단 ${formatOntologyCount(armBlocks.length, '건', presentationMode)}: ${armBlocks[0].reason}`
          : `운용 모드: ${tripleLimits.autopilotExecutionModeLabel} · 수동 버튼은 /paper에서 시세 조회 후 해제`,
      nextActionLabel: socketConflict.conflictActive
        ? '실시간 중지(#paper-realtime)'
        : '자율 가동(#paper-autopilot)',
      nextActionHref: socketConflict.conflictActive ? '/paper#paper-realtime' : '/paper#paper-autopilot',
      highlights: [
        { label: '길 A 모드', value: tripleLimits.autopilotExecutionModeLabel, tone: autopilot?.armed ? 'active' : 'healthy' },
        { label: '실시간 소켓', value: socketConflict.ownerLabel, tone: socketConflict.conflictActive ? 'alert' : 'healthy' },
        { label: '길 B 잠금 프리뷰', value: `${manualBlockingGates.length}개 관문(시세 조회 선행)`, tone: 'warning' },
      ],
    },
    {
      layer: 'L4',
      stepNumber: 4,
      title: '체결·원장·보유 잔고 읽기',
      subtitle: '접수 ≠ 체결 · 앱 원장 vs KIS 대조 · 409 취소 경계',
      primaryNodeId: 'pl-ledger-vs-broker',
      uiTerm: '접수(accepted) ≠ 체결(filled) · 앱 원장 vs KIS 당일 · VTS 409',
      plainTranslation:
        '주문이 접수되었다고 바로 산 게 아닙니다. 앱 원장과 KIS 당일 주문을 나란히 대조하고, 일반 모의(VTS)에서는 잔량 취소가 409 미지원이라 KIS 앱에서 취소합니다.',
      tone: unresolvedCount > 0 ? 'alert' : paperOrdersUnqueried ? 'healthy' : 'active',
      statusBadge: paperOrdersUnqueried ? '당일 주문 수동 조회 전' : '원장 대조 가능',
      nowSummary: `${todayOrdersSummaryLabel} · ${ledgerSummaryLabel}`,
      nextActionLabel: '앱 주문 원장(#paper-ledger)',
      nextActionHref: '/paper#paper-ledger',
      highlights: [
        { label: 'KIS 당일 주문', value: todayOrdersSummaryLabel },
        { label: '앱 주문 원장', value: ledgerSummaryLabel },
        {
          label: '잔량 취소 경계',
          value: tripleLimits.cancelProbeEnabled ? '1회 승인 cancelProbe 활성' : '일반 VTS 409 미지원 (KIS 앱 취소)',
          tone: 'locked',
        },
      ],
    },
    {
      layer: 'L5',
      stepNumber: 5,
      title: '안전 정지·비상 복구 대처',
      subtitle: '언제든 즉시 해제 · 5종 자동 정지 · 불명 복구 2단계',
      primaryNodeId: unresolvedCount > 0 ? 'pl-unknown-recovery' : 'pl-auto-halt-5',
      uiTerm: '즉시 해제 · 5종 자동 정지 · executionBuyHalt · 불명 복구 조회',
      plainTranslation:
        '불안하면 언제든 "즉시 해제"를 누르세요. 손실 한도·응답 불명·달력 노후·대조 불일치·인증 만료 시 자동 잠기며, 응답 불명은 2단계 복구 조회로 안전하게 풉니다.',
      tone:
        halted || unresolvedCount > 0 || lossLatchLocked || executionBuyHaltLocked
          ? 'alert'
          : foreignOrderBuyBlocked || protectiveOnlyLatch
            ? 'warning'
            : 'active',
      statusBadge:
        unresolvedCount > 0
          ? `불명 복구 필요 (${formatOntologyCount(unresolvedCount, '건', presentationMode)})`
          : halted || lossLatchLocked || executionBuyHaltLocked
            ? '자동·긴급 정지 활성'
            : '비상 방어 대기 정상',
      nowSummary:
        unresolvedCount > 0
          ? '미확정 주문이 감지되었습니다. 절대 재주문하지 말고 #paper-ledger에서 "불명 복구 조회"를 먼저 누르세요.'
          : activeLatchBadges[0].label,
      nextActionLabel:
        unresolvedCount > 0 ? '불명 복구 조회(#paper-ledger)' : '즉시 해제·상태(#paper-autopilot)',
      nextActionHref: unresolvedCount > 0 ? '/paper#paper-ledger' : '/paper#paper-autopilot',
      highlights: [
        { label: '비상 래치 상태', value: activeLatchBadges[0].label, tone: activeLatchBadges[0].tone },
        { label: '실거래(Plane L)', value: '영구 잠금 (모의 전용)', tone: 'locked' },
      ],
    },
  ];

  return {
    headlineTone,
    headlineBadge,
    headlineNow,
    headlineNextLabel,
    headlineNextHref,
    accountBalanceUnqueried,
    paperOrdersUnqueried,
    accountFreshnessLabel,
    accountFreshnessTone,
    phaseLabel: presentationMode ? '운용 단계 비공개' : phaseMeta.label,
    phaseTone: mapCockpitTone(phaseMeta.tone),
    wsModeLabel: presentationMode ? '소켓 모드 비공개' : wsModeMeta.label,
    wsModeTone: mapCockpitTone(wsModeMeta.tone),
    executionModeLabel: tripleLimits.autopilotExecutionModeLabel,
    socketConflict,
    armBlocks,
    manualBlockingGates,
    tripleLimits,
    haltGuidanceItems,
    activeLatchBadges,
    todayOrdersSummaryLabel,
    ledgerSummaryLabel,
    holdingsSummaryLabel,
    holdingPreviews,
    strategyPreviewLabel,
    steps,
  };
}
