/**
 * `/ontology` 5층 3D/4D 읽기 전용 전략 렌즈 그래프 빌더 + 정적 구조 캐시 · 토폴로지 참조 안정화(PM-03).
 * - 100% 프론트엔드 읽기 전용 모듈이며 `server/`·`shared/`·Docker 무변경 경계를 준수한다.
 */
import type { Strategy } from '../../../shared/model';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  type PaperAutopilotVotes,
} from '../../../shared/paper-autopilot';
import {
  PORTFOLIO_CATALOG,
  isPortfolioRule,
  portfolioCodes,
  type PortfolioRule,
} from '../../../shared/portfolio-rules';
import { GUARDRAIL_KINDS } from '../../../shared/quant/types';
import { STRATEGY_CATALOG, type StrategyRule } from '../../../shared/strategy-rules';
import { EASY_BEGINNER_PRESETS } from '../../components/research/easy-strategy-model';
import {
  getSignalEasyMeta,
  translateGuardrailPlain,
  translateRuleOrSignalToThreeLines,
} from '../../components/research/easy-strategy-translator';
import {
  formatOntologyCount,
  formatOntologyEnvironment,
  formatOntologyQty,
  formatOntologyRatio,
  formatOntologySignal,
  formatOntologyWon,
  sanitizeOntologyText,
  type OntologyWorkbenchSlice,
} from '../liveAdapter';
import { computeTopologyKey } from '../renderers/topologyKey';
import type {
  LiveAuxiliaryData,
  LiveHealthTone,
  LiveNodeOverlay,
  OntologyLens,
  OntologyLink,
  OntologyNode,
  StrategyClusterId,
  StrategyClusterMeta,
  StrategyLensGraph,
  StrategyLiveBadge,
  StrategyNodeDetail,
  StrategyParamItem,
  StrategyThroughPath,
} from '../types';
import {
  computeMemberCoords,
  evaluateRuleCompatibility,
  extractRuleParams,
  formatParamEntries,
  maskUniverseList,
  resolvePortfolioRuleFlowIds,
  resolveSingleRuleFlowIds,
} from './compatibility';
import {
  CLUSTER_HUB_COORDS,
  GUARDRAIL_GROUPS,
  MAX_SAVED_USER_STRATEGIES,
  P1_ENSEMBLE_CATALOG,
  SIGNALBOOK_FAMILIES,
  SIGNALBOOK_RULE_TO_FAMILY,
  STRATEGY_BACKBONE_LINKS,
  STRATEGY_LENS_DECKS,
  STRATEGY_LENS_X_AXIS_TICKS,
  STRATEGY_UNAVAILABLE_BADGES,
  type SignalBookFamilySpec,
} from './staticCatalog';
import { buildStrategyTimelineDays, toKstIsoDay } from './timeline';

interface InternalStrategyFlow {
  l1Ids: string[];
  l2Ids: string[];
  clusterHubId: string;
  l4Ids: string[];
  l5Ids: string[];
}

export interface BuildStrategyLensOptions {
  expandedClusters: ReadonlySet<StrategyClusterId>;
  selectedNodeId: string | null;
  presentationMode: boolean;
  anchorDate?: string | null;
}

// 정적 A군 가드레일 번역 문구 캐시 (3초 폴링마다 재생성 방지)
const STATIC_GUARDRAIL_NOTES = Object.freeze({
  stop: GUARDRAIL_GROUPS.stop.map(kind =>
    `${kind}: ${translateGuardrailPlain({ kind, params: {}, provenance: { origin: 'manual_preset' } })}`,
  ),
  risk: GUARDRAIL_GROUPS.risk.map(kind =>
    `${kind}: ${translateGuardrailPlain({ kind, params: {}, provenance: { origin: 'manual_preset' } })}`,
  ),
  market: GUARDRAIL_GROUPS.market.map(kind =>
    `${kind}: ${translateGuardrailPlain({ kind, params: {}, provenance: { origin: 'manual_preset' } })}`,
  ),
});

/**
 * 전략 렌즈가 활성(`lens === 'strategy'`)일 때만 그래프를 빌드하고,
 * 비활성(`lens !== 'strategy'`)일 때는 즉시 `null`을 반환해 시스템 렌즈 폴링 재계산을 방지한다(M1).
 */
export function buildStrategyLensGraphIfActive(
  lens: OntologyLens,
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildStrategyLensOptions,
): StrategyLensGraph | null {
  if (lens !== 'strategy') return null;
  return buildStrategyLensGraph(slice, aux, options);
}

const MAX_INTERNED_LINK_SETS = 16;
const internedLinksCache = new Map<string, OntologyLink[]>();

/**
 * 동일한 링크 토폴로지 시그니처에 대해 `OntologyLink[]` 배열 참조를 순수 결정론적으로 재사용한다(PM-03/m3).
 * React 렌더 중 ref 부수효과 없이 3초 폴링 시 `links` 참조 안정성을 보장한다.
 */
function internStrategyLinks(links: OntologyLink[]): OntologyLink[] {
  const sig = links
    .map(l => `${l.id}|${l.source}>${l.target}|${l.relation}|${l.isBackbone ? 1 : 0}`)
    .join(';');
  const cached = internedLinksCache.get(sig);
  if (cached) return cached;
  if (internedLinksCache.size >= MAX_INTERNED_LINK_SETS) {
    const oldestKey = internedLinksCache.keys().next().value;
    if (oldestKey !== undefined) {
      internedLinksCache.delete(oldestKey);
    }
  }
  internedLinksCache.set(sig, links);
  return links;
}

/**
 * 이전/현재 전략 그래프의 구조적 토폴로지가 동일하면 `links` 참조와 `topologyKey`를 안정화하고,
 * `nodes`는 항상 최신 표시 스냅샷(`parameters`·`liveBadges`·`universeItems`·`compatibility` 등)을 반환한다(M1).
 * 3D 지오메트리 재빌드 방지는 `ThreeOntologyCanvas`의 `computeTopologyKey`가 전담한다(PM-03).
 */
export function stabilizeStrategyGraph(
  prev: StrategyLensGraph | null,
  next: StrategyLensGraph | null,
): StrategyLensGraph | null {
  if (!prev || !next) return next;
  const prevKey =
    prev.topologyKey ??
    computeTopologyKey(prev.nodes, prev.links, prev.decks, prev.xAxisTicks, 1.0);
  const nextKey =
    next.topologyKey ??
    computeTopologyKey(next.nodes, next.links, next.decks, next.xAxisTicks, 1.0);

  if (prevKey !== nextKey) {
    return next;
  }

  return {
    ...next,
    nodes: next.nodes,
    links: prev.links,
    topologyKey: nextKey,
  };
}

/**
 * 전략 렌즈 5층 그래프·오버레이·관통 경로·최근 5거래일 신호 타임라인을 빌드한다.
 */
export function buildStrategyLensGraph(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildStrategyLensOptions,
): StrategyLensGraph {
  const { state, autopilot, connection } = slice;
  const { expandedClusters, selectedNodeId, presentationMode } = options;

  const savedStrategies = state.strategies.slice(0, MAX_SAVED_USER_STRATEGIES);
  const activeSavedStrategies = savedStrategies.filter(s => s.active);
  const instrumentNameByCode = new Map(state.instruments.map(inst => [inst.code, inst.name]));
  const signalBook = autopilot?.signalBook ?? null;
  const effectiveLimits = autopilot?.effectiveLimits ?? null;
  const tradingSettings = aux.tradingSettings;

  // 프레젠테이션 모드 마스킹용 결정론 순번 (`전략 #1 .. #N`)
  let maskedStrategySeq = 0;
  const nextMaskedIdentity = () => {
    maskedStrategySeq += 1;
    return {
      label: `전략 #${maskedStrategySeq}`,
      displayId: `strat-masked-${maskedStrategySeq}`,
    };
  };

  // SignalBook 4계통별 실시간 투표 건수 집계
  const sbFamilyStats: Record<
    SignalBookFamilySpec['id'],
    { positive: number; negative: number; codes: string[] }
  > = {
    trend: { positive: 0, negative: 0, codes: [] },
    squeeze: { positive: 0, negative: 0, codes: [] },
    meanReversion: { positive: 0, negative: 0, codes: [] },
    breakout: { positive: 0, negative: 0, codes: [] },
  };
  if (signalBook) {
    for (const cand of signalBook.candidates) {
      const votes: PaperAutopilotVotes = cand.votes;
      for (const fam of SIGNALBOOK_FAMILIES) {
        const v = votes[fam.id];
        if (v > 0) {
          sbFamilyStats[fam.id].positive += 1;
          sbFamilyStats[fam.id].codes.push(cand.code);
        } else if (v < 0) {
          sbFamilyStats[fam.id].negative += 1;
          sbFamilyStats[fam.id].codes.push(cand.code);
        }
      }
    }
  }
  const activeSbFamiliesCount = SIGNALBOOK_FAMILIES.filter(
    fam => sbFamilyStats[fam.id].positive + sbFamilyStats[fam.id].negative > 0,
  ).length;

  const nodes: OntologyNode[] = [];
  const nodeOverlays: Record<string, LiveNodeOverlay> = {};
  const flowByNodeId = new Map<string, InternalStrategyFlow>();
  const strategyLabelByNodeId = new Map<string, string>();
  const livePulseNodeIds = new Set<string>();

  const registerOverlay = (
    nodeId: string,
    tone: LiveHealthTone,
    statusBadge: string,
    metrics: LiveNodeOverlay['metrics'],
    pulseIntensity = 0.3,
    shieldFlare = false,
  ) => {
    nodeOverlays[nodeId] = { nodeId, tone, statusBadge, pulseIntensity, shieldFlare, metrics };
  };

  // ── L1: 시장데이터 · 유니버스 (6노드) ──
  const userCodes = [...new Set(savedStrategies.map(s => s.code))];
  const subscribedCodes = signalBook?.subscribedCodes ?? autopilot?.session.subscribedCodes ?? [];
  const l1Defs: Array<{
    id: string;
    label: string;
    shortLabel: string;
    x: number;
    z: number;
    summary: string;
    universe: string[];
    fields: string[];
    badge: string;
    tone: LiveHealthTone;
  }> = [
    {
      id: 'sl-l1-single-code',
      label: '단일 종목 시세 (code)',
      shortLabel: '단일 code',
      x: -8.5,
      z: 1.8,
      summary: '저장 전략 및 단일 규칙이 참조하는 종목 코드(`code`) 기반 DEMO 120봉·KIS 확정 일봉·실시간 체결가 입력.',
      universe: userCodes.length > 0 ? userCodes : state.watchlist.slice(0, 4),
      fields: ['code', 'close', 'open/high/low/volume'],
      badge: `등록 ${formatOntologyCount(userCodes.length, '종목', presentationMode)}`,
      tone: userCodes.length > 0 ? 'active' : 'healthy',
    },
    {
      id: 'sl-l1-portfolio-assets',
      label: '다종목 바스켓 (assets)',
      shortLabel: '바스켓 assets',
      x: -4.2,
      z: -2.0,
      summary: '포트폴리오 5종 규칙이 사용하는 위험자산 바스켓(`assets` 2~6종) 및 대피 안전자산(`safeAsset`) 입력.',
      universe: ['assets(2~6종)', 'safeAsset(선택)'],
      fields: ['assets', 'safeAsset', 'rebalanceDays'],
      badge: '포트폴리오 5종',
      tone: 'healthy',
    },
    {
      id: 'sl-l1-universe-codes',
      label: '연구 유니버스 (universe.codes)',
      shortLabel: 'universe.codes',
      x: 0.0,
      z: 2.0,
      summary: 'P1 알파·앙상블 규칙이 소비하는 다종목 저장 일봉 코퍼스(`universe.codes`) 입력(연구 DB 미호출).',
      universe: ['observed_daily 코퍼스', 'ai_alpha_warehouse'],
      fields: ['universe.codes', 'datasetKind'],
      badge: 'P1·앙상블 4종',
      tone: 'healthy',
    },
    {
      id: 'sl-l1-signalbook-pool',
      label: 'SignalBook 장전·구독 풀',
      shortLabel: 'SignalBook 풀',
      x: 4.2,
      z: -1.8,
      summary: '보유·장전 스캔·관심·유동성 후보에서 선정한 Autopilot 감시 종목 풀(최대 18종목 WS 구독).',
      universe: subscribedCodes.length > 0 ? subscribedCodes : ['최대 18종목 구독 풀'],
      fields: ['subscribedCodes', 'heldQty', 'lastClose'],
      badge: `구독 ${formatOntologyRatio(subscribedCodes.length, 18, presentationMode)}`,
      tone: subscribedCodes.length > 0 ? 'active' : 'healthy',
    },
    {
      id: 'sl-l1-ohlcv-close',
      label: '종가 시계열 (close)',
      shortLabel: '종가 close',
      x: 8.2,
      z: 2.0,
      summary: 'DEMO 합성 시세와 KIS 모의 모두에서 항시 제공되는 최소 필수 가격 필드(`close`).',
      universe: ['DEMO 120봉', 'KIS 확정 일봉'],
      fields: ['close'],
      badge: '공통 필수',
      tone: 'active',
    },
    {
      id: 'sl-l1-ohlcv-full',
      label: '시고저·거래량 (OHLV)',
      shortLabel: '시고저·거래량',
      x: 8.2,
      z: -2.0,
      summary: '저장 일봉·확정 일봉 전용 시가·고가·저가·거래량 필드(`open`·`high`·`low`·`volume`). DEMO 종가 전용과 분리.',
      universe: ['저장 일봉', 'KIS 확정 일봉'],
      fields: ['open', 'high', 'low', 'volume'],
      badge: '일봉 전용',
      tone: 'healthy',
    },
  ];

  for (const d of l1Defs) {
    const maskedUni = maskUniverseList(d.universe, presentationMode);
    nodes.push({
      id: d.id,
      label: d.label,
      shortLabel: d.shortLabel,
      layer: 'L1',
      role: 'data-ledger',
      x: d.x,
      z: d.z,
      route: '/data',
      routeLabel: '데이터 상태 열기',
      summary: d.summary,
      strategyDetail: {
        entityKind: 'layer-node',
        displayId: d.id,
        familyLabel: 'L1 시장데이터 · 유니버스',
        isLiveActive: d.tone === 'active',
        environmentBadge: d.badge,
        includedInSignalBook: d.id === 'sl-l1-signalbook-pool',
        liveBadges: [{ label: d.badge, tone: d.tone }],
        parameters: [],
        requiredFields: d.fields,
        indicators: [],
        universeItems: maskedUni,
        compatibility: null,
        threeLines: null,
        studioRoute: '/strategies?tab=operations',
        studioLabel: '전략 스튜디오에서 열기',
        unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
      },
      architectureModules: [
        { id: `${d.id}-m`, label: d.label, modulePath: 'shared/market-data.ts', invariant: '읽기 전용 입력', tone: d.tone },
      ],
    });
    registerOverlay(d.id, d.tone, d.badge, [
      { label: '입력 계층', value: 'L1 시장데이터·유니버스' },
      { label: '제공 필드', value: d.fields.join(', ') },
      { label: '대상 범위', value: maskedUni.slice(0, 4).join(', ') },
    ]);
  }

  // ── L2: 지표 · SignalSpec 필요 필드 (5노드) ──
  const l2Defs: Array<{
    id: string;
    label: string;
    shortLabel: string;
    x: number;
    z: number;
    fields: string[];
    indicators: string[];
    summary: string;
  }> = [
    {
      id: 'sl-l2-trend-ind',
      label: '추세 · 모멘텀 지표군',
      shortLabel: '추세·모멘텀',
      x: -8.0,
      z: 1.5,
      fields: ['close', 'high', 'low'],
      indicators: ['SMA', 'EMA', 'MACD', 'ADX/DMI', 'TS-Mom'],
      summary: '이동평균 교차·MACD·ADX/DMI·시계열 모멘텀에 공통 공급되는 방향성 지표군.',
    },
    {
      id: 'sl-l2-vol-band',
      label: '변동성 · 밴드 · 스퀴즈',
      shortLabel: '변동성·밴드',
      x: -4.0,
      z: -1.6,
      fields: ['open', 'high', 'low', 'close'],
      indicators: ['Bollinger Band', 'Keltner/ATR', 'TTM 모멘텀', 'Noise k', '연변동성'],
      summary: '볼린저·켈트너 채널, ATR 샹들리에, 윌리엄스 노이즈 계수 등 변동성 기반 지표군.',
    },
    {
      id: 'sl-l2-reversion-ind',
      label: '과매도 · 평균회귀 지표군',
      shortLabel: '과매도·회귀',
      x: 0.0,
      z: 1.6,
      fields: ['close', 'high', 'low'],
      indicators: ['RSI(2/14)', 'Bollinger %B', 'Z-Score', 'IBS', '이격도'],
      summary: '단기 급락·과매도 이탈과 평균 회귀를 판정하는 오실레이터·통계 이탈 지표군.',
    },
    {
      id: 'sl-l2-channel-vol',
      label: '채널 · 거래량 지표군',
      shortLabel: '채널·거래량',
      x: 4.0,
      z: -1.6,
      fields: ['high', 'low', 'close', 'volume'],
      indicators: ['Donchian 고저 채널', '20일 신고가', '상대거래량(avgVol20)'],
      summary: '가격 돌파 채널과 거래량 급증·고갈을 판별하는 고저·거래량 결합 지표군.',
    },
    {
      id: 'sl-l2-cross-asset',
      label: '자산간 비교 · 레짐 지표군',
      shortLabel: '자산간·레짐',
      x: 8.0,
      z: 1.5,
      fields: ['assets', 'close', 'high', 'low'],
      indicators: ['상대모멘텀 순위', '로그회귀 R²', '4분면 추세×변동성 레짐'],
      summary: '포트폴리오 5종 자산배분과 앙상블 4분면 레짐 가중에 쓰이는 교차 자산 지표군.',
    },
  ];

  for (const d of l2Defs) {
    nodes.push({
      id: d.id,
      label: d.label,
      shortLabel: d.shortLabel,
      layer: 'L2',
      role: 'backend',
      x: d.x,
      z: d.z,
      route: '/strategies?tab=operations',
      routeLabel: '전략 스튜디오에서 열기',
      summary: d.summary,
      strategyDetail: {
        entityKind: 'layer-node',
        displayId: d.id,
        familyLabel: 'L2 지표 · SignalSpec 필요 필드',
        isLiveActive: true,
        environmentBadge: `지표 ${d.indicators.length}종`,
        includedInSignalBook: d.id !== 'sl-l2-cross-asset',
        liveBadges: [{ label: `지표 ${d.indicators.length}종`, tone: 'healthy' }],
        parameters: [],
        requiredFields: d.fields,
        indicators: d.indicators,
        universeItems: [],
        compatibility: null,
        threeLines: null,
        studioRoute: '/strategies?tab=operations',
        studioLabel: '전략 스튜디오에서 열기',
        unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
      },
      architectureModules: [
        { id: `${d.id}-m`, label: d.label, modulePath: 'shared/quant/indicators.ts', invariant: '결정론 지표 산출', tone: 'healthy' },
      ],
    });
    registerOverlay(d.id, 'healthy', `지표 ${d.indicators.length}종`, [
      { label: '필요 필드', value: d.fields.join(', ') },
      { label: '핵심 지표', value: d.indicators.join(', ') },
    ]);
  }

  // ── L4: 리스크 가드레일 · 환경 호환 (6노드) ──
  const effMaxOrder = effectiveLimits?.maxOrderAmount ?? DEFAULT_PAPER_AUTOPILOT_POLICY.maxOrderAmount;
  const effMaxPos = effectiveLimits?.maxPositionAmount ?? DEFAULT_PAPER_AUTOPILOT_POLICY.maxPositionAmount;
  const effDailyLoss = effectiveLimits?.dailyLossLimit ?? state.risk.dailyLoss;
  const effMaxPositions = effectiveLimits?.maxPositions ?? DEFAULT_PAPER_AUTOPILOT_POLICY.maxPositions;
  const effMinCashPct = effectiveLimits?.minCashReservePct ?? DEFAULT_PAPER_AUTOPILOT_POLICY.minCashReservePct;
  const effLedgerBuyAllowed = effectiveLimits?.ledgerBuyAllowed ?? true;
  const effProtSlots = effectiveLimits?.ledgerProtectiveExitSlotsRemaining ?? 50;
  const anyLimitAlert = state.risk.halted || autopilot?.lossLatch.locked === true || !effLedgerBuyAllowed;

  const l4Defs: Array<{
    id: string;
    label: string;
    shortLabel: string;
    x: number;
    z: number;
    isHardGate?: boolean;
    tone: LiveHealthTone;
    badge: string;
    route: string;
    routeLabel: string;
    summary: string;
    params: StrategyParamItem[];
    guardrailNotes?: readonly string[];
  }> = [
    {
      id: 'sl-l4-compat-demo',
      label: 'DEMO 종가 호환 (assertCloseOnly)',
      shortLabel: 'DEMO 호환',
      x: -8.5,
      z: 1.8,
      tone: 'healthy',
      badge: '종가 전용 검증',
      route: '/strategies?tab=operations',
      routeLabel: '전략 스튜디오에서 열기',
      summary: 'DEMO 환경은 종가만 제공하므로 고저가·거래량·오버레이·다종목 규칙을 사전 차단하는 호환 게이트.',
      params: formatParamEntries(
        [
          ['검증 함수', 'assertCloseOnly'],
          ['허용 필드', 'close 전용'],
          ['호환 단일 규칙', '4종 (MA·RSI2·MACD·%B)'],
        ],
        presentationMode,
      ),
    },
    {
      id: 'sl-l4-compat-realtime',
      label: '실시간·확정일봉 호환 (assertRealtimeRule)',
      shortLabel: '실시간 호환',
      x: -4.8,
      z: -1.8,
      tone: 'healthy',
      badge: 'SMA≤100·일봉 분기',
      route: '/strategies?tab=operations',
      routeLabel: '전략 스튜디오에서 열기',
      summary: '필터 없는 기본 SMA(장기≤100)는 실시간 체결가, 그 외 단일 규칙은 확정 일봉 기반으로 분기하며 변동성 돌파·패리티를 제외합니다.',
      params: formatParamEntries(
        [
          ['검증 함수', 'assertRealtimeRule / isBasicRealtimeSma'],
          ['실시간 SMA 상한', 'slow ≤ 100'],
          ['원천 제외 규칙', 'volatility_breakout · volatilityParity'],
        ],
        presentationMode,
      ),
    },
    {
      id: 'sl-l4-effective-limits',
      label: '전역 실행 한도 (effectiveLimits)',
      shortLabel: 'effectiveLimits',
      x: -1.0,
      z: 1.8,
      isHardGate: true,
      tone: anyLimitAlert ? 'alert' : 'locked',
      badge: anyLimitAlert ? '한도·정지 발동' : 'Hard Gate 정상',
      route: '/risk',
      routeLabel: '리스크 한도 열기',
      summary: '자율 모의매매와 계좌 공통으로 적용되는 1회 주문·종목당·최대 보유·일일 손실·예수금 유보·원장 950건 상한 게이트.',
      params: [
        { label: '1회 최대 주문', value: formatOntologyWon(effMaxOrder, presentationMode) },
        { label: '종목당 최대 금액', value: formatOntologyWon(effMaxPos, presentationMode) },
        { label: '일일 손실 한도', value: formatOntologyWon(effDailyLoss, presentationMode) },
        { label: '최대 보유 종목', value: presentationMode ? '•••' : `${effMaxPositions}종목` },
        { label: '최소 현금 유보', value: presentationMode ? '•••' : `${effMinCashPct}%` },
        { label: '보호매도 예비 슬롯', value: presentationMode ? '•••' : `${effProtSlots}건` },
      ],
    },
    {
      id: 'sl-l4-guardrails-stop',
      label: 'A군 손절·청산 가드레일 (5종)',
      shortLabel: '손절 가드 5종',
      x: 2.8,
      z: -1.8,
      tone: 'healthy',
      badge: '가드레일 5/15',
      route: '/strategies?tab=guardrails',
      routeLabel: '가드레일 탭 열기',
      summary: '고정 손절·ATR 손절·샹들리에 추적손절·보유기간 제한·연속손실 쿨다운 5종 방어 규칙.',
      params: formatParamEntries(
        GUARDRAIL_GROUPS.stop.map((k, idx) => [`규칙 #${idx + 1}`, k]),
        false,
      ),
      guardrailNotes: STATIC_GUARDRAIL_NOTES.stop,
    },
    {
      id: 'sl-l4-guardrails-risk',
      label: 'A군 노출·레짐 가드레일 (5종)',
      shortLabel: '노출 가드 5종',
      x: 6.2,
      z: 1.8,
      tone: 'healthy',
      badge: '가드레일 5/15',
      route: '/strategies?tab=guardrails',
      routeLabel: '가드레일 탭 열기',
      summary: '일일 손실 중단·낙폭 감속·동시 보유 수·종목 비중 상한·목표 변동성 5종 포트폴리오 방어 규칙.',
      params: formatParamEntries(
        GUARDRAIL_GROUPS.risk.map((k, idx) => [`규칙 #${idx + 1}`, k]),
        false,
      ),
      guardrailNotes: STATIC_GUARDRAIL_NOTES.risk,
    },
    {
      id: 'sl-l4-guardrails-market',
      label: 'A군 시장·체결 가드레일 (5종)',
      shortLabel: '시장 가드 5종',
      x: 9.2,
      z: -1.8,
      tone: 'healthy',
      badge: '가드레일 5/15',
      route: '/strategies?tab=guardrails',
      routeLabel: '가드레일 탭 열기',
      summary: '하락 레짐 차단·유동성 상한·갭 급등락 차단·상하한가 근접 차단·일일 매매 횟수 제한 5종 시장 방어 규칙.',
      params: formatParamEntries(
        GUARDRAIL_GROUPS.market.map((k, idx) => [`규칙 #${idx + 1}`, k]),
        false,
      ),
      guardrailNotes: STATIC_GUARDRAIL_NOTES.market,
    },
  ];

  for (const d of l4Defs) {
    nodes.push({
      id: d.id,
      label: d.label,
      shortLabel: d.shortLabel,
      layer: 'L4',
      role: d.isHardGate ? 'hard-gate' : 'backend',
      x: d.x,
      z: d.z,
      isHardGate: d.isHardGate,
      route: d.route,
      routeLabel: d.routeLabel,
      summary: d.summary,
      strategyDetail: {
        entityKind: 'layer-node',
        displayId: d.id,
        familyLabel: `L4 리스크 가드레일 · 환경 호환 (총 ${GUARDRAIL_KINDS.length}종)`,
        isLiveActive: d.tone === 'alert' || d.tone === 'active',
        environmentBadge: d.badge,
        includedInSignalBook: d.id === 'sl-l4-effective-limits' || d.id === 'sl-l4-compat-realtime',
        liveBadges: [{ label: d.badge, tone: d.tone }],
        parameters: d.params,
        requiredFields: [],
        indicators: [],
        universeItems: [],
        compatibility: null,
        threeLines: null,
        studioRoute: d.route,
        studioLabel: d.routeLabel,
        guardrailNotes: d.guardrailNotes ? [...d.guardrailNotes] : undefined,
        unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
      },
      architectureModules: [
        { id: `${d.id}-m`, label: d.label, modulePath: 'shared/quant/types.ts', invariant: 'Fail-Closed 리스크 통제', tone: d.tone },
      ],
    });
    registerOverlay(
      d.id,
      d.tone,
      d.badge,
      d.params.map(p => ({ label: p.label, value: p.value })),
      d.isHardGate ? (anyLimitAlert ? 0.95 : 0.45) : 0.3,
      d.isHardGate && anyLimitAlert,
    );
  }

  // ── L5: 주문 · 원장 경로 (4노드 · 표시 전용) ──
  const contractBound = tradingSettings.hasActiveStrategyContract;
  const autopilotArmed = autopilot?.armed === true;
  const autopilotModeLabel = autopilot?.policy.executionMode === 'shadow' ? 'Shadow' : 'live_paper';

  const l5Defs: Array<{
    id: string;
    label: string;
    shortLabel: string;
    x: number;
    z: number;
    isHardGate?: boolean;
    tone: LiveHealthTone;
    badge: string;
    route: string;
    routeLabel: string;
    summary: string;
    metrics: LiveNodeOverlay['metrics'];
  }> = [
    {
      id: 'sl-l5-shadow-backtest',
      label: 'Shadow · 백테스트 경로 (표시 전용)',
      shortLabel: 'Shadow·백테스트',
      x: -7.2,
      z: 1.4,
      tone: aux.aiAlpha.available ? 'active' : 'healthy',
      badge: '실주문 0건 · 표시 전용',
      route: '/backtest',
      routeLabel: '백테스트 열기',
      summary: '저장 일봉 백테스트·AI Alpha Shadow 스코어·무주문 전진검증 경로(실주문 경로와 완전 격리, 표시 전용).',
      metrics: [
        { label: '실행 경계', value: '표시 전용 (실주문 0건)', tone: 'locked' },
        {
          label: 'AI 알파 스코어',
          value: aux.aiAlpha.available
            ? formatOntologyCount(aux.aiAlpha.scoreCount, '종목', presentationMode)
            : '관측 대기',
        },
        {
          label: '전진검증 원장',
          value: aux.forwardPaper.initialized
            ? formatOntologyCount(aux.forwardPaper.observedDays, '일', presentationMode)
            : '미초기화',
        },
      ],
    },
    {
      id: 'sl-l5-demo-sim',
      label: 'DEMO 모의 체결 경로 (표시 전용)',
      shortLabel: 'DEMO 경로',
      x: -2.4,
      z: -1.4,
      tone: !connection.connected && state.orders.length > 0 ? 'active' : 'healthy',
      badge: `DEMO 주문 ${formatOntologyCount(state.orders.length, '건', presentationMode)} · 표시만`,
      route: '/orders',
      routeLabel: '주문 내역 열기',
      summary: '합성 시세 기반 DEMO 전략 평가·가상 체결 원장 경로(온톨로지에서는 읽기·표시 전용).',
      metrics: [
        { label: '실행 경계', value: '표시 전용 (변경 호출 0건)', tone: 'locked' },
        { label: 'DEMO 누적 주문', value: formatOntologyCount(state.orders.length, '건', presentationMode) },
        {
          label: 'DEMO 활성 전략',
          value: formatOntologyCount(
            activeSavedStrategies.filter(s => (s.environment ?? 'demo') === 'demo').length,
            '개',
            presentationMode,
          ),
        },
      ],
    },
    {
      id: 'sl-l5-signalbook-autopilot',
      label: 'SignalBook 자율 경로 (표시 전용)',
      shortLabel: 'SignalBook 경로',
      x: 2.4,
      z: 1.4,
      tone: autopilotArmed ? 'active' : 'healthy',
      badge: presentationMode
        ? '자율 상태 비공개 · 표시만'
        : autopilotArmed
          ? `${autopilotModeLabel} 무장 · 표시만`
          : '비무장 · 표시 전용',
      route: '/paper',
      routeLabel: '모의매매 콘솔 열기',
      summary: 'Autopilot SignalBook 4계통 합산 투표가 KIS VTS 4레인 큐로 전달되는 모의 실행 경로(표시 전용).',
      metrics: [
        {
          label: '자율 상태',
          value: presentationMode
            ? '비공개'
            : autopilotArmed
              ? `무장 (${autopilotModeLabel})`
              : '비무장',
        },
        {
          label: 'SignalBook 후보',
          value: formatOntologyCount(signalBook?.candidates.length ?? 0, '종목', presentationMode),
        },
        {
          label: 'KIS 원장 건수',
          value: aux.ledger.available
            ? formatOntologyCount(aux.ledger.total, '건', presentationMode)
            : '관측 대기',
        },
      ],
    },
    {
      id: 'sl-l5-strategy-contract',
      label: 'strategy_contract 원장 경로 (표시 전용)',
      shortLabel: 'strategy_contract',
      x: 7.2,
      z: -1.4,
      isHardGate: true,
      tone: contractBound ? 'active' : 'locked',
      badge: presentationMode
        ? '계약 상태 비공개 · Plane L 잠금'
        : contractBound
          ? '계약 활성 · Plane L 잠금'
          : '계약 대기 · Plane L 잠금',
      route: '/settings/trading',
      routeLabel: '매매 설정 열기',
      summary: '고정된 전략 매매 계약(`strategy_contract`)과 전용 원장 바인딩 상태 표시(표시 전용 · 실거래 Plane L 영구 잠금).',
      metrics: [
        {
          label: '활성 전략 계약',
          value: presentationMode ? '계약 상태 비공개' : contractBound ? '활성' : '없음',
        },
        {
          label: '초안 저장 여부',
          value: presentationMode ? '비공개' : tradingSettings.hasDraftStrategyPlan ? '초안 있음' : '없음',
        },
        {
          label: '계약 주문 상한',
          value: presentationMode
            ? '••••'
            : contractBound
              ? formatOntologyWon(tradingSettings.activeMaxOrderAmount, false)
              : '미설정',
        },
        { label: '실거래(Plane L)', value: '영구 잠금 (코드 경로 부재)', tone: 'locked' },
      ],
    },
  ];

  for (const d of l5Defs) {
    nodes.push({
      id: d.id,
      label: d.label,
      shortLabel: d.shortLabel,
      layer: 'L5',
      role: d.isHardGate ? 'hard-gate' : 'plane',
      x: d.x,
      z: d.z,
      isHardGate: d.isHardGate,
      route: d.route,
      routeLabel: d.routeLabel,
      summary: d.summary,
      strategyDetail: {
        entityKind: 'layer-node',
        displayId: d.id,
        familyLabel: 'L5 주문 · 원장 경로 (표시 전용)',
        isLiveActive: d.tone === 'active',
        environmentBadge: d.badge,
        includedInSignalBook: d.id === 'sl-l5-signalbook-autopilot',
        liveBadges: [
          { label: d.badge, tone: d.tone },
          { label: '표시 전용 (실행 금지)', tone: 'locked' },
        ],
        parameters: d.metrics.map(m => ({ label: m.label, value: m.value })),
        requiredFields: [],
        indicators: [],
        universeItems: [],
        compatibility: null,
        threeLines: null,
        studioRoute: d.route,
        studioLabel: d.routeLabel,
        unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
      },
      architectureModules: [
        { id: `${d.id}-m`, label: d.label, modulePath: 'server/strategy-contract.ts', invariant: '읽기 전용 표시 · 실거래 영구 잠금', tone: 'locked' },
      ],
    });
    registerOverlay(d.id, d.tone, d.badge, d.metrics, d.tone === 'active' ? 0.72 : 0.35, d.isHardGate === true);
    if (d.tone === 'active') {
      livePulseNodeIds.add(d.id);
    }
  }

  // ── L3: 전략 6계통 클러스터 허브 + 펼침 시 InstancedMesh 멤버 노드 ──
  const singleKinds = Object.keys(STRATEGY_CATALOG) as Array<keyof typeof STRATEGY_CATALOG>;
  const portfolioKinds = Object.keys(PORTFOLIO_CATALOG) as Array<keyof typeof PORTFOLIO_CATALOG>;

  const clusters: StrategyClusterMeta[] = [
    {
      id: 'single',
      hubNodeId: CLUSTER_HUB_COORDS.single.hubId,
      label: '단일 규칙 카탈로그 (11종)',
      shortLabel: '단일 11종',
      memberCount: singleKinds.length,
      activeCount: singleKinds.filter(k => Boolean(SIGNALBOOK_RULE_TO_FAMILY[k])).length,
      description: 'shared/strategy-rules.ts 단일 종목 정적 규칙 11종 (10종 SignalBook 포함 · 변동성 돌파 일봉 전용)',
    },
    {
      id: 'portfolio',
      hubNodeId: CLUSTER_HUB_COORDS.portfolio.hubId,
      label: '포트폴리오 배분 (5종)',
      shortLabel: '포트폴리오 5종',
      memberCount: portfolioKinds.length,
      activeCount: 0,
      description: 'shared/portfolio-rules.ts 다종목 자산배분 5종 (저장 일봉 다종목 백테스트 전용)',
    },
    {
      id: 'p1',
      hubNodeId: CLUSTER_HUB_COORDS.p1.hubId,
      label: 'P1 알파 · 앙상블 (4종)',
      shortLabel: 'P1·앙상블 4종',
      memberCount: P1_ENSEMBLE_CATALOG.length,
      activeCount: 0,
      description: 'shared/quant/types.ts P1 알파 3종 및 가중 투표 앙상블 1종 (연구 스펙 정적 카탈로그)',
    },
    {
      id: 'preset',
      hubNodeId: CLUSTER_HUB_COORDS.preset.hubId,
      label: '초보 추천 프리셋 (5종)',
      shortLabel: '초보 프리셋 5종',
      memberCount: EASY_BEGINNER_PRESETS.length,
      activeCount: EASY_BEGINNER_PRESETS.length,
      description: 'easy-strategy-model.ts 안정형·균형형·적극형 입문 프리셋 5종 (DEMO·KIS 모의 100% 호환)',
    },
    {
      id: 'user',
      hubNodeId: CLUSTER_HUB_COORDS.user.hubId,
      label: presentationMode
        ? '저장 사용자 전략 (••/••)'
        : `저장 사용자 전략 (${savedStrategies.length}/${MAX_SAVED_USER_STRATEGIES})`,
      shortLabel: presentationMode ? '저장 전략 ••' : `저장 전략 ${savedStrategies.length}`,
      memberCount: savedStrategies.length,
      activeCount: activeSavedStrategies.length,
      description: 'state.strategies 저장 전략 최대 30개 (실가동 active·환경·평가 이력 연동)',
    },
    {
      id: 'signalbook',
      hubNodeId: CLUSTER_HUB_COORDS.signalbook.hubId,
      label: 'Autopilot SignalBook (4계통)',
      shortLabel: 'SignalBook 4계통',
      memberCount: SIGNALBOOK_FAMILIES.length,
      activeCount: activeSbFamiliesCount,
      description: '추세·변동성 수축·평균회귀·채널 돌파 4계통 비상관 투표 집계',
    },
  ];

  for (const cluster of clusters) {
    const coord = CLUSTER_HUB_COORDS[cluster.id];
    const expanded = expandedClusters.has(cluster.id);
    const hubTone: LiveHealthTone =
      cluster.id === 'user' && activeSavedStrategies.length > 0
        ? 'active'
        : cluster.id === 'signalbook' && (autopilotArmed || activeSbFamiliesCount > 0)
          ? 'active'
          : 'healthy';
    const isLiveCountCluster = cluster.id === 'user' || cluster.id === 'signalbook';
    const memberCountDisplay =
      presentationMode && cluster.id === 'user' ? '••종' : `${cluster.memberCount}종`;
    const activeCountDisplay =
      presentationMode && isLiveCountCluster ? '••건' : `${cluster.activeCount}건`;
    const statusBadge = `${expanded ? '펼침' : '접힘'} · ${memberCountDisplay}`;

    nodes.push({
      id: cluster.hubNodeId,
      label: cluster.label,
      shortLabel: `${cluster.shortLabel} ${expanded ? '▾' : '▸'}`,
      layer: 'L3',
      role: cluster.id === 'preset' ? 'frontend' : 'ai-quant',
      x: coord.x,
      z: coord.z,
      clusterId: cluster.id,
      isClusterHub: true,
      clusterMemberCount: cluster.memberCount,
      route: cluster.id === 'preset' ? '/strategies-easy' : '/strategies?tab=operations',
      routeLabel: cluster.id === 'preset' ? '쉬운 전략에서 열기' : '전략 스튜디오에서 열기',
      summary: cluster.description,
      strategyDetail: {
        entityKind: 'cluster',
        displayId: cluster.hubNodeId,
        familyLabel: `L3 전략 클러스터 · ${expanded ? '펼침' : '접힘'}`,
        clusterId: cluster.id,
        isLiveActive: hubTone === 'active',
        environmentBadge: statusBadge,
        includedInSignalBook: cluster.id === 'signalbook' || cluster.id === 'single',
        liveBadges: [
          { label: statusBadge, tone: hubTone },
          ...(cluster.id === 'user'
            ? [
                {
                  label: `실가동 ${formatOntologyRatio(activeSavedStrategies.length, savedStrategies.length, presentationMode)}`,
                  tone: (activeSavedStrategies.length > 0 ? 'active' : 'healthy') as LiveHealthTone,
                },
              ]
            : []),
          ...(cluster.id === 'signalbook'
            ? [
                {
                  label: presentationMode
                    ? 'SignalBook 상태 비공개'
                    : autopilotArmed
                      ? 'SignalBook 무장'
                      : 'SignalBook 대기',
                  tone: (autopilotArmed ? 'active' : 'healthy') as LiveHealthTone,
                },
              ]
            : []),
        ],
        parameters: [
          { label: '계통 소속 수', value: memberCountDisplay },
          { label: '펼침 상태', value: expanded ? '펼침 (InstancedMesh)' : '접힘 (클릭 시 펼침)' },
        ],
        requiredFields: [],
        indicators: [],
        universeItems: [],
        compatibility: null,
        threeLines: null,
        studioRoute: cluster.id === 'preset' ? '/strategies-easy' : '/strategies?tab=operations',
        studioLabel: cluster.id === 'preset' ? '쉬운 전략에서 열기' : '전략 스튜디오에서 열기',
        easyRoute: '/strategies-easy',
        easyLabel: '쉬운 전략에서 열기',
        unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
      },
      architectureModules: [
        { id: `${cluster.hubNodeId}-m`, label: cluster.label, modulePath: 'shared/strategy-rules.ts', invariant: '클릭 시 펼침 · 동형 InstancedMesh', tone: hubTone },
      ],
    });
    registerOverlay(
      cluster.hubNodeId,
      hubTone,
      statusBadge,
      [
        { label: '포함 전략', value: memberCountDisplay },
        { label: '실가동/활성', value: activeCountDisplay },
        { label: '표시 상태', value: expanded ? '펼침' : '접힘 (클릭 시 펼침)' },
      ],
      hubTone === 'active' ? 0.72 : 0.35,
    );
    if (hubTone === 'active') {
      livePulseNodeIds.add(cluster.hubNodeId);
    }

    const hubFlow: InternalStrategyFlow = (() => {
      switch (cluster.id) {
        case 'single':
          return {
            l1Ids: ['sl-l1-single-code', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
            l2Ids: ['sl-l2-trend-ind', 'sl-l2-vol-band', 'sl-l2-reversion-ind', 'sl-l2-channel-vol'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-compat-demo', 'sl-l4-compat-realtime', 'sl-l4-guardrails-stop'],
            l5Ids: ['sl-l5-shadow-backtest', 'sl-l5-demo-sim', 'sl-l5-signalbook-autopilot'],
          };
        case 'portfolio':
          return {
            l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
            l2Ids: ['sl-l2-cross-asset', 'sl-l2-trend-ind', 'sl-l2-vol-band'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-guardrails-risk', 'sl-l4-guardrails-market'],
            l5Ids: ['sl-l5-shadow-backtest'],
          };
        case 'p1':
          return {
            l1Ids: ['sl-l1-universe-codes', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
            l2Ids: ['sl-l2-trend-ind', 'sl-l2-reversion-ind', 'sl-l2-cross-asset'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-guardrails-stop', 'sl-l4-guardrails-risk', 'sl-l4-guardrails-market'],
            l5Ids: ['sl-l5-shadow-backtest'],
          };
        case 'preset':
          return {
            l1Ids: ['sl-l1-single-code', 'sl-l1-ohlcv-close'],
            l2Ids: ['sl-l2-trend-ind', 'sl-l2-reversion-ind'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-compat-demo', 'sl-l4-compat-realtime', 'sl-l4-effective-limits'],
            l5Ids: ['sl-l5-demo-sim', 'sl-l5-strategy-contract'],
          };
        case 'user':
          return {
            l1Ids: ['sl-l1-single-code', 'sl-l1-ohlcv-close'],
            l2Ids: ['sl-l2-trend-ind', 'sl-l2-reversion-ind'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-compat-demo', 'sl-l4-compat-realtime', 'sl-l4-effective-limits'],
            l5Ids: ['sl-l5-demo-sim', 'sl-l5-strategy-contract'],
          };
        case 'signalbook':
          return {
            l1Ids: ['sl-l1-signalbook-pool', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
            l2Ids: ['sl-l2-trend-ind', 'sl-l2-vol-band', 'sl-l2-reversion-ind', 'sl-l2-channel-vol'],
            clusterHubId: cluster.hubNodeId,
            l4Ids: ['sl-l4-compat-realtime', 'sl-l4-effective-limits', 'sl-l4-guardrails-stop'],
            l5Ids: ['sl-l5-signalbook-autopilot'],
          };
      }
    })();
    flowByNodeId.set(cluster.hubNodeId, hubFlow);
  }

  const isClusterExpanded = (cid: StrategyClusterId) => expandedClusters.has(cid);

  // 1) 정적 단일 규칙 11종
  singleKinds.forEach((kind, idx) => {
    const masked = nextMaskedIdentity();
    const nodeId = `sl-single-${kind}`;
    const cat = STRATEGY_CATALOG[kind];
    const basicRule = cat.presets.basic;
    const compat = evaluateRuleCompatibility(basicRule);
    const sbFamily = SIGNALBOOK_RULE_TO_FAMILY[kind];
    const flow = resolveSingleRuleFlowIds(kind);
    const label = presentationMode ? masked.label : cat.title;
    strategyLabelByNodeId.set(nodeId, label);

    const l4Ids = [
      ...(compat.closeOnlyOk ? ['sl-l4-compat-demo'] : []),
      ...(compat.realtimeOk ? ['sl-l4-compat-realtime'] : []),
      ...(sbFamily ? ['sl-l4-effective-limits'] : []),
      'sl-l4-guardrails-stop',
    ];
    const l5Ids = [
      'sl-l5-shadow-backtest',
      ...(compat.closeOnlyOk ? ['sl-l5-demo-sim'] : []),
      ...(sbFamily ? ['sl-l5-signalbook-autopilot'] : []),
    ];
    flowByNodeId.set(nodeId, {
      l1Ids: flow.l1Ids,
      l2Ids: flow.l2Ids,
      clusterHubId: CLUSTER_HUB_COORDS.single.hubId,
      l4Ids,
      l5Ids,
    });

    if (!isClusterExpanded('single')) return;
    const pos = computeMemberCoords(CLUSTER_HUB_COORDS.single.x, CLUSTER_HUB_COORDS.single.z, idx, singleKinds.length);
    const threeLines = presentationMode ? null : translateRuleOrSignalToThreeLines(basicRule);
    const liveBadges: StrategyLiveBadge[] = [
      { label: '정적 단일 규칙', tone: 'healthy' },
      ...(sbFamily ? [{ label: 'SignalBook 포함', tone: 'active' as LiveHealthTone }] : [{ label: '일봉 백테스트 전용', tone: 'warning' as LiveHealthTone }]),
      { label: compat.closeOnlyOk ? 'DEMO 호환' : '일봉 전용', tone: compat.closeOnlyOk ? 'healthy' : 'warning' },
    ];
    const detail: StrategyNodeDetail = {
      entityKind: 'catalog-single',
      displayId: presentationMode ? masked.displayId : kind,
      familyLabel: '정적 단일 전략 (11종)',
      clusterId: 'single',
      ruleKind: kind,
      isLiveActive: Boolean(sbFamily && autopilotArmed),
      environmentBadge: sbFamily ? 'SignalBook 포함' : '일봉 백테스트 전용',
      includedInSignalBook: Boolean(sbFamily),
      liveBadges,
      parameters: extractRuleParams(basicRule, 5, 20, presentationMode),
      requiredFields: flow.fields,
      indicators: flow.indicators,
      universeItems: maskUniverseList(['단일 종목(code)'], presentationMode),
      compatibility: compat,
      threeLines,
      studioRoute: '/strategies?tab=operations#strategy-editor',
      studioLabel: '전략 스튜디오에서 열기',
      easyRoute: '/strategies-easy',
      easyLabel: '쉬운 전략에서 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: nodeId,
      label,
      shortLabel: label,
      layer: 'L3',
      role: 'ai-quant',
      x: pos.x,
      z: pos.z,
      clusterId: 'single',
      isInstancedMember: true,
      route: detail.studioRoute,
      routeLabel: detail.studioLabel,
      summary: presentationMode ? '프레젠테이션 모드 — 단일 규칙 상세 비공개' : cat.buyWhen,
      strategyDetail: detail,
      architectureModules: [
        { id: `${nodeId}-m`, label, modulePath: 'shared/strategy-rules.ts', invariant: '정적 단일 규칙 SSOT', tone: 'healthy' },
      ],
    });
    registerOverlay(
      nodeId,
      sbFamily && autopilotArmed ? 'active' : 'healthy',
      sbFamily ? 'SignalBook 포함' : '일봉 전용',
      detail.parameters.slice(0, 4).map(p => ({ label: p.label, value: p.value })),
      sbFamily && autopilotArmed ? 0.65 : 0.3,
    );
  });

  // 2) 정적 포트폴리오 전략 5종
  portfolioKinds.forEach((kind, idx) => {
    const masked = nextMaskedIdentity();
    const nodeId = `sl-portfolio-${kind}`;
    const cat = PORTFOLIO_CATALOG[kind];
    const basicPreset = cat.presets.basic;
    const sampleRule = {
      kind,
      assets: ['069500', '229200'],
      safeAsset: '148070',
      ...basicPreset,
    } as PortfolioRule;
    const compat = evaluateRuleCompatibility(sampleRule);
    const flow = resolvePortfolioRuleFlowIds(kind);
    const label = presentationMode ? masked.label : cat.title;
    strategyLabelByNodeId.set(nodeId, label);

    flowByNodeId.set(nodeId, {
      l1Ids: flow.l1Ids,
      l2Ids: flow.l2Ids,
      clusterHubId: CLUSTER_HUB_COORDS.portfolio.hubId,
      l4Ids: ['sl-l4-guardrails-risk', 'sl-l4-guardrails-market'],
      l5Ids: ['sl-l5-shadow-backtest'],
    });

    if (!isClusterExpanded('portfolio')) return;
    const pos = computeMemberCoords(CLUSTER_HUB_COORDS.portfolio.x, CLUSTER_HUB_COORDS.portfolio.z, idx, portfolioKinds.length);
    const easyMeta = getSignalEasyMeta(kind);
    const threeLines = presentationMode ? null : translateRuleOrSignalToThreeLines(sampleRule);
    const detail: StrategyNodeDetail = {
      entityKind: 'catalog-portfolio',
      displayId: presentationMode ? masked.displayId : kind,
      familyLabel: '정적 포트폴리오 자산배분 (5종)',
      clusterId: 'portfolio',
      ruleKind: kind,
      isLiveActive: false,
      environmentBadge: '다종목 일봉 백테스트 전용',
      includedInSignalBook: false,
      liveBadges: [
        { label: '다종목 배분 5종', tone: 'healthy' },
        { label: '백테스트 전용', tone: 'warning' },
      ],
      parameters: extractRuleParams(sampleRule, 5, 20, presentationMode),
      requiredFields: flow.fields,
      indicators: flow.indicators,
      universeItems: maskUniverseList(portfolioCodes(sampleRule), presentationMode),
      compatibility: compat,
      threeLines,
      studioRoute: '/strategies?tab=operations#strategy-editor',
      studioLabel: '전략 스튜디오에서 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: nodeId,
      label,
      shortLabel: label,
      layer: 'L3',
      role: 'ai-quant',
      x: pos.x,
      z: pos.z,
      clusterId: 'portfolio',
      isInstancedMember: true,
      route: detail.studioRoute,
      routeLabel: detail.studioLabel,
      summary: presentationMode ? '프레젠테이션 모드 — 포트폴리오 규칙 상세 비공개' : easyMeta.oneLiner,
      strategyDetail: detail,
      architectureModules: [
        { id: `${nodeId}-m`, label, modulePath: 'shared/portfolio-rules.ts', invariant: '다종목 자산배분 규칙 SSOT', tone: 'healthy' },
      ],
    });
    registerOverlay(
      nodeId,
      'healthy',
      '다종목 백테스트 전용',
      detail.parameters.slice(0, 4).map(p => ({ label: p.label, value: p.value })),
    );
  });

  // 3) P1 알파 · 앙상블 4종
  P1_ENSEMBLE_CATALOG.forEach((entry, idx) => {
    const masked = nextMaskedIdentity();
    const nodeId = `sl-p1-${entry.kind}`;
    const easyMeta = getSignalEasyMeta(entry.kind);
    const label = presentationMode ? masked.label : entry.title;
    const shortLabel = presentationMode ? masked.label : entry.shortLabel;
    strategyLabelByNodeId.set(nodeId, label);

    const needsFull = entry.fields.some(f => f !== 'close');
    flowByNodeId.set(nodeId, {
      l1Ids: needsFull
        ? ['sl-l1-universe-codes', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full']
        : ['sl-l1-universe-codes', 'sl-l1-ohlcv-close'],
      l2Ids: [...entry.l2Ids],
      clusterHubId: CLUSTER_HUB_COORDS.p1.hubId,
      l4Ids: ['sl-l4-guardrails-stop', 'sl-l4-guardrails-risk', 'sl-l4-guardrails-market'],
      l5Ids: ['sl-l5-shadow-backtest'],
    });

    if (!isClusterExpanded('p1')) return;
    const pos = computeMemberCoords(CLUSTER_HUB_COORDS.p1.x, CLUSTER_HUB_COORDS.p1.z, idx, P1_ENSEMBLE_CATALOG.length);
    const detail: StrategyNodeDetail = {
      entityKind: 'catalog-p1',
      displayId: presentationMode ? masked.displayId : entry.kind,
      familyLabel: 'P1 알파 · 앙상블 (4종)',
      clusterId: 'p1',
      ruleKind: entry.kind,
      isLiveActive: false,
      environmentBadge: '연구 시뮬레이터 전용 (Shadow)',
      includedInSignalBook: false,
      liveBadges: [
        { label: 'P1·앙상블 스펙', tone: 'healthy' },
        { label: '연구 DB 미호출', tone: 'locked' },
      ],
      parameters: extractRuleParams(entry.sample, 5, 20, presentationMode),
      requiredFields: [...entry.fields],
      indicators: [...entry.indicators],
      universeItems: maskUniverseList(['universe.codes (저장 일봉)'], presentationMode),
      compatibility: {
        daily: '지원 (연구 백테스트·WFO)',
        demo: '미지원 (연구 스펙 전용)',
        kisPaper: '미지원 (승격 후 투영 필요)',
        closeOnlyOk: false,
        realtimeOk: false,
      },
      threeLines: presentationMode ? null : translateRuleOrSignalToThreeLines(entry.sample),
      studioRoute: '/strategies?tab=genomes',
      studioLabel: '전략 스튜디오에서 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: nodeId,
      label,
      shortLabel,
      layer: 'L3',
      role: 'ai-quant',
      x: pos.x,
      z: pos.z,
      clusterId: 'p1',
      isInstancedMember: true,
      route: detail.studioRoute,
      routeLabel: detail.studioLabel,
      summary: presentationMode ? '프레젠테이션 모드 — P1 알파 스펙 비공개' : easyMeta.oneLiner,
      strategyDetail: detail,
      architectureModules: [
        { id: `${nodeId}-m`, label, modulePath: 'shared/quant/types.ts', invariant: '정적 P1 SignalSpec 정의', tone: 'healthy' },
      ],
    });
    registerOverlay(
      nodeId,
      'healthy',
      '연구 스펙 (Shadow)',
      detail.parameters.slice(0, 4).map(p => ({ label: p.label, value: p.value })),
    );
  });

  // 4) 초보 추천 프리셋 5종
  EASY_BEGINNER_PRESETS.forEach((preset, idx) => {
    const masked = nextMaskedIdentity();
    const nodeId = `sl-preset-${preset.id}`;
    const compat = evaluateRuleCompatibility(preset.rule, undefined, preset.slow);
    const flow = resolveSingleRuleFlowIds(preset.rule.kind);
    const sbFamily = SIGNALBOOK_RULE_TO_FAMILY[preset.rule.kind];
    const label = presentationMode ? masked.label : preset.name;
    const shortLabel = presentationMode ? masked.label : `${preset.styleLabel} #${idx + 1}`;
    strategyLabelByNodeId.set(nodeId, label);

    flowByNodeId.set(nodeId, {
      l1Ids: flow.l1Ids,
      l2Ids: flow.l2Ids,
      clusterHubId: CLUSTER_HUB_COORDS.preset.hubId,
      l4Ids: ['sl-l4-compat-demo', 'sl-l4-compat-realtime', 'sl-l4-effective-limits'],
      l5Ids: ['sl-l5-demo-sim', 'sl-l5-strategy-contract', ...(sbFamily ? ['sl-l5-signalbook-autopilot'] : [])],
    });

    if (!isClusterExpanded('preset')) return;
    const pos = computeMemberCoords(
      CLUSTER_HUB_COORDS.preset.x,
      CLUSTER_HUB_COORDS.preset.z,
      idx,
      EASY_BEGINNER_PRESETS.length,
    );
    const detail: StrategyNodeDetail = {
      entityKind: 'preset',
      displayId: presentationMode ? masked.displayId : preset.id,
      familyLabel: `초보 추천 프리셋 · ${preset.styleLabel}`,
      clusterId: 'preset',
      ruleKind: preset.rule.kind,
      isLiveActive: false,
      environmentBadge: 'DEMO · KIS 모의 호환',
      includedInSignalBook: Boolean(sbFamily),
      liveBadges: [
        { label: `초보 프리셋 (${preset.styleLabel})`, tone: 'healthy' },
        { label: 'DEMO·KIS 호환', tone: 'active' },
        ...(sbFamily ? [{ label: 'SignalBook 규칙 계열', tone: 'healthy' as LiveHealthTone }] : []),
      ],
      parameters: extractRuleParams(preset.rule, preset.fast, preset.slow, presentationMode),
      requiredFields: flow.fields,
      indicators: flow.indicators,
      universeItems: maskUniverseList(
        [`${preset.preferredInstrumentName} (${preset.preferredCode})`],
        presentationMode,
      ),
      compatibility: compat,
      threeLines: presentationMode ? null : preset.threeLines,
      studioRoute: '/strategies?tab=operations',
      studioLabel: '전략 스튜디오에서 열기',
      easyRoute: '/strategies-easy',
      easyLabel: '쉬운 전략에서 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: nodeId,
      label,
      shortLabel,
      layer: 'L3',
      role: 'frontend',
      x: pos.x,
      z: pos.z,
      clusterId: 'preset',
      isInstancedMember: true,
      route: detail.easyRoute ?? detail.studioRoute,
      routeLabel: detail.easyLabel ?? detail.studioLabel,
      summary: presentationMode ? '프레젠테이션 모드 — 초보 프리셋 상세 비공개' : preset.oneLiner,
      strategyDetail: detail,
      architectureModules: [
        { id: `${nodeId}-m`, label, modulePath: 'src/components/research/easy-strategy-model.ts', invariant: 'DEMO·KIS 100% 저장 가능', tone: 'healthy' },
      ],
    });
    registerOverlay(
      nodeId,
      'healthy',
      `${preset.styleLabel} · 호환`,
      detail.parameters.slice(0, 4).map(p => ({ label: p.label, value: p.value })),
    );
  });

  // 5) 저장 사용자 전략 (state.strategies 최대 30개)
  const userStrategyMaskedMap = new Map<string, { label: string; displayId: string; nodeId: string }>();
  savedStrategies.forEach((strat: Strategy, idx) => {
    const masked = nextMaskedIdentity();
    const nodeId = `sl-user-${idx}`;
    userStrategyMaskedMap.set(strat.id, { ...masked, nodeId });
    const env = strat.environment === 'kis-paper' ? 'kis-paper' : 'demo';
    const envLabel = env === 'kis-paper' ? 'kis-paper' : 'demo';
    const compat = evaluateRuleCompatibility(strat.rule, strat.overlay, strat.slow);
    const ruleKind = strat.rule?.kind ?? 'ma_crossover';
    const sbFamily = !isPortfolioRule(strat.rule) ? SIGNALBOOK_RULE_TO_FAMILY[ruleKind] : undefined;
    const isContractBound =
      tradingSettings.hasActiveStrategyContract && tradingSettings.activeStrategyId === strat.id;

    const flow = isPortfolioRule(strat.rule)
      ? resolvePortfolioRuleFlowIds(strat.rule.kind)
      : resolveSingleRuleFlowIds(ruleKind as StrategyRule['kind']);
    const label = presentationMode ? masked.label : sanitizeOntologyText(strat.name, `사용자 전략 #${idx + 1}`);
    const shortLabel = presentationMode
      ? masked.label
      : label.length > 14
        ? `${label.slice(0, 13)}…`
        : label;
    strategyLabelByNodeId.set(nodeId, label);

    const instName = instrumentNameByCode.get(strat.code);
    const rawUniverse = isPortfolioRule(strat.rule)
      ? portfolioCodes(strat.rule).map(c => {
          const n = instrumentNameByCode.get(c);
          return n ? `${n} (${c})` : c;
        })
      : [instName ? `${instName} (${strat.code})` : strat.code];

    const l4Ids = [
      ...(compat.closeOnlyOk ? ['sl-l4-compat-demo'] : []),
      ...(compat.realtimeOk ? ['sl-l4-compat-realtime'] : []),
      'sl-l4-effective-limits',
      ...(strat.overlay?.chandelier ? ['sl-l4-guardrails-stop'] : []),
      ...(strat.overlay?.volatilityParity ? ['sl-l4-guardrails-risk'] : []),
    ];
    const l5Ids = [
      ...(env === 'demo' ? ['sl-l5-demo-sim'] : ['sl-l5-strategy-contract']),
      ...(sbFamily ? ['sl-l5-signalbook-autopilot'] : []),
    ];
    flowByNodeId.set(nodeId, {
      l1Ids: flow.l1Ids,
      l2Ids: flow.l2Ids,
      clusterHubId: CLUSTER_HUB_COORDS.user.hubId,
      l4Ids,
      l5Ids,
    });

    const hasLiveSignal = strat.active && (strat.lastSignal === 'buy' || strat.lastSignal === 'sell');
    const latestEval = strat.evaluations?.at(-1);
    const hasBlockedEval = latestEval?.status === 'blocked' || latestEval?.status === 'rejected' || latestEval?.status === 'unknown';
    const tone: LiveHealthTone = hasBlockedEval ? 'warning' : strat.active ? 'active' : 'healthy';

    if (strat.active || hasLiveSignal) {
      livePulseNodeIds.add(nodeId);
      livePulseNodeIds.add(CLUSTER_HUB_COORDS.user.hubId);
    }

    if (!isClusterExpanded('user')) return;
    const pos = computeMemberCoords(
      CLUSTER_HUB_COORDS.user.x,
      CLUSTER_HUB_COORDS.user.z,
      idx,
      savedStrategies.length,
    );

    const envCodeDisplay = formatOntologyEnvironment(env, presentationMode, 'code');
    const envKoreanDisplay = formatOntologyEnvironment(env, presentationMode, 'korean');
    const liveBadges: StrategyLiveBadge[] = [
      { label: strat.active ? '실가동 ON' : '대기 OFF', tone: strat.active ? 'active' : 'healthy' },
      {
        label: presentationMode ? '환경 비공개' : `환경 ${envCodeDisplay}`,
        tone: !presentationMode && env === 'kis-paper' ? 'active' : 'healthy',
      },
      ...(sbFamily ? [{ label: 'SignalBook 규칙 계열', tone: 'healthy' as LiveHealthTone }] : []),
      ...(presentationMode
        ? [{ label: '계약 상태 비공개', tone: 'locked' as LiveHealthTone }]
        : isContractBound
          ? [{ label: 'strategy_contract 연결', tone: 'active' as LiveHealthTone }]
          : []),
    ];

    const params: StrategyParamItem[] = [
      ...extractRuleParams(strat.rule, strat.fast, strat.slow, presentationMode, strat.overlay),
      { label: '기준 수량', value: formatOntologyQty(strat.qty, presentationMode) },
      { label: '최근 시그널', value: formatOntologySignal(strat.lastSignal, presentationMode) },
    ];

    const studioRoute = presentationMode
      ? '/strategies?tab=operations'
      : `/strategies?tab=operations&environment=${envLabel}#strategy-${encodeURIComponent(strat.id)}`;
    const easyRoute = presentationMode ? '/strategies-easy' : `/strategies-easy?environment=${envLabel}`;

    const detail: StrategyNodeDetail = {
      entityKind: 'user',
      displayId: presentationMode ? masked.displayId : sanitizeOntologyText(strat.id),
      familyLabel: `저장 사용자 전략 · ${envKoreanDisplay}`,
      clusterId: 'user',
      ruleKind,
      isLiveActive: strat.active,
      environmentBadge: `${strat.active ? '실가동 ON' : '대기 OFF'} · ${envCodeDisplay}`,
      includedInSignalBook: Boolean(sbFamily),
      liveBadges,
      parameters: params,
      requiredFields: flow.fields,
      indicators: flow.indicators,
      universeItems: maskUniverseList(rawUniverse, presentationMode),
      compatibility: compat,
      threeLines: presentationMode
        ? null
        : translateRuleOrSignalToThreeLines(strat.rule, {
            fallbackFast: strat.fast,
            fallbackSlow: strat.slow,
            overlay: strat.overlay,
          }),
      studioRoute,
      studioLabel: '전략 스튜디오에서 열기',
      easyRoute,
      easyLabel: '쉬운 전략에서 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: nodeId,
      label,
      shortLabel,
      layer: 'L3',
      role: 'ai-quant',
      x: pos.x,
      z: pos.z,
      clusterId: 'user',
      isInstancedMember: true,
      route: studioRoute,
      routeLabel: detail.studioLabel,
      summary: presentationMode
        ? '프레젠테이션 모드 — 저장 전략 세부 정보 비공개'
        : `${envKoreanDisplay} 환경 저장 전략 (${strat.active ? '실가동 ON' : '대기 OFF'}, 최근 시그널: ${formatOntologySignal(strat.lastSignal, false)})`,
      strategyDetail: detail,
      architectureModules: [
        { id: `${nodeId}-m`, label, modulePath: 'shared/model.ts', invariant: '저장 사용자 전략 읽기 전용 투영', tone },
      ],
    });
    registerOverlay(
      nodeId,
      tone,
      `${strat.active ? '실가동' : '대기'} · ${envCodeDisplay}`,
      [
        { label: '실가동 상태', value: strat.active ? 'ON' : 'OFF', tone: strat.active ? 'active' : 'healthy' },
        { label: '환경', value: envCodeDisplay },
        { label: '최근 시그널', value: formatOntologySignal(strat.lastSignal, presentationMode) },
        { label: '평가 기록', value: formatOntologyCount(strat.evaluations?.length ?? 0, '건', presentationMode) },
      ],
      hasLiveSignal ? 0.92 : strat.active ? 0.72 : 0.3,
    );
  });

  // 6) Autopilot SignalBook 4계통
  SIGNALBOOK_FAMILIES.forEach((fam, idx) => {
    const masked = nextMaskedIdentity();
    const stats = sbFamilyStats[fam.id];
    const totalVotes = stats.positive + stats.negative;
    const isActive = autopilotArmed || totalVotes > 0;
    const label = presentationMode ? masked.label : fam.label;
    const shortLabel = presentationMode ? masked.label : fam.shortLabel;
    strategyLabelByNodeId.set(fam.nodeId, label);

    flowByNodeId.set(fam.nodeId, {
      l1Ids: ['sl-l1-signalbook-pool', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
      l2Ids: [...fam.l2Ids],
      clusterHubId: CLUSTER_HUB_COORDS.signalbook.hubId,
      l4Ids: ['sl-l4-compat-realtime', 'sl-l4-effective-limits', 'sl-l4-guardrails-stop'],
      l5Ids: ['sl-l5-signalbook-autopilot'],
    });

    if (totalVotes > 0) {
      livePulseNodeIds.add(fam.nodeId);
      livePulseNodeIds.add(CLUSTER_HUB_COORDS.signalbook.hubId);
    }

    if (!isClusterExpanded('signalbook')) return;
    const pos = computeMemberCoords(
      CLUSTER_HUB_COORDS.signalbook.x,
      CLUSTER_HUB_COORDS.signalbook.z,
      idx,
      SIGNALBOOK_FAMILIES.length,
    );
    const ruleTitles = fam.memberKinds.map(k => STRATEGY_CATALOG[k].title);
    const liveBadges: StrategyLiveBadge[] = [
      { label: 'SignalBook 포함', tone: 'active' },
      {
        label: presentationMode
          ? '자율 상태 비공개'
          : autopilotArmed
            ? `자율 무장 (${autopilotModeLabel})`
            : '자율 비무장',
        tone: !presentationMode && autopilotArmed ? 'active' : 'healthy',
      },
      {
        label: presentationMode
          ? '투표 비공개'
          : totalVotes > 0
            ? `투표 +${stats.positive}/-${stats.negative}`
            : '투표 관망',
        tone: !presentationMode && totalVotes > 0 ? 'active' : 'healthy',
      },
    ];
    const detail: StrategyNodeDetail = {
      entityKind: 'signalbook',
      displayId: presentationMode ? masked.displayId : fam.nodeId,
      familyLabel: 'Autopilot SignalBook 4계통',
      clusterId: 'signalbook',
      ruleKind: fam.id,
      isLiveActive: isActive,
      environmentBadge: presentationMode
        ? 'SignalBook · 환경 비공개'
        : `SignalBook 포함 · ${autopilotArmed ? autopilotModeLabel : '대기'}`,
      includedInSignalBook: true,
      liveBadges,
      parameters: formatParamEntries(
        [
          ['구성 규칙', [...ruleTitles, ...(fam.extraSourceLabel ? [fam.extraSourceLabel] : [])].join(', ')],
          ['매수 표(+1)', stats.positive],
          ['매도 표(-1)', stats.negative],
          ['구독 종목 수', `${subscribedCodes.length}/18`],
        ],
        presentationMode,
      ),
      requiredFields: [...fam.requiredFields],
      indicators: [...fam.indicators],
      universeItems: maskUniverseList(
        stats.codes.length > 0 ? stats.codes : subscribedCodes.length > 0 ? subscribedCodes : ['SignalBook 구독 풀'],
        presentationMode,
      ),
      compatibility: {
        daily: '지원 (확정 일봉 장전·장중 평가)',
        demo: '미지원 (KIS 모의/Shadow 자율 전용)',
        kisPaper: presentationMode ? '지원 (모드 비공개)' : `지원 (${autopilotModeLabel})`,
        closeOnlyOk: false,
        realtimeOk: true,
      },
      threeLines: presentationMode
        ? null
        : {
            coreIdea: fam.summary,
            buyCondition: `${ruleTitles.join(', ')} 기본 규칙 합의가 양수(+1)일 때 매수 표를 냅니다.`,
            sellAndSafety: '합의가 음수(-1)이면 매도 표를 내며 effectiveLimits·손실래치 게이트를 거칩니다.',
            caution: '임시 수집(after_market_provisional) 일봉 종목은 신규 진입이 자동 보류됩니다.',
          },
      studioRoute: '/strategies?tab=operations',
      studioLabel: '전략 스튜디오에서 열기',
      easyRoute: '/paper',
      easyLabel: '모의매매 콘솔 열기',
      unavailableCapabilities: STRATEGY_UNAVAILABLE_BADGES,
    };

    nodes.push({
      id: fam.nodeId,
      label,
      shortLabel,
      layer: 'L3',
      role: 'ai-quant',
      x: pos.x,
      z: pos.z,
      clusterId: 'signalbook',
      isInstancedMember: true,
      route: '/paper',
      routeLabel: detail.studioLabel,
      summary: presentationMode ? '프레젠테이션 모드 — SignalBook 투표 세부 비공개' : fam.summary,
      strategyDetail: detail,
      architectureModules: [
        { id: `${fam.nodeId}-m`, label, modulePath: 'server/autopilot/signal-book.ts', invariant: '4계통 비상관 투표 집계', tone: isActive ? 'active' : 'healthy' },
      ],
    });
    registerOverlay(
      fam.nodeId,
      totalVotes > 0 ? 'active' : 'healthy',
      presentationMode
        ? 'SignalBook (비공개)'
        : totalVotes > 0
          ? `표 +${stats.positive}/-${stats.negative}`
          : 'SignalBook 대기',
      [
        { label: '구성 규칙 수', value: `${fam.memberKinds.length}종` },
        { label: '매수/매도 표', value: presentationMode ? '•• / ••' : `+${stats.positive} / -${stats.negative}` },
        { label: '자율 모드', value: presentationMode ? '비공개' : autopilotModeLabel },
      ],
      totalVotes > 0 ? 0.88 : 0.35,
    );
  });

  // ── 링크 구성: 정적 척추 22개 + 선택 전략 전용 관통 링크만 동적 생성 ──
  const links: OntologyLink[] = [...STRATEGY_BACKBONE_LINKS];
  const nodeIdSet = new Set(nodes.map(n => n.id));
  const selectedThroughPath: StrategyThroughPath = { nodeIds: [], linkIds: [], callouts: [] };

  const addThroughEdge = (
    id: string,
    source: string,
    target: string,
    relation: OntologyLink['relation'],
    summary: string,
  ) => {
    if (!nodeIdSet.has(source) || !nodeIdSet.has(target)) return;
    const existing = links.find(l => l.source === source && l.target === target);
    if (existing) {
      if (!selectedThroughPath.linkIds.includes(existing.id)) {
        selectedThroughPath.linkIds.push(existing.id);
      }
      return;
    }
    links.push({ id, source, target, relation, isBackbone: false, summary });
    selectedThroughPath.linkIds.push(id);
  };

  if (selectedNodeId && nodeIdSet.has(selectedNodeId)) {
    const flow = flowByNodeId.get(selectedNodeId);
    if (flow) {
      const touched = new Set<string>([selectedNodeId, flow.clusterHubId]);
      for (const l1 of flow.l1Ids) touched.add(l1);
      for (const l2 of flow.l2Ids) touched.add(l2);
      for (const l4 of flow.l4Ids) touched.add(l4);
      for (const l5 of flow.l5Ids) touched.add(l5);

      for (const l1 of flow.l1Ids) {
        for (const l2 of flow.l2Ids) {
          addThroughEdge(`sl-path-${l1}-${l2}`, l1, l2, '데이터 공급', '선택 전략 입력 데이터 공급');
        }
      }
      for (const l2 of flow.l2Ids) {
        addThroughEdge(`sl-path-${l2}-${selectedNodeId}`, l2, selectedNodeId, '지표 산출', '선택 전략 필요 지표 산출');
      }
      if (selectedNodeId !== flow.clusterHubId) {
        addThroughEdge(
          `sl-path-${flow.clusterHubId}-${selectedNodeId}`,
          flow.clusterHubId,
          selectedNodeId,
          '전략 소속',
          '선택 전략 계통 클러스터 소속',
        );
      }
      for (const l4 of flow.l4Ids) {
        addThroughEdge(`sl-path-${selectedNodeId}-${l4}`, selectedNodeId, l4, '환경·한도 검증', '선택 전략 호환성·리스크 검증');
      }
      const primaryL4 = flow.l4Ids[0] ?? 'sl-l4-effective-limits';
      for (const l5 of flow.l5Ids) {
        addThroughEdge(`sl-path-${primaryL4}-${l5}`, primaryL4, l5, '실행 경로(표시)', '선택 전략 주문·원장 경로(표시 전용)');
      }

      selectedThroughPath.nodeIds = [...touched].filter(id => nodeIdSet.has(id));
      const selectedNode = nodes.find(n => n.id === selectedNodeId);
      if (selectedNode) {
        selectedThroughPath.callouts.push({
          id: 'sl-pin-l3',
          nodeId: selectedNode.id,
          badge: 'L3 선택',
          title: selectedNode.shortLabel,
          tone: 'info',
        });
      }
      if (flow.l1Ids[0] && nodeIdSet.has(flow.l1Ids[0])) {
        const l1Node = nodes.find(n => n.id === flow.l1Ids[0])!;
        selectedThroughPath.callouts.push({
          id: 'sl-pin-l1',
          nodeId: l1Node.id,
          badge: 'L1 입력',
          title: l1Node.shortLabel,
          tone: 'info',
        });
      }
      if (flow.l4Ids[0] && nodeIdSet.has(flow.l4Ids[0])) {
        const l4Node = nodes.find(n => n.id === flow.l4Ids[0])!;
        selectedThroughPath.callouts.push({
          id: 'sl-pin-l4',
          nodeId: l4Node.id,
          badge: 'L4 검증',
          title: l4Node.shortLabel,
          tone: l4Node.isHardGate ? 'shield' : 'warning',
        });
      }
      if (flow.l5Ids[0] && nodeIdSet.has(flow.l5Ids[0])) {
        const l5Node = nodes.find(n => n.id === flow.l5Ids[0])!;
        selectedThroughPath.callouts.push({
          id: 'sl-pin-l5',
          nodeId: l5Node.id,
          badge: 'L5 표시',
          title: l5Node.shortLabel,
          tone: 'recovery',
        });
      }
    }
  }

  // ── 최근 5거래일 신호 타임라인 ──
  const anchor = options.anchorDate ?? autopilot?.day ?? toKstIsoDay(state.updatedAt);
  const timelineDays = buildStrategyTimelineDays({
    anchor,
    savedStrategies,
    userStrategyMaskedMap,
    strategyLabelByNodeId,
    sbFamilyStats,
    autopilot,
    nodeIdSet,
    presentationMode,
  });

  const stableLinks = internStrategyLinks(links);
  const topologyKey = computeTopologyKey(
    nodes,
    stableLinks,
    STRATEGY_LENS_DECKS,
    STRATEGY_LENS_X_AXIS_TICKS,
    1.0,
  );

  return {
    decks: STRATEGY_LENS_DECKS,
    xAxisTicks: STRATEGY_LENS_X_AXIS_TICKS,
    nodes,
    links: stableLinks,
    nodeOverlays,
    clusters,
    selectedThroughPath,
    timelineDays,
    livePulseNodeIds: [...livePulseNodeIds].filter(id => nodeIdSet.has(id)),
    topologyKey,
    counts: {
      staticSingle: singleKinds.length,
      staticPortfolio: portfolioKinds.length,
      staticP1Ensemble: P1_ENSEMBLE_CATALOG.length,
      staticTotal: singleKinds.length + portfolioKinds.length + P1_ENSEMBLE_CATALOG.length,
      beginnerPresets: EASY_BEGINNER_PRESETS.length,
      savedUserTotal: state.strategies.length,
      savedUserShown: savedStrategies.length,
      savedUserActive: activeSavedStrategies.length,
      signalBookFamilies: SIGNALBOOK_FAMILIES.length,
      signalBookActiveFamilies: activeSbFamiliesCount,
    },
  };
}
