/**
 * `/ontology` 전략 렌즈 공개 진입점(Thin Facade).
 * 기존 모든 public export 시그니처를 100% 보존하며 실제 구현은 `src/ontology/strategy/` 모듈에 위임한다.
 */
export {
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
  type P1CatalogEntry,
  type SignalBookFamilySpec,
} from './strategy/staticCatalog';

export {
  computeMemberCoords,
  evalStatusLabel,
  evaluateRuleCompatibility,
  extractRuleParams,
  formatParamEntries,
  maskUniverseList,
  resolvePortfolioRuleFlowIds,
  resolveSingleRuleFlowIds,
} from './strategy/compatibility';

export {
  buildStrategyTimelineDays,
  computeRecentFiveTradingDays,
  shiftCalendarDay,
  toKstIsoDay,
  type StrategyTimelineBuildInput,
} from './strategy/timeline';

export {
  DEFAULT_STRATEGY_FILTER_STATE,
  filterStrategyNodes,
} from './strategy/filters';

export {
  buildStrategyLensGraph,
  buildStrategyLensGraphIfActive,
  stabilizeStrategyGraph,
  type BuildStrategyLensOptions,
} from './strategy/graphBuilder';

export { computeTopologyKey, hasTopologyChanged } from './renderers/topologyKey';
