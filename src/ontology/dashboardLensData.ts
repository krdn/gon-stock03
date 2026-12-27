/**
 * `/ontology?lens=dashboard` 대시보드 총괄 관제 렌즈 공개 진입점(Thin Facade).
 */
export {
  DASHBOARD_LENS_DECKS,
  DASHBOARD_LENS_LINKS,
  DASHBOARD_LENS_NODES,
  DASHBOARD_LENS_X_AXIS_TICKS,
  DASHBOARD_SCENARIOS,
} from './dashboard/dashboardCatalog';

export {
  KIS_UNQUERIED_LABEL,
  OFFLINE_PENDING_LABEL,
  deriveDashboardLiveDiagnosis,
  resolveDashboardOperationalState,
  resolveDashboardWsModeState,
  sanitizeDashboardText,
  type DashboardOperationalStateInput,
  type ResolvedDashboardOperationalState,
} from './dashboard/dashboardDiagnostics';

export {
  buildDashboardLensGraph,
  buildDashboardLensGraphIfActive,
  buildDashboardScenarioOverlays,
  resolveDashboardCanvasState,
  resolveDashboardScenarioState,
  type BuildDashboardLensOptions,
  type ResolvedDashboardCanvasState,
  type ResolvedDashboardScenarioState,
} from './dashboard/dashboardGraphBuilder';
