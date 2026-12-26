/**
 * `/ontology?lens=paper` KIS 모의매매 초보자 사용법 렌즈 공개 진입점(Thin Facade).
 */
export {
  PAPER_LENS_DECKS,
  PAPER_LENS_LINKS,
  PAPER_LENS_NODES,
  PAPER_LENS_X_AXIS_TICKS,
  PAPER_SCENARIOS,
} from './paper/paperCatalog';

export { derivePaperLiveDiagnosis } from './paper/paperDiagnostics';

export {
  buildPaperLensGraph,
  buildPaperLensGraphIfActive,
  resolvePaperScenarioState,
  type BuildPaperLensOptions,
} from './paper/paperGraphBuilder';
