import type {
  CameraMode,
  FourDCalloutPin,
  LiveTelemetrySummary,
  OntologyLink,
  OntologyNode,
  OntologySatelliteNode,
  RenderQuality,
} from './types';

export interface OntologyCanvasProps {
  nodes: readonly OntologyNode[];
  links: readonly OntologyLink[];
  telemetry: LiveTelemetrySummary;
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  activeNodeIds: ReadonlySet<string>;
  activeLinkIds: ReadonlySet<string>;
  wavefrontNodeIds: ReadonlySet<string>;
  shieldGateIds: ReadonlySet<string>;
  satellites: readonly OntologySatelliteNode[];
  callouts: readonly FourDCalloutPin[];
  cameraMode: CameraMode;
  explodeFactor: number;
  quality: RenderQuality;
  reducedMotion: boolean;
  resetToken: number;
  onSelectNode: (nodeId: string | null) => void;
  onHoverNode: (nodeId: string | null) => void;
  onWebglFallback?: () => void;
}
