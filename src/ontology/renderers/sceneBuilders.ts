/**
 * WebGPU+TSL / WebGL2+TSL 공용 3D 씬 조형 빌더 모듈.
 * - 공유 지오메트리 `userData.shared = true` + `Set` 보호(PM-07)
 * - 역할별 복합 3D 조형(단일 구/박스 금지) + Hard Gate 육각 장갑 모놀리스 & TSL 육각 쉴드
 * - WebGPU 호환 `Line2` + `Line2NodeMaterial`(척추/맥락) 및 지연 생성 TSL 광섬유 튜브(활성)
 * - 동형 전략 멤버 전용 `InstancedMesh`(최대 96개, 호버/텔레메트리 시 지오메트리 재빌드 0건)
 */
import {
  BoxGeometry,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  EdgesGeometry,
  Group,
  Line2NodeMaterial,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  OctahedronGeometry,
  PlaneGeometry,
  QuadraticBezierCurve3,
  RingGeometry,
  SphereGeometry,
  TorusGeometry,
  Vector3,
  type Material,
  type Scene,
} from 'three/webgpu';
import { Line2 } from 'three/addons/lines/webgpu/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import type { LiveHealthTone, OntologyLink, OntologyNode } from '../types';
import {
  createFiberTubeMaterial,
  createHexShieldMaterial,
  type FiberTubeMaterialHandle,
  type HexShieldMaterialHandle,
} from './tslMaterials';

export const TONE_HEX: Record<LiveHealthTone, number> = {
  healthy: 0x38bdf8,
  active: 0x34d399,
  warning: 0xfbbf24,
  alert: 0xf87171,
  locked: 0xfb7185,
};

export const RELATION_HEX: Record<string, number> = {
  시그널: 0x38bdf8,
  '리스크 검증': 0x34d399,
  '주문 전송': 0xc084fc,
  '원장 기록': 0xf59e0b,
  '게이트 차단': 0xfb7185,
  격리: 0x94a3b8,
  '복구·대사': 0x2dd4bf,
  '데이터 공급': 0x38bdf8,
  '지표 산출': 0x34d399,
  '전략 소속': 0xc084fc,
  '환경·한도 검증': 0xf59e0b,
  '실행 경로(표시)': 0xfb7185,
};

export const MAX_INSTANCED_MEMBERS = 96;

export interface SharedSceneResources {
  sharedGeometries: Set<BufferGeometry>;
  trackedMaterials: Set<Material>;
  deckPlaneGeo: PlaneGeometry;
  plinthGeo: CylinderGeometry;
  coreSphereGeo: OctahedronGeometry;
  aiRingGeo: TorusGeometry;
  serverBladeGeo: BoxGeometry;
  vaultGeo: CylinderGeometry;
  vaultRingGeo: TorusGeometry;
  frameGeo: BoxGeometry;
  hexMonolithGeo: CylinderGeometry;
  gateRingGeo: TorusGeometry;
  shieldDomeGeo: SphereGeometry;
  planePadGeo: BoxGeometry;
  pylonGeo: BoxGeometry;
  gantryGeo: BoxGeometry;
  tetherGeo: CylinderGeometry;
  floorRingGeo: RingGeometry;
  pickSphereGeo: SphereGeometry;
  coneArrowGeo: ConeGeometry;
  satNodeGeo: OctahedronGeometry;
  instancedMemberGeo: OctahedronGeometry;
  shockPlaneGeo: PlaneGeometry;
  railBarGeo: CylinderGeometry;
  tickGeo: BoxGeometry;
  pickMat: MeshBasicNodeMaterial;
  darkSlateMat: MeshStandardNodeMaterial;
  glassMat: MeshStandardNodeMaterial;
  contextLineMat: Line2NodeMaterial;
  shieldIdleHandle: HexShieldMaterialHandle;
  shieldFlaredHandle: HexShieldMaterialHandle;
  getBackboneLineMat: (colorHex: number) => Line2NodeMaterial;
  getFiberTubeHandle: (colorHex: number) => FiberTubeMaterialHandle;
  getConeMat: (colorHex: number) => MeshBasicNodeMaterial;
  updatePooledUniforms: (elapsedSec: number) => void;
  disposeAll: () => void;
}

/** 공유 지오메트리(`userData.shared = true`)와 공용 NodeMaterial 풀을 생성한다. */
export function createSharedSceneResources(): SharedSceneResources {
  const sharedGeometries = new Set<BufferGeometry>();
  const trackShared = <T extends BufferGeometry>(geo: T): T => {
    geo.userData.shared = true;
    sharedGeometries.add(geo);
    return geo;
  };

  const trackedMaterials = new Set<Material>();
  const trackMat = <T extends Material>(mat: T): T => {
    trackedMaterials.add(mat);
    return mat;
  };

  const deckPlaneGeo = trackShared(new PlaneGeometry(23.2, 9.0));
  const plinthGeo = trackShared(new CylinderGeometry(0.58, 0.68, 0.16, 20));
  const coreSphereGeo = trackShared(new OctahedronGeometry(0.38, 1));
  const aiRingGeo = trackShared(new TorusGeometry(0.62, 0.045, 12, 32));
  const serverBladeGeo = trackShared(new BoxGeometry(0.92, 0.14, 0.64));
  const vaultGeo = trackShared(new CylinderGeometry(0.46, 0.46, 0.72, 18));
  const vaultRingGeo = trackShared(new TorusGeometry(0.54, 0.035, 10, 28));
  const frameGeo = trackShared(new BoxGeometry(0.95, 0.54, 0.08));
  const hexMonolithGeo = trackShared(new CylinderGeometry(0.55, 0.62, 0.9, 6));
  const gateRingGeo = trackShared(new TorusGeometry(0.76, 0.04, 10, 24));
  const shieldDomeGeo = trackShared(new SphereGeometry(1.12, 24, 16));
  const planePadGeo = trackShared(new BoxGeometry(3.2, 0.14, 1.9));
  const pylonGeo = trackShared(new BoxGeometry(0.11, 0.5, 0.11));
  const gantryGeo = trackShared(new BoxGeometry(0.98, 0.68, 0.72));
  const tetherGeo = trackShared(new CylinderGeometry(0.022, 0.022, 1, 8));
  const floorRingGeo = trackShared(new RingGeometry(0.42, 0.56, 24));
  const pickSphereGeo = trackShared(new SphereGeometry(0.92, 10, 10));
  const coneArrowGeo = trackShared(new ConeGeometry(0.16, 0.42, 10));
  const satNodeGeo = trackShared(new OctahedronGeometry(0.22, 0));
  const instancedMemberGeo = trackShared(new OctahedronGeometry(0.31, 1));
  const shockPlaneGeo = trackShared(new PlaneGeometry(3.6, 3.6));
  const railBarGeo = trackShared(new CylinderGeometry(0.04, 0.04, 21.4, 10));
  const tickGeo = trackShared(new BoxGeometry(0.08, 0.24, 0.28));

  const pickMat = trackMat(new MeshBasicNodeMaterial({ visible: false }));
  const darkSlateMat = trackMat(
    new MeshStandardNodeMaterial({
      color: 0x162235,
      metalness: 0.62,
      roughness: 0.34,
    }),
  );
  const glassMat = trackMat(
    new MeshStandardNodeMaterial({
      color: 0x1e293b,
      metalness: 0.35,
      roughness: 0.2,
      transparent: true,
      opacity: 0.74,
    }),
  );

  // 색상별 공유 NodeMaterial 풀 (클릭·렌즈 전환 시 TSL 셰이더 재컴파일 0건 보장)
  const contextLineMat = trackMat(
    new Line2NodeMaterial({
      color: 0x64748b,
      linewidth: 1.0,
      transparent: true,
      opacity: 0.06,
    }),
  );
  const backboneLineMats = new Map<number, Line2NodeMaterial>();
  const fiberTubeHandles = new Map<number, FiberTubeMaterialHandle>();
  const coneMats = new Map<number, MeshBasicNodeMaterial>();

  const shieldIdleHandle = createHexShieldMaterial(0xfb7185);
  shieldIdleHandle.setFlare(0.22);
  const shieldFlaredHandle = createHexShieldMaterial(0xfb7185);
  shieldFlaredHandle.setFlare(1.25);

  const getBackboneLineMat = (colorHex: number): Line2NodeMaterial => {
    let mat = backboneLineMats.get(colorHex);
    if (!mat) {
      mat = trackMat(
        new Line2NodeMaterial({
          color: colorHex,
          linewidth: 2.1,
          transparent: true,
          opacity: 0.54,
        }),
      );
      backboneLineMats.set(colorHex, mat);
    }
    return mat;
  };

  const getFiberTubeHandle = (colorHex: number): FiberTubeMaterialHandle => {
    let handle = fiberTubeHandles.get(colorHex);
    if (!handle) {
      handle = createFiberTubeMaterial(colorHex);
      fiberTubeHandles.set(colorHex, handle);
    }
    return handle;
  };

  const getConeMat = (colorHex: number): MeshBasicNodeMaterial => {
    let mat = coneMats.get(colorHex);
    if (!mat) {
      mat = trackMat(new MeshBasicNodeMaterial({ color: colorHex }));
      coneMats.set(colorHex, mat);
    }
    return mat;
  };

  const updatePooledUniforms = (elapsedSec: number) => {
    shieldIdleHandle.setTime(elapsedSec);
    shieldFlaredHandle.setTime(elapsedSec);
    for (const handle of fiberTubeHandles.values()) {
      handle.setTime(elapsedSec);
    }
  };

  return {
    sharedGeometries,
    trackedMaterials,
    deckPlaneGeo,
    plinthGeo,
    coreSphereGeo,
    aiRingGeo,
    serverBladeGeo,
    vaultGeo,
    vaultRingGeo,
    frameGeo,
    hexMonolithGeo,
    gateRingGeo,
    shieldDomeGeo,
    planePadGeo,
    pylonGeo,
    gantryGeo,
    tetherGeo,
    floorRingGeo,
    pickSphereGeo,
    coneArrowGeo,
    satNodeGeo,
    instancedMemberGeo,
    shockPlaneGeo,
    railBarGeo,
    tickGeo,
    pickMat,
    darkSlateMat,
    glassMat,
    contextLineMat,
    shieldIdleHandle,
    shieldFlaredHandle,
    getBackboneLineMat,
    getFiberTubeHandle,
    getConeMat,
    updatePooledUniforms,
    disposeAll: () => {
      shieldIdleHandle.dispose();
      shieldFlaredHandle.dispose();
      for (const handle of fiberTubeHandles.values()) handle.dispose();
      fiberTubeHandles.clear();
      backboneLineMats.clear();
      coneMats.clear();
      for (const geo of sharedGeometries) geo.dispose();
      for (const mat of trackedMaterials) mat.dispose();
      sharedGeometries.clear();
      trackedMaterials.clear();
    },
  };
}

export interface NodeRig {
  node: OntologyNode;
  group: Group;
  coreMesh: Mesh;
  coreMat: MeshStandardNodeMaterial;
  padMat?: MeshStandardNodeMaterial;
  haloMesh?: Mesh;
  shieldMesh?: Mesh;
  tetherMesh: Mesh;
  tetherMat: MeshBasicNodeMaterial;
  floorRingMesh: Mesh;
  floorRingMat: MeshBasicNodeMaterial;
  pickMesh: Mesh;
}

/** 역할별 복합 3D 노드 조형을 생성해 씬에 배치한다. */
export function createStructuralNodeRig(
  scene: Scene,
  res: SharedSceneResources,
  node: OntologyNode,
  accentHex: string,
): NodeRig {
  const grp = new Group();
  const deckColor = new Color(accentHex);
  const coreMat = new MeshStandardNodeMaterial({
    color: deckColor,
    emissive: deckColor,
    emissiveIntensity: 0.9,
    metalness: 0.4,
    roughness: 0.25,
  });

  let coreMesh: Mesh;
  let padMat: MeshStandardNodeMaterial | undefined;
  let haloMesh: Mesh | undefined;
  let shieldMesh: Mesh | undefined;

  if (node.isHardGate) {
    const monolith = new Mesh(res.hexMonolithGeo, res.darkSlateMat);
    grp.add(monolith);
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    coreMesh.position.y = 0.05;
    grp.add(coreMesh);
    const r1 = new Mesh(res.gateRingGeo, coreMat);
    r1.rotation.x = Math.PI / 2;
    r1.position.y = 0.28;
    const r2 = new Mesh(res.gateRingGeo, coreMat);
    r2.rotation.x = Math.PI / 2;
    r2.position.y = -0.22;
    grp.add(r1, r2);
    haloMesh = r1;

    shieldMesh = new Mesh(res.shieldDomeGeo, res.shieldIdleHandle.material);
    grp.add(shieldMesh);
  } else if (node.role === 'plane') {
    padMat = new MeshStandardNodeMaterial({
      color: node.isLockedPlane ? 0x4c0519 : 0x0f1f38,
      emissive: node.isLockedPlane ? 0xe11d48 : deckColor,
      emissiveIntensity: node.isLockedPlane ? 0.55 : 0.2,
      metalness: 0.5,
      roughness: 0.3,
      transparent: true,
      opacity: 0.85,
    });
    coreMesh = new Mesh(res.planePadGeo, padMat);
    grp.add(coreMesh);
    const corners: [number, number][] = [
      [-1.45, -0.82],
      [1.45, -0.82],
      [-1.45, 0.82],
      [1.45, 0.82],
    ];
    for (const [cx, cz] of corners) {
      const pylon = new Mesh(res.pylonGeo, coreMat);
      pylon.position.set(cx, 0.25, cz);
      grp.add(pylon);
    }
  } else if (node.role === 'data-ledger') {
    const plinth = new Mesh(res.plinthGeo, res.darkSlateMat);
    plinth.position.y = -0.4;
    const vault = new Mesh(res.vaultGeo, res.glassMat);
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    const ring1 = new Mesh(res.vaultRingGeo, coreMat);
    ring1.rotation.x = Math.PI / 2;
    ring1.position.y = 0.2;
    const ring2 = new Mesh(res.vaultRingGeo, coreMat);
    ring2.rotation.x = Math.PI / 2;
    ring2.position.y = -0.2;
    grp.add(plinth, vault, coreMesh, ring1, ring2);
    haloMesh = ring1;
  } else if (node.role === 'ai-quant') {
    const plinth = new Mesh(res.plinthGeo, res.darkSlateMat);
    plinth.position.y = -0.42;
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    const ringA = new Mesh(res.aiRingGeo, coreMat);
    ringA.rotation.x = 0.9;
    const ringB = new Mesh(res.aiRingGeo, coreMat);
    ringB.rotation.y = 1.1;
    ringB.scale.setScalar(0.84);
    grp.add(plinth, coreMesh, ringA, ringB);
    haloMesh = ringA;
  } else if (node.role === 'frontend') {
    const plinth = new Mesh(res.plinthGeo, res.darkSlateMat);
    plinth.position.y = -0.42;
    const f1 = new Mesh(res.frameGeo, res.glassMat);
    f1.position.set(0, 0.08, 0.14);
    const f2 = new Mesh(res.frameGeo, res.darkSlateMat);
    f2.position.set(0, -0.04, -0.14);
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    coreMesh.scale.setScalar(0.68);
    grp.add(plinth, f1, f2, coreMesh);
  } else if (node.role === 'infra') {
    const gantry = new Mesh(res.gantryGeo, res.darkSlateMat);
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    coreMesh.position.y = 0.42;
    coreMesh.scale.setScalar(0.62);
    grp.add(gantry, coreMesh);
  } else {
    const b1 = new Mesh(res.serverBladeGeo, res.darkSlateMat);
    b1.position.y = -0.24;
    const b2 = new Mesh(res.serverBladeGeo, res.glassMat);
    b2.position.y = 0.02;
    const b3 = new Mesh(res.serverBladeGeo, res.darkSlateMat);
    b3.position.y = 0.28;
    coreMesh = new Mesh(res.coreSphereGeo, coreMat);
    coreMesh.scale.setScalar(0.66);
    grp.add(b1, b2, b3, coreMesh);
  }

  const pickMesh = new Mesh(res.pickSphereGeo, res.pickMat);
  pickMesh.userData.nodeId = node.id;
  grp.add(pickMesh);

  const tetherMat = new MeshBasicNodeMaterial({
    color: deckColor,
    transparent: true,
    opacity: 0.48,
  });
  const tetherMesh = new Mesh(res.tetherGeo, tetherMat);
  const floorRingMat = new MeshBasicNodeMaterial({
    color: deckColor,
    transparent: true,
    opacity: 0.55,
    side: DoubleSide,
  });
  const floorRingMesh = new Mesh(res.floorRingGeo, floorRingMat);
  floorRingMesh.rotation.x = -Math.PI / 2;

  scene.add(grp, tetherMesh, floorRingMesh);
  return {
    node,
    group: grp,
    coreMesh,
    coreMat,
    padMat,
    haloMesh,
    shieldMesh,
    tetherMesh,
    tetherMat,
    floorRingMesh,
    floorRingMat,
    pickMesh,
  };
}

/** 구조 노드 리그의 개별 재질을 해제하고 씬에서 제거한다(공유 지오메트리·공유 쉴드 재질은 보존). */
export function disposeStructuralNodeRig(scene: Scene, rig: NodeRig): void {
  scene.remove(rig.group, rig.tetherMesh, rig.floorRingMesh);
  rig.coreMat.dispose();
  rig.padMat?.dispose();
  rig.tetherMat.dispose();
  rig.floorRingMat.dispose();
}

export interface DynamicConduit {
  tubeMesh: Mesh;
  tubeGeo: BufferGeometry;
  coneMesh: Mesh;
}

export interface LinkRig {
  link: OntologyLink;
  colorHex: number;
  curve: QuadraticBezierCurve3;
  midpoint: Vector3;
  line: Line2;
  lineGeo: LineGeometry;
  backboneMat: Line2NodeMaterial;
  conduit: DynamicConduit | null;
}

/** 데크 외곽 CAD 테두리 라인 세그먼트를 생성한다. */
export function createDeckTrimSegments(accentHex: string): {
  edgesGeo: EdgesGeometry;
  trimMat: LineBasicNodeMaterial;
  segments: LineSegments;
} {
  const tmpBoxGeo = new BoxGeometry(23.2, 0.08, 9.0);
  const edgesGeo = new EdgesGeometry(tmpBoxGeo);
  tmpBoxGeo.dispose();
  const trimMat = new LineBasicNodeMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.52,
  });
  const segments = new LineSegments(edgesGeo, trimMat);
  return { edgesGeo, trimMat, segments };
}

/** 정적 척추/맥락 링크용 WebGPU 호환 Line2 리그를 생성한다(공유 Line2NodeMaterial 풀 재사용). */
export function createLinkRig(
  res: SharedSceneResources,
  link: OntologyLink,
  sVec: Vector3,
  tVec: Vector3,
): LinkRig {
  const mid = new Vector3().addVectors(sVec, tVec).multiplyScalar(0.5);
  mid.y += Math.abs(sVec.y - tVec.y) < 0.5 ? 0.85 : 0.35;
  const curve = new QuadraticBezierCurve3(sVec.clone(), mid, tVec.clone());
  const colorHex = RELATION_HEX[link.relation] ?? 0x38bdf8;
  const pts = curve.getPoints(16);
  const flat: number[] = [];
  for (const pt of pts) flat.push(pt.x, pt.y, pt.z);

  const lineGeo = new LineGeometry();
  lineGeo.setPositions(flat);
  const backboneMat = res.getBackboneLineMat(colorHex);
  const line = new Line2(lineGeo, link.isBackbone ? backboneMat : res.contextLineMat);
  line.computeLineDistances();

  return {
    link,
    colorHex,
    curve,
    midpoint: curve.getPoint(0.5),
    line,
    lineGeo,
    backboneMat,
    conduit: null,
  };
}

const UP_AXIS = new Vector3(0, 1, 0);
const TMP_TANGENT = new Vector3();

/** 활성 링크용 TSL 광섬유 튜브 + 3D 방향 원뿔 화살촉을 지연 생성·재사용한다(공유 TSL 재질 풀 사용). */
export function ensureActiveConduit(
  res: SharedSceneResources,
  rig: LinkRig,
  activeConduitGroup: Group,
  createTubeGeometry: (curve: QuadraticBezierCurve3) => BufferGeometry,
): DynamicConduit {
  if (rig.conduit) return rig.conduit;
  const tubeGeo = createTubeGeometry(rig.curve);
  const tubeHandle = res.getFiberTubeHandle(rig.colorHex);
  const tubeMesh = new Mesh(tubeGeo, tubeHandle.material);

  const coneMat = res.getConeMat(rig.colorHex);
  const coneMesh = new Mesh(res.coneArrowGeo, coneMat);
  const arrowPoint = rig.curve.getPoint(0.76);
  rig.curve.getTangent(0.76, TMP_TANGENT);
  coneMesh.position.copy(arrowPoint);
  coneMesh.quaternion.setFromUnitVectors(UP_AXIS, TMP_TANGENT.normalize());

  activeConduitGroup.add(tubeMesh, coneMesh);
  rig.conduit = { tubeMesh, tubeGeo, coneMesh };
  return rig.conduit;
}
