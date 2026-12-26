import { useEffect, useRef, useState } from 'react';
import {
  BufferAttribute,
  BufferGeometry,
  Clock,
  Color,
  DirectionalLight,
  DoubleSide,
  DynamicDrawUsage,
  EdgesGeometry,
  FogExp2,
  Group,
  HemisphereLight,
  InstancedMesh,
  Line,
  LineBasicNodeMaterial,
  MathUtils,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  TubeGeometry,
  Vector2,
  Vector3,
  type Camera,
  type Object3D,
} from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { OntologyCanvasProps } from './canvasTypes';
import { Fallback25DOntologyCanvas } from './Fallback25DOntologyCanvas';
import { ONTOLOGY_DECKS, ONTOLOGY_DECK_MAP, ONTOLOGY_X_AXIS_TICKS } from './graphData';
import { computeExplodedY, computeLinkVisibilityTier, computeNodePosition } from './graphEngine';
import {
  MAX_INSTANCED_MEMBERS,
  TONE_HEX,
  createDeckTrimSegments,
  createLinkRig,
  createSharedSceneResources,
  createStructuralNodeRig,
  disposeStructuralNodeRig,
  ensureActiveConduit,
  type LinkRig,
  type NodeRig,
} from './renderers/sceneBuilders';
import { computeTopologyKey, hasTopologyChanged } from './renderers/topologyKey';
import {
  createDeckGridMaterial,
  createLayerCodeSprite,
  createShockwaveMaterial,
  type DeckGridMaterialHandle,
  type LayerCodeSpriteHandle,
} from './renderers/tslMaterials';
import {
  canCreateWebGLContext,
  initWebGPUPipeline,
  type WebGPUPipelineHandle,
} from './renderers/webgpuPipeline';
import type { OntologyNode, RendererTier } from './types';

const MAX_LINK_BADGES = 7;
const MAX_CALLOUT_PINS = 6;

function detectInitialFallbackNeeded(): boolean {
  if (typeof window === 'undefined') return true;
  if (canCreateWebGLContext()) return false;
  return !('gpu' in navigator);
}

/**
 * Palantir급 v2 3단계 폴백(`WebGPU+TSL → WebGL2+TSL → 2.5D Canvas`) 3D/4D 디지털 트윈 캔버스.
 * - TSL 단일 셰이더 파이프라인 + 통합 RenderPipeline(GTAO + Normal/Depth CAD 외곽선 + 선택적 Bloom)
 * - 하이브리드 라벨: 3D 공간 층 코드(`L1`~`L5`) + Zero-setState DOM `translate3d` 한글 라벨·관계 배지·콜아웃(PM-07)
 * - PM-03 토폴로지 키 안정화: 3초 실시간 폴링만으로 지오메트리 재빌드 0건
 * - PM-13/PM-15: `await renderer.init()` 비동기 가드 + 언마운트 취소/전량 `dispose()` + 2.5D 자동 폴백
 */
export default function ThreeOntologyCanvas(props: OntologyCanvasProps) {
  const [rendererTier, setRendererTier] = useState<RendererTier>(() =>
    detectInitialFallbackNeeded() ? 'fallback-25d' : 'three-webgl2',
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // rAF에서 React setState 없이 직접 DOM transform 투영할 refs
  const nodeLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const deckLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const axisLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const badgeRefs = useRef<Array<HTMLDivElement | null>>([]);
  const calloutRefs = useRef<Array<HTMLDivElement | null>>([]);

  // 엔진 내부 mutable refs (토폴로지 재빌드 vs 호버·텔레메트리 상태 갱신 분리)
  const rebuildTopologyRef = useRef<(() => void) | null>(null);
  const updateVisualsRef = useRef<(() => void) | null>(null);
  const syncSatellitesRef = useRef<((force?: boolean) => void) | null>(null);
  const syncShockwavesRef = useRef<((force?: boolean) => void) | null>(null);
  const updateCameraModeRef = useRef<((mode: 'perspective' | 'orthographic') => void) | null>(null);
  const resetCameraRef = useRef<(() => void) | null>(null);

  const webglFailed = rendererTier === 'fallback-25d';

  useEffect(() => {
    if (webglFailed) {
      propsRef.current.onWebglFallback?.();
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let cleanupEngine: (() => void) | null = null;

    const boot = async () => {
      const width0 = Math.max(200, container.clientWidth || 900);
      const height0 = Math.max(340, container.clientHeight || 580);

      // 씬 + 조명
      const scene = new Scene();
      scene.background = new Color(0x050a15);
      scene.fog = new FogExp2(0x050a15, 0.014);

      const hemiLight = new HemisphereLight(0x93c5fd, 0x0f172a, 0.58);
      const keyLight = new DirectionalLight(0xe0f2fe, 1.38);
      keyLight.position.set(16, 26, 18);
      const rimLight = new DirectionalLight(0x38bdf8, 0.76);
      rimLight.position.set(-18, 12, -16);
      scene.add(hemiLight, keyLight, rimLight);

      // 원근 & 직교 CAD 카메라
      const aspect0 = width0 / height0;
      const perspCam = new PerspectiveCamera(40, aspect0, 0.5, 180);
      perspCam.position.set(21, 17.5, 29);

      const orthoFrustum = 17.5;
      const orthoCam = new OrthographicCamera(
        -orthoFrustum * aspect0,
        orthoFrustum * aspect0,
        orthoFrustum,
        -orthoFrustum,
        0.5,
        160,
      );
      orthoCam.position.copy(perspCam.position);

      let activeCamera: Camera =
        propsRef.current.cameraMode === 'orthographic' ? orthoCam : perspCam;

      const triggerFallback = () => {
        if (!disposed) {
          setRendererTier('fallback-25d');
        }
      };

      const pipeline: WebGPUPipelineHandle | null = await initWebGPUPipeline({
        container,
        scene,
        initialCamera: activeCamera,
        width: width0,
        height: height0,
        isDisposed: () => disposed,
        onFallback: triggerFallback,
      });

      if (!pipeline || disposed) {
        pipeline?.dispose();
        return;
      }

      setRendererTier(prev => (prev === pipeline.tier ? prev : pipeline.tier));

      let partialCleanup: (() => void) | null = null;
      try {
      const renderer = pipeline.renderer;
      const controls = new OrbitControls(activeCamera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.07;
      controls.minDistance = 8;
      controls.maxDistance = 60;
      controls.target.set(0, 0, 0);
      controls.update();

      const sharedRes = createSharedSceneResources();

      // 1. 5층 유리 데크 (TSL 격자 + CAD 테두리 + 3D 공간 층 코드 배지)
      const initialDecks = propsRef.current.decks ?? ONTOLOGY_DECKS;
      const deckGroups = new Map<
        string,
        {
          group: Group;
          gridHandle: DeckGridMaterialHandle;
          trimMat: LineBasicNodeMaterial;
          codeSprite: LayerCodeSpriteHandle | null;
        }
      >();
      const deckEdgeGeos: EdgesGeometry[] = [];

      for (const deck of initialDecks) {
        const grp = new Group();
        grp.position.y = computeExplodedY(deck.id, propsRef.current.explodeFactor);

        const gridHandle = createDeckGridMaterial(deck.accent);
        const plane = new Mesh(sharedRes.deckPlaneGeo, gridHandle.material);
        plane.rotation.x = -Math.PI / 2;
        grp.add(plane);

        const { edgesGeo, trimMat, segments } = createDeckTrimSegments(deck.accent);
        deckEdgeGeos.push(edgesGeo);
        grp.add(segments);

        // 하이브리드 라벨: 3D 공간 영문 층 코드(`L1`~`L5`, 좌측 한글 데크 태그와 비겹침 우전면 배치)
        const codeSprite = createLayerCodeSprite(deck.id, deck.accent);
        if (codeSprite) {
          codeSprite.sprite.position.set(10.65, 0.36, 4.15);
          grp.add(codeSprite.sprite);
        }

        scene.add(grp);
        deckGroups.set(deck.id, { group: grp, gridHandle, trimMat, codeSprite });
      }

      // X축 운영 흐름 레일 (L1 전면, 최대 8개 눈금 풀 재사용)
      const railGroup = new Group();
      const railBarMat = new MeshBasicNodeMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.55,
      });
      const railBar = new Mesh(sharedRes.railBarGeo, railBarMat);
      railBar.rotation.z = Math.PI / 2;
      railBar.position.set(0, 0, 5.0);
      railGroup.add(railBar);

      const tickMat = new MeshBasicNodeMaterial({ color: 0x7dd3fc });
      const railTickMeshes: Mesh[] = [];
      for (let i = 0; i < 8; i += 1) {
        const tm = new Mesh(sharedRes.tickGeo, tickMat);
        tm.visible = false;
        railGroup.add(tm);
        railTickMeshes.push(tm);
      }
      railGroup.position.y = computeExplodedY('L1', propsRef.current.explodeFactor) - 0.14;
      scene.add(railGroup);

      // 2. 구조 노드 리그 + 동형 전략 멤버 InstancedMesh
      const nodeRigs = new Map<string, NodeRig>();
      const pickMeshes: Object3D[] = [];

      const instancedCoreMat = new MeshStandardNodeMaterial({
        color: 0xffffff,
        emissive: 0x1e3a5f,
        emissiveIntensity: 0.48,
        metalness: 0.35,
        roughness: 0.24,
      });
      const instancedFloorMat = new MeshBasicNodeMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.52,
        side: DoubleSide,
      });
      const instancedTetherMat = new MeshBasicNodeMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.38,
      });
      const instancedCoreMesh = new InstancedMesh(
        sharedRes.instancedMemberGeo,
        instancedCoreMat,
        MAX_INSTANCED_MEMBERS,
      );
      const instancedFloorMesh = new InstancedMesh(
        sharedRes.floorRingGeo,
        instancedFloorMat,
        MAX_INSTANCED_MEMBERS,
      );
      const instancedTetherMesh = new InstancedMesh(
        sharedRes.tetherGeo,
        instancedTetherMat,
        MAX_INSTANCED_MEMBERS,
      );
      instancedCoreMesh.count = 0;
      instancedFloorMesh.count = 0;
      instancedTetherMesh.count = 0;
      instancedCoreMesh.frustumCulled = false;
      instancedFloorMesh.frustumCulled = false;
      instancedTetherMesh.frustumCulled = false;
      instancedCoreMesh.instanceMatrix.setUsage(DynamicDrawUsage);
      scene.add(instancedCoreMesh, instancedFloorMesh, instancedTetherMesh);

      const instancedNodes: OntologyNode[] = [];
      const instancedMatrix = new Matrix4();
      const instancedPos = new Vector3();
      const instancedQuat = new Quaternion();
      const instancedFloorQuat = new Quaternion().setFromAxisAngle(
        new Vector3(1, 0, 0),
        -Math.PI / 2,
      );
      const instancedScale = new Vector3(1, 1, 1);
      const instancedColor = new Color();
      const whiteColor = new Color(0xffffff);

      // 3. 정적 Line2 + 지연 생성 TSL 광섬유 튜브 + 3D 위성 + 4D TSL 충격파 그룹
      const backboneGroup = new Group();
      const activeConduitGroup = new Group();
      const satelliteGroup = new Group();
      const shockwaveGroup = new Group();
      scene.add(backboneGroup, activeConduitGroup, satelliteGroup, shockwaveGroup);

      const posMap = new Map<string, Vector3>();
      const linkRigs: LinkRig[] = [];
      const activeLinkMeta: Array<{ relation: string; midpoint: Vector3 }> = [];
      const satelliteOrbitItems: Array<{
        mesh: Mesh;
        line: Line;
        lineGeo: BufferGeometry;
        mat: MeshStandardNodeMaterial;
        lineMat: LineBasicNodeMaterial;
        parentPos: Vector3;
        angle: number;
        radius: number;
        heightOffset: number;
      }> = [];
      const shockwaveHandle = createShockwaveMaterial(0xf87171);
      const shockwaveItems: Array<{ mesh: Mesh }> = [];

      let lastTopologyKey: string | null = null;
      let lastSatelliteSig = '';
      let lastShockwaveSig = '';
      let frameDirty = true;
      let lastSoftwareRenderMs = -1000;
      const markFrameDirty = () => {
        frameDirty = true;
      };

      const clearLinkRigs = () => {
        for (const rig of linkRigs) {
          backboneGroup.remove(rig.line);
          rig.lineGeo.dispose();
          if (rig.conduit) {
            activeConduitGroup.remove(rig.conduit.tubeMesh, rig.conduit.coneMesh);
            rig.conduit.tubeGeo.dispose();
            rig.conduit = null;
          }
        }
        linkRigs.length = 0;
        activeLinkMeta.length = 0;
      };

      const clearSatellites = () => {
        for (const sat of satelliteOrbitItems) {
          satelliteGroup.remove(sat.mesh, sat.line);
          sat.lineGeo.dispose();
          sat.mat.dispose();
          sat.lineMat.dispose();
        }
        satelliteOrbitItems.length = 0;
        lastSatelliteSig = '';
      };

      const clearShockwaves = () => {
        for (const sw of shockwaveItems) {
          shockwaveGroup.remove(sw.mesh);
        }
        shockwaveItems.length = 0;
        lastShockwaveSig = '';
      };

      /**
       * 호버·선택·4D 활성·텔레메트리 갱신 전용 경량 업데이터(PM-03).
       * 지오메트리를 재빌드하지 않고 기존 머티리얼·가시성·유니폼만 갱신한다.
       */
      const updateVisualStates = () => {
        const p = propsRef.current;
        const focusExists =
          p.selectedNodeId !== null || p.hoveredNodeId !== null || p.activeNodeIds.size > 0;

        const selectedNeighbors = new Set<string>();
        if (p.selectedNodeId !== null) {
          for (const l of p.links) {
            if (l.source === p.selectedNodeId) selectedNeighbors.add(l.target);
            else if (l.target === p.selectedNodeId) selectedNeighbors.add(l.source);
          }
        }

        for (const node of p.nodes) {
          const rig = nodeRigs.get(node.id);
          if (!rig) continue;

          const overlay = p.telemetry.nodeOverlays[node.id];
          const toneHex = overlay ? TONE_HEX[overlay.tone] : 0x38bdf8;
          const isSelected = p.selectedNodeId === node.id;
          const isHovered = p.hoveredNodeId === node.id;
          const isActive = p.activeNodeIds.has(node.id);
          const isShielded = p.shieldGateIds.has(node.id) || overlay?.shieldFlare === true;
          const isNeighbor = selectedNeighbors.has(node.id);
          const isHighlighted = isSelected || isHovered || isActive || isNeighbor || isShielded;
          const isDimmed = focusExists && !isHighlighted;

          rig.coreMat.color.setHex(toneHex);
          rig.coreMat.emissive.setHex(toneHex);
          rig.coreMat.emissiveIntensity = isSelected || isActive ? 1.85 : isDimmed ? 0.25 : 0.95;
          rig.tetherMat.color.setHex(toneHex);
          rig.tetherMat.opacity = isDimmed ? 0.12 : 0.55;
          rig.floorRingMat.color.setHex(toneHex);
          rig.floorRingMat.opacity = isDimmed ? 0.14 : 0.65;
          rig.group.scale.setScalar(isSelected ? 1.16 : isHovered ? 1.09 : 1.0);

          if (rig.shieldMesh) {
            rig.shieldMesh.material = isShielded
              ? sharedRes.shieldFlaredHandle.material
              : sharedRes.shieldIdleHandle.material;
          }
        }

        for (let i = 0; i < instancedNodes.length; i += 1) {
          const node = instancedNodes[i];
          const vec = posMap.get(node.id);
          if (!vec) continue;
          const overlay = p.telemetry.nodeOverlays[node.id];
          const toneHex = overlay ? TONE_HEX[overlay.tone] : 0xa78bfa;
          const isSelected = p.selectedNodeId === node.id;
          const isHovered = p.hoveredNodeId === node.id;
          const isActive = p.activeNodeIds.has(node.id);
          const isNeighbor = selectedNeighbors.has(node.id);
          const isHighlighted = isSelected || isHovered || isActive || isNeighbor;
          const isDimmed = focusExists && !isHighlighted;

          const scaleScalar = isSelected
            ? 1.32
            : isHovered
              ? 1.18
              : isActive
                ? 1.14
                : isDimmed
                  ? 0.82
                  : 1.0;
          instancedPos.copy(vec);
          instancedScale.set(scaleScalar, scaleScalar, scaleScalar);
          instancedMatrix.compose(instancedPos, instancedQuat, instancedScale);
          instancedCoreMesh.setMatrixAt(i, instancedMatrix);

          instancedColor.setHex(toneHex);
          if (isDimmed) {
            instancedColor.multiplyScalar(0.32);
          } else if (isSelected || isActive) {
            instancedColor.lerp(whiteColor, 0.28);
          }
          instancedCoreMesh.setColorAt(i, instancedColor);
          instancedFloorMesh.setColorAt(i, instancedColor);
          instancedTetherMesh.setColorAt(i, instancedColor);
        }
        if (instancedNodes.length > 0) {
          instancedCoreMesh.instanceMatrix.needsUpdate = true;
          if (instancedCoreMesh.instanceColor) instancedCoreMesh.instanceColor.needsUpdate = true;
          if (instancedFloorMesh.instanceColor) instancedFloorMesh.instanceColor.needsUpdate = true;
          if (instancedTetherMesh.instanceColor) {
            instancedTetherMesh.instanceColor.needsUpdate = true;
          }
        }

        const focusCtx = {
          selectedNodeId: p.selectedNodeId,
          hoveredNodeId: p.hoveredNodeId,
          activeLinkIds: p.activeLinkIds,
        };
        activeLinkMeta.length = 0;

        for (const rig of linkRigs) {
          const tier = computeLinkVisibilityTier(rig.link, focusCtx);
          if (tier === 'active') {
            rig.line.visible = false;
            const conduit = ensureActiveConduit(
              sharedRes,
              rig,
              activeConduitGroup,
              curve => new TubeGeometry(curve, 18, 0.085, 7, false),
            );
            conduit.tubeMesh.visible = true;
            conduit.coneMesh.visible = true;
            activeLinkMeta.push({ relation: rig.link.relation, midpoint: rig.midpoint });
          } else {
            rig.line.visible = true;
            rig.line.material =
              tier === 'backbone' ? rig.backboneMat : sharedRes.contextLineMat;
            if (rig.conduit) {
              rig.conduit.tubeMesh.visible = false;
              rig.conduit.coneMesh.visible = false;
            }
          }
        }
        markFrameDirty();
      };

      const syncSatellites = (force = false) => {
        const p = propsRef.current;
        const sig =
          p.selectedNodeId && p.satellites.length > 0
            ? `${p.selectedNodeId}@${p.explodeFactor}|${p.satellites
                .map(
                  s => `${s.id}:${s.tone}:${s.orbitAngle}:${s.orbitRadius}:${s.orbitHeightOffset}`,
                )
                .join(',')}`
            : '';
        if (!force && sig === lastSatelliteSig) return;

        clearSatellites();
        lastSatelliteSig = sig;
        if (!p.selectedNodeId || p.satellites.length === 0) return;

        const parentVec = posMap.get(p.selectedNodeId);
        if (!parentVec) return;

        for (const sat of p.satellites) {
          const satHex = TONE_HEX[sat.tone];
          const mat = new MeshStandardNodeMaterial({
            color: satHex,
            emissive: satHex,
            emissiveIntensity: 1.25,
            metalness: 0.3,
            roughness: 0.25,
          });
          const mesh = new Mesh(sharedRes.satNodeGeo, mat);
          const sx = parentVec.x + Math.cos(sat.orbitAngle) * sat.orbitRadius;
          const sy = parentVec.y + sat.orbitHeightOffset;
          const sz = parentVec.z + Math.sin(sat.orbitAngle) * sat.orbitRadius;
          mesh.position.set(sx, sy, sz);

          const lineGeo = new BufferGeometry().setFromPoints([
            parentVec.clone(),
            mesh.position.clone(),
          ]);
          const lineMat = new LineBasicNodeMaterial({
            color: satHex,
            transparent: true,
            opacity: 0.55,
          });
          const line = new Line(lineGeo, lineMat);
          satelliteGroup.add(mesh, line);
          satelliteOrbitItems.push({
            mesh,
            line,
            lineGeo,
            mat,
            lineMat,
            parentPos: parentVec.clone(),
            angle: sat.orbitAngle,
            radius: sat.orbitRadius,
            heightOffset: sat.orbitHeightOffset,
          });
        }
      };

      const syncShockwaves = (force = false) => {
        const p = propsRef.current;
        const sortedIds = [...p.wavefrontNodeIds].sort();
        const sig = sortedIds.length > 0 ? `${p.explodeFactor}|${sortedIds.join(',')}` : '';
        if (!force && sig === lastShockwaveSig) return;

        clearShockwaves();
        lastShockwaveSig = sig;
        for (const wfId of sortedIds) {
          const vec = posMap.get(wfId);
          if (!vec) continue;
          const mesh = new Mesh(sharedRes.shockPlaneGeo, shockwaveHandle.material);
          mesh.rotation.x = -Math.PI / 2;
          mesh.position.set(vec.x, vec.y - 0.1, vec.z);
          shockwaveGroup.add(mesh);
          shockwaveItems.push({ mesh });
        }
        markFrameDirty();
      };

      /**
       * 그래프 토폴로지 시그니처(`computeTopologyKey`)가 실제로 바뀐 경우에만
       * 데크·노드 배치 및 링크 곡선 지오메트리를 재구성한다(PM-03 근본 해소).
       */
      const rebuildTopologyAndLayout = () => {
        const p = propsRef.current;
        const nextKey = computeTopologyKey(
          p.nodes,
          p.links,
          p.decks,
          p.xAxisTicks,
          p.explodeFactor,
        );
        if (!hasTopologyChanged(lastTopologyKey, nextKey)) {
          return;
        }
        lastTopologyKey = nextKey;

        const activeDecks = p.decks ?? ONTOLOGY_DECKS;
        const activeDeckMap = new Map(activeDecks.map(d => [d.id, d]));
        const activeTicks = p.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;

        for (const deck of activeDecks) {
          const entry = deckGroups.get(deck.id);
          if (!entry) continue;
          entry.group.position.y = computeExplodedY(deck.id, p.explodeFactor);
          entry.gridHandle.setAccent(deck.accent);
          entry.trimMat.color.set(deck.accent);
          entry.codeSprite?.updateAccent(deck.id, deck.accent);
        }
        railGroup.position.y = computeExplodedY('L1', p.explodeFactor) - 0.14;
        for (let i = 0; i < railTickMeshes.length; i += 1) {
          const tm = railTickMeshes[i];
          const tick = activeTicks[i];
          if (tick) {
            tm.visible = true;
            tm.position.set(tick.x, 0.05, 5.0);
          } else {
            tm.visible = false;
          }
        }

        const structuralNodes: OntologyNode[] = [];
        instancedNodes.length = 0;
        for (const node of p.nodes) {
          if (node.isInstancedMember) {
            if (instancedNodes.length < MAX_INSTANCED_MEMBERS) {
              instancedNodes.push(node);
            }
          } else {
            structuralNodes.push(node);
          }
        }

        const nextStructuralIds = new Set(structuralNodes.map(n => n.id));
        for (const [id, rig] of [...nodeRigs.entries()]) {
          if (!nextStructuralIds.has(id)) {
            disposeStructuralNodeRig(scene, rig);
            nodeRigs.delete(id);
          }
        }
        pickMeshes.length = 0;
        for (const node of structuralNodes) {
          let rig = nodeRigs.get(node.id);
          const accent =
            activeDeckMap.get(node.layer)?.accent ??
            ONTOLOGY_DECK_MAP.get(node.layer)?.accent ??
            '#38bdf8';
          if (
            !rig ||
            rig.node.role !== node.role ||
            rig.node.isHardGate !== node.isHardGate ||
            rig.node.isLockedPlane !== node.isLockedPlane
          ) {
            if (rig) {
              disposeStructuralNodeRig(scene, rig);
              nodeRigs.delete(node.id);
            }
            rig = createStructuralNodeRig(scene, sharedRes, node, accent);
            nodeRigs.set(node.id, rig);
          } else {
            rig.node = node;
          }
          pickMeshes.push(rig.pickMesh);
        }

        posMap.clear();
        for (const node of structuralNodes) {
          const [nx, ny, nz] = computeNodePosition(node, p.explodeFactor);
          posMap.set(node.id, new Vector3(nx, ny, nz));
          const rig = nodeRigs.get(node.id);
          if (!rig) continue;

          const deckY = computeExplodedY(node.layer, p.explodeFactor);
          const lift = Math.max(0.12, ny - deckY);
          rig.group.position.set(nx, ny, nz);
          rig.tetherMesh.scale.set(1, lift, 1);
          rig.tetherMesh.position.set(nx, deckY + lift * 0.5, nz);
          rig.floorRingMesh.position.set(nx, deckY + 0.03, nz);
        }

        instancedCoreMesh.count = instancedNodes.length;
        instancedFloorMesh.count = instancedNodes.length;
        instancedTetherMesh.count = instancedNodes.length;
        for (let i = 0; i < instancedNodes.length; i += 1) {
          const node = instancedNodes[i];
          const [nx, ny, nz] = computeNodePosition(node, p.explodeFactor);
          posMap.set(node.id, new Vector3(nx, ny, nz));
          const deckY = computeExplodedY(node.layer, p.explodeFactor);
          const lift = Math.max(0.12, ny - deckY);

          instancedPos.set(nx, ny, nz);
          instancedScale.set(1, 1, 1);
          instancedMatrix.compose(instancedPos, instancedQuat, instancedScale);
          instancedCoreMesh.setMatrixAt(i, instancedMatrix);

          instancedPos.set(nx, deckY + 0.03, nz);
          instancedScale.set(0.74, 0.74, 0.74);
          instancedMatrix.compose(instancedPos, instancedFloorQuat, instancedScale);
          instancedFloorMesh.setMatrixAt(i, instancedMatrix);

          instancedPos.set(nx, deckY + lift * 0.5, nz);
          instancedScale.set(0.8, lift, 0.8);
          instancedMatrix.compose(instancedPos, instancedQuat, instancedScale);
          instancedTetherMesh.setMatrixAt(i, instancedMatrix);
        }
        if (instancedNodes.length > 0) {
          instancedCoreMesh.instanceMatrix.needsUpdate = true;
          instancedFloorMesh.instanceMatrix.needsUpdate = true;
          instancedTetherMesh.instanceMatrix.needsUpdate = true;
          instancedCoreMesh.computeBoundingSphere();
        }

        clearLinkRigs();
        for (const link of p.links) {
          const sVec = posMap.get(link.source);
          const tVec = posMap.get(link.target);
          if (!sVec || !tVec) continue;
          const rig = createLinkRig(sharedRes, link, sVec, tVec);
          backboneGroup.add(rig.line);
          linkRigs.push(rig);
        }

        updateVisualStates();
        syncSatellites(true);
        syncShockwaves(true);
        markFrameDirty();
      };

      rebuildTopologyRef.current = rebuildTopologyAndLayout;
      updateVisualsRef.current = updateVisualStates;
      syncSatellitesRef.current = syncSatellites;
      syncShockwavesRef.current = syncShockwaves;
      rebuildTopologyAndLayout();

      const syncOrthoFrustum = (explodeFactor: number, w: number, h: number) => {
        const asp = w / h;
        const dist = activeCamera.position.distanceTo(controls.target);
        const explodeScale = 0.72 + 0.28 * Math.max(1.0, explodeFactor);
        const halfH = Math.max(11, dist * Math.tan(MathUtils.degToRad(24)) * explodeScale);
        orthoCam.left = -halfH * asp;
        orthoCam.right = halfH * asp;
        orthoCam.top = halfH;
        orthoCam.bottom = -halfH;
        orthoCam.updateProjectionMatrix();
      };

      updateCameraModeRef.current = mode => {
        const target = controls.target.clone();
        const pos = activeCamera.position.clone();
        const w = Math.max(200, container.clientWidth || 900);
        const h = Math.max(340, container.clientHeight || 580);
        const asp = w / h;

        if (mode === 'orthographic') {
          orthoCam.position.copy(pos);
          orthoCam.lookAt(target);
          activeCamera = orthoCam;
          syncOrthoFrustum(propsRef.current.explodeFactor, w, h);
        } else {
          perspCam.aspect = asp;
          perspCam.position.copy(pos);
          perspCam.lookAt(target);
          perspCam.updateProjectionMatrix();
          activeCamera = perspCam;
        }
        controls.object = activeCamera;
        pipeline.setCamera(activeCamera);
        controls.update();
        markFrameDirty();
      };

      let cameraLerpTarget: { pos: Vector3; target: Vector3 } | null = null;
      resetCameraRef.current = () => {
        const destPos = new Vector3(21, 17.5, 29);
        const destTarget = new Vector3(0, 0, 0);
        if (propsRef.current.reducedMotion) {
          activeCamera.position.copy(destPos);
          controls.target.copy(destTarget);
          controls.update();
        } else {
          cameraLerpTarget = { pos: destPos, target: destTarget };
        }
        markFrameDirty();
      };

      const onControlsChange = () => {
        markFrameDirty();
      };
      controls.addEventListener('change', onControlsChange);

      // 포인터 Raycasting
      const raycaster = new Raycaster();
      const pointerNdc = new Vector2();
      let pointerDownX = 0;
      let pointerDownY = 0;

      const getHitNodeId = (clientX: number, clientY: number): string | null => {
        const rect = renderer.domElement.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
        pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointerNdc, activeCamera);
        const targets: Object3D[] =
          instancedCoreMesh.count > 0 ? [...pickMeshes, instancedCoreMesh] : pickMeshes;
        const hits = raycaster.intersectObjects(targets, false);
        if (hits.length === 0) return null;
        const first = hits[0];
        if (first.object === instancedCoreMesh && typeof first.instanceId === 'number') {
          return instancedNodes[first.instanceId]?.id ?? null;
        }
        return (first.object.userData.nodeId as string | undefined) ?? null;
      };

      const onPointerDown = (e: PointerEvent) => {
        pointerDownX = e.clientX;
        pointerDownY = e.clientY;
      };
      const onPointerMove = (e: PointerEvent) => {
        const hit = getHitNodeId(e.clientX, e.clientY);
        renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
        if (hit !== propsRef.current.hoveredNodeId) {
          propsRef.current.onHoverNode(hit);
        }
      };
      const onPointerUp = (e: PointerEvent) => {
        const moved = Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY);
        if (moved < 5) {
          const hit = getHitNodeId(e.clientX, e.clientY);
          propsRef.current.onSelectNode(hit);
        }
      };
      renderer.domElement.addEventListener('pointerdown', onPointerDown);
      renderer.domElement.addEventListener('pointermove', onPointerMove);
      renderer.domElement.addEventListener('pointerup', onPointerUp);

      let curW = width0;
      let curH = height0;
      const onResize = () => {
        curW = Math.max(200, container.clientWidth || 800);
        curH = Math.max(320, container.clientHeight || 540);
        const asp = curW / curH;
        perspCam.aspect = asp;
        perspCam.updateProjectionMatrix();
        const curHalfH = orthoCam.top > 0 ? orthoCam.top : orthoFrustum;
        orthoCam.left = -curHalfH * asp;
        orthoCam.right = curHalfH * asp;
        orthoCam.updateProjectionMatrix();
        pipeline.resize(curW, curH);
        markFrameDirty();
      };
      const ro = new ResizeObserver(onResize);
      ro.observe(container);

      // rAF 루프 — 사전 할당 스크래치 벡터만 사용, React setState 0건 (PM-07)
      const projVec = new Vector3();
      const clock = new Clock();
      let rafId = 0;

      const projectToScreen = (worldPos: Vector3): { x: number; y: number; visible: boolean } => {
        projVec.copy(worldPos).project(activeCamera);
        const visible = projVec.z >= -1 && projVec.z <= 1;
        return {
          x: (projVec.x * 0.5 + 0.5) * curW,
          y: (-projVec.y * 0.5 + 0.5) * curH,
          visible,
        };
      };

      const placedBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      const placedNodeBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      const prioritizedNodes: Array<{ node: OntologyNode; priority: number }> = [];

      const animate = (nowMs: number) => {
        if (disposed) return;
        rafId = window.requestAnimationFrame(animate);
        if (document.hidden) return;

        // 소프트웨어 WebGL(SwiftShader 등)에서는 상태/조작 변경 시 즉시 1프레임 갱신하고
        // 유휴 애니메이션은 150ms 주기로 페이싱해 메인 스레드 클릭·DOM 응답성을 보장한다.
        if (pipeline.isSoftwareGpu && !frameDirty && nowMs - lastSoftwareRenderMs < 150) {
          return;
        }
        frameDirty = false;
        lastSoftwareRenderMs = nowMs;

        const p = propsRef.current;
        const dt = Math.min(0.05, clock.getDelta());
        const elapsed = p.reducedMotion ? 0 : clock.elapsedTime;

        if (cameraLerpTarget) {
          const factor = p.reducedMotion ? 1 : Math.min(1, dt * 6);
          activeCamera.position.lerp(cameraLerpTarget.pos, factor);
          controls.target.lerp(cameraLerpTarget.target, factor);
          if (activeCamera.position.distanceTo(cameraLerpTarget.pos) < 0.08) {
            cameraLerpTarget = null;
          }
          frameDirty = true;
        }
        controls.update();

        if (!p.reducedMotion) {
          sharedRes.updatePooledUniforms(elapsed);
          for (const rig of nodeRigs.values()) {
            if (rig.haloMesh) rig.haloMesh.rotation.z += dt * 0.45;
          }
          for (const sat of satelliteOrbitItems) {
            const a = sat.angle + elapsed * 0.32;
            sat.mesh.position.set(
              sat.parentPos.x + Math.cos(a) * sat.radius,
              sat.parentPos.y + sat.heightOffset,
              sat.parentPos.z + Math.sin(a) * sat.radius,
            );
            const posAttr = sat.lineGeo.getAttribute('position') as BufferAttribute;
            posAttr.setXYZ(1, sat.mesh.position.x, sat.mesh.position.y, sat.mesh.position.z);
            posAttr.needsUpdate = true;
          }
          if (shockwaveItems.length > 0) {
            shockwaveHandle.setPhase((elapsed * 0.65) % 1);
          }
        }

        const useHighQualityPost = p.quality === 'high' && !p.reducedMotion && curW >= 768;
        pipeline.render(useHighQualityPost, activeCamera);

        // Zero-setState DOM ref 투영 (한글 라벨·관계 배지·콜아웃)
        const focusExists =
          p.selectedNodeId !== null || p.hoveredNodeId !== null || p.activeNodeIds.size > 0;
        const activeDecks = p.decks ?? ONTOLOGY_DECKS;
        const activeTicks = p.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;

        placedNodeBoxes.length = 0;
        for (const deck of activeDecks) {
          const el = deckLabelRefs.current[deck.id];
          if (!el) continue;
          const y = computeExplodedY(deck.id, p.explodeFactor);
          const sp = projectToScreen(projVec.set(-11.8, y, 4.5));
          if (!sp.visible || sp.x < -60 || sp.x > curW + 60) {
            el.style.opacity = '0';
          } else {
            const dx = Math.round(Math.max(8, sp.x));
            const dy = Math.round(sp.y);
            el.style.opacity = '0.92';
            el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
            placedNodeBoxes.push({ x: dx + 44, y: dy, w: 94, h: 22 });
          }
        }

        const railY = computeExplodedY('L1', p.explodeFactor) - 0.14;
        for (const tick of activeTicks) {
          const el = axisLabelRefs.current[tick.label];
          if (!el) continue;
          const sp = projectToScreen(projVec.set(tick.x, railY, 5.4));
          if (!sp.visible || sp.x < 12 || sp.x > curW - 12 || sp.y < 12 || sp.y > curH - 12) {
            el.style.opacity = '0';
          } else {
            el.style.opacity = '0.82';
            el.style.transform = `translate3d(${Math.round(sp.x)}px, ${Math.round(sp.y)}px, 0)`;
          }
        }

        prioritizedNodes.length = 0;
        for (const node of p.nodes) {
          const priority =
            p.selectedNodeId === node.id || p.hoveredNodeId === node.id
              ? 3
              : p.activeNodeIds.has(node.id) || p.shieldGateIds.has(node.id) || node.isHardGate
                ? 2
                : node.isInstancedMember
                  ? 0
                  : 1;
          prioritizedNodes.push({ node, priority });
        }
        prioritizedNodes.sort((a, b) => b.priority - a.priority);

        for (const { node, priority } of prioritizedNodes) {
          const el = nodeLabelRefs.current[node.id];
          const worldVec = posMap.get(node.id);
          if (!el || !worldVec) continue;
          const sp = projectToScreen(projVec.set(worldVec.x, worldVec.y - 0.72, worldVec.z));
          const isPrimary = priority >= 2;
          if (!sp.visible || sp.x < -30 || sp.x > curW + 30 || sp.y < -20 || sp.y > curH + 20) {
            el.style.opacity = '0';
            continue;
          }
          const collides =
            priority < 3 &&
            placedNodeBoxes.some(b => Math.abs(b.x - sp.x) < 76 && Math.abs(b.y - sp.y) < 19);
          if (collides) {
            el.style.opacity = '0';
          } else {
            placedNodeBoxes.push({ x: sp.x, y: sp.y, w: 76, h: 19 });
            el.style.opacity = focusExists && !isPrimary ? '0.28' : '0.96';
            el.style.transform = `translate3d(${Math.round(sp.x)}px, ${Math.round(sp.y)}px, 0)`;
          }
        }

        placedBoxes.length = 0;
        for (let i = 0; i < MAX_LINK_BADGES; i += 1) {
          const el = badgeRefs.current[i];
          if (!el) continue;
          const meta = activeLinkMeta[i];
          if (!meta) {
            el.style.opacity = '0';
            continue;
          }
          const sp = projectToScreen(meta.midpoint);
          const collides = placedBoxes.some(
            b => Math.abs(b.x - sp.x) < 68 && Math.abs(b.y - sp.y) < 22,
          );
          if (
            !sp.visible ||
            collides ||
            sp.x < 24 ||
            sp.x > curW - 24 ||
            sp.y < 20 ||
            sp.y > curH - 20
          ) {
            el.style.opacity = '0';
          } else {
            placedBoxes.push({ x: sp.x, y: sp.y, w: 68, h: 22 });
            el.textContent = meta.relation;
            el.style.opacity = '0.95';
            el.style.transform = `translate3d(${Math.round(sp.x)}px, ${Math.round(sp.y)}px, 0)`;
          }
        }

        for (let i = 0; i < MAX_CALLOUT_PINS; i += 1) {
          const el = calloutRefs.current[i];
          if (!el) continue;
          const pin = p.callouts[i];
          if (!pin) {
            el.style.opacity = '0';
            continue;
          }
          const worldVec = posMap.get(pin.nodeId);
          if (!worldVec) {
            el.style.opacity = '0';
            continue;
          }
          const sp = projectToScreen(projVec.set(worldVec.x, worldVec.y + 1.35, worldVec.z));
          if (!sp.visible) {
            el.style.opacity = '0';
          } else {
            el.dataset.tone = pin.tone;
            el.textContent = `${pin.badge} ${pin.title}`;
            el.style.opacity = '1';
            el.style.transform = `translate3d(${Math.round(Math.max(70, Math.min(curW - 70, sp.x)))}px, ${Math.round(Math.max(24, Math.min(curH - 24, sp.y)))}px, 0)`;
          }
        }
      };

      rafId = window.requestAnimationFrame(animate);

      cleanupEngine = () => {
        window.cancelAnimationFrame(rafId);
        ro.disconnect();
        controls.removeEventListener('change', onControlsChange);
        renderer.domElement.removeEventListener('pointerdown', onPointerDown);
        renderer.domElement.removeEventListener('pointermove', onPointerMove);
        renderer.domElement.removeEventListener('pointerup', onPointerUp);

        clearLinkRigs();
        clearSatellites();
        clearShockwaves();
        shockwaveHandle.dispose();
        for (const rig of nodeRigs.values()) disposeStructuralNodeRig(scene, rig);
        nodeRigs.clear();
        for (const entry of deckGroups.values()) {
          entry.gridHandle.dispose();
          entry.trimMat.dispose();
          entry.codeSprite?.dispose();
        }
        deckGroups.clear();
        for (const geo of deckEdgeGeos) geo.dispose();

        railBarMat.dispose();
        tickMat.dispose();
        instancedCoreMat.dispose();
        instancedFloorMat.dispose();
        instancedTetherMat.dispose();
        instancedCoreMesh.dispose();
        instancedFloorMesh.dispose();
        instancedTetherMesh.dispose();
        sharedRes.disposeAll();
        controls.dispose();
        pipeline.dispose();

        rebuildTopologyRef.current = null;
        updateVisualsRef.current = null;
        syncSatellitesRef.current = null;
        syncShockwavesRef.current = null;
        updateCameraModeRef.current = null;
        resetCameraRef.current = null;
      };
      partialCleanup = cleanupEngine;
      } catch {
        // m2: 파이프라인 초기화 이후 씬·리소스 조립 예외 시 리소스 정리 + 2.5D 폴백 전환(unhandled rejection 방지)
        if (partialCleanup) {
          partialCleanup();
        } else {
          pipeline.dispose();
        }
        cleanupEngine = null;
        triggerFallback();
      }
    };

    void boot().catch(() => {
      if (!disposed) {
        setRendererTier('fallback-25d');
      }
    });

    return () => {
      disposed = true;
      cleanupEngine?.();
      cleanupEngine = null;
    };
  }, [webglFailed]);

  useEffect(() => {
    rebuildTopologyRef.current?.();
    if (props.cameraMode === 'orthographic') {
      updateCameraModeRef.current?.('orthographic');
    }
  }, [props.nodes, props.links, props.explodeFactor, props.decks, props.xAxisTicks, props.cameraMode]);

  useEffect(() => {
    updateVisualsRef.current?.();
  }, [
    props.selectedNodeId,
    props.hoveredNodeId,
    props.activeNodeIds,
    props.activeLinkIds,
    props.shieldGateIds,
    props.telemetry,
  ]);

  useEffect(() => {
    syncSatellitesRef.current?.(false);
  }, [props.selectedNodeId, props.satellites, props.explodeFactor]);

  useEffect(() => {
    syncShockwavesRef.current?.(false);
  }, [props.wavefrontNodeIds, props.explodeFactor]);

  useEffect(() => {
    updateCameraModeRef.current?.(props.cameraMode);
  }, [props.cameraMode]);

  useEffect(() => {
    if (props.resetToken > 0) {
      resetCameraRef.current?.();
    }
  }, [props.resetToken]);

  if (webglFailed) {
    return <Fallback25DOntologyCanvas {...props} />;
  }

  const renderDecks = props.decks ?? ONTOLOGY_DECKS;
  const renderTicks = props.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;
  const tierLabel =
    rendererTier === 'three-webgpu' ? 'WebGPU + TSL · CAD' : 'WebGL2 + TSL · CAD';

  return (
    <div ref={containerRef} className="ontology-canvas-stage" data-renderer={rendererTier}>
      <div className="ontology-overlay-layer" aria-hidden="true">
        {renderDecks.map(deck => (
          <div
            key={deck.id}
            ref={el => {
              deckLabelRefs.current[deck.id] = el;
            }}
            className="ontology-deck-tag"
            style={{ borderColor: deck.accent, color: deck.accent }}
          >
            {deck.shortLabel}
          </div>
        ))}
        {renderTicks.map(tick => (
          <div
            key={tick.label}
            ref={el => {
              axisLabelRefs.current[tick.label] = el;
            }}
            className="ontology-axis-tag"
          >
            {tick.label}
          </div>
        ))}
        {props.nodes.map(node => (
          <div
            key={node.id}
            ref={el => {
              nodeLabelRefs.current[node.id] = el;
            }}
            className={`ontology-node-tag${props.selectedNodeId === node.id ? ' selected' : ''}${node.isHardGate ? ' gate' : ''}`}
          >
            {node.shortLabel}
          </div>
        ))}
        {Array.from({ length: MAX_LINK_BADGES }, (_, idx) => (
          <div
            key={`badge-${idx}`}
            ref={el => {
              badgeRefs.current[idx] = el;
            }}
            className="ontology-rel-badge"
          />
        ))}
        {Array.from({ length: MAX_CALLOUT_PINS }, (_, idx) => (
          <div
            key={`callout-${idx}`}
            ref={el => {
              calloutRefs.current[idx] = el;
            }}
            className="ontology-callout-pin"
          />
        ))}
      </div>
      <div className="ontology-renderer-pill" data-testid="ontology-renderer-pill" aria-hidden="true">
        {tierLabel} · {props.quality === 'high' && !props.reducedMotion ? '고화질' : '표준'}
      </div>
    </div>
  );
}
