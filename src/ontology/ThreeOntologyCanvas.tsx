import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { OntologyCanvasProps } from './canvasTypes';
import { Fallback25DOntologyCanvas } from './Fallback25DOntologyCanvas';
import { ONTOLOGY_DECKS, ONTOLOGY_DECK_MAP, ONTOLOGY_X_AXIS_TICKS } from './graphData';
import { computeExplodedY, computeLinkVisibilityTier, computeNodePosition } from './graphEngine';
import type { LiveHealthTone, OntologyLink, OntologyNode } from './types';

const TONE_HEX: Record<LiveHealthTone, number> = {
  healthy: 0x38bdf8,
  active: 0x34d399,
  warning: 0xfbbf24,
  alert: 0xf87171,
  locked: 0xfb7185,
};

const RELATION_HEX: Record<string, number> = {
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

// ── Custom GLSL Shaders (GLSL ES 안전: 음수 기저 pow 금지, atan 극점 방어) ──

const DECK_GRID_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const DECK_GRID_FRAGMENT = /* glsl */ `
  uniform vec3 uAccent;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    vec2 grid = abs(fract(vUv * vec2(14.0, 6.0) - 0.5) - 0.5) / fwidth(vUv * vec2(14.0, 6.0));
    float line = 1.0 - min(min(grid.x, grid.y), 1.0);
    float edgeX = smoothstep(0.46, 0.5, abs(vUv.x - 0.5));
    float edgeY = smoothstep(0.44, 0.5, abs(vUv.y - 0.5));
    float border = max(edgeX, edgeY);
    vec3 baseCol = vec3(0.035, 0.065, 0.12);
    vec3 col = mix(baseCol, uAccent * 0.62, line * 0.28 + border * 0.65);
    float alpha = uOpacity + line * 0.08 + border * 0.25;
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.68));
  }
`;

const FIBER_TUBE_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FIBER_TUBE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uSpeed;
  uniform float uOpacity;
  uniform float uHighlight;
  varying vec2 vUv;
  void main() {
    float flow = fract(vUv.x * 2.5 - uTime * uSpeed);
    float d = (flow - 0.5) * 6.5;
    float pulse = exp(-d * d);
    float core = 1.0 - abs(vUv.y - 0.5) * 2.0;
    vec3 col = uColor * (0.65 + uHighlight * 0.55) + vec3(0.85, 0.96, 1.0) * pulse * 0.85;
    float alpha = clamp(uOpacity * (0.45 + core * 0.4 + pulse * 0.55), 0.0, 1.0);
    gl_FragColor = vec4(col, alpha);
  }
`;

const HEX_SHIELD_VERTEX = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;
  void main() {
    vLocalPos = position;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const HEX_SHIELD_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uFlare;
  uniform vec3 uColor;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;

  float hexDist(vec2 p) {
    p = abs(p);
    return max(dot(p, normalize(vec2(1.0, 1.73205))), p.x);
  }

  void main() {
    float ndv = clamp(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.0, 1.0);
    float fresnel = (1.0 - ndv) * (1.0 - ndv);
    float xzLen = length(vLocalPos.xz);
    float angle = xzLen < 1e-5 ? 0.0 : atan(vLocalPos.z, vLocalPos.x);
    vec2 uv = vec2(angle * 2.4, vLocalPos.y * 3.4 + uTime * 0.25);
    vec2 r = vec2(1.0, 1.73205);
    vec2 h = r * 0.5;
    vec2 a = mod(uv, r) - h;
    vec2 b = mod(uv - h, r) - h;
    vec2 gv = dot(a, a) < dot(b, b) ? a : b;
    float hd = hexDist(gv);
    float gridLine = smoothstep(0.41, 0.48, hd);
    float scanD = (fract(vLocalPos.y * 0.8 - uTime * 0.55) - 0.5) * 8.0;
    float scan = exp(-scanD * scanD);
    float intensity = 0.22 + uFlare * 0.95;
    vec3 col = uColor * (0.75 + uFlare * 0.9 + scan * 0.4);
    float alpha = clamp((fresnel * 0.65 + gridLine * 0.42 + scan * 0.25) * intensity, 0.0, 0.92);
    gl_FragColor = vec4(col, alpha);
  }
`;

const SHOCKWAVE_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SHOCKWAVE_FRAGMENT = /* glsl */ `
  uniform float uPhase;
  uniform vec3 uColor;
  varying vec2 vUv;
  void main() {
    float dist = length(vUv - 0.5) * 2.0;
    float radius = 0.14 + uPhase * 0.82;
    float d = (dist - radius) * 14.0;
    float ring = exp(-d * d);
    float fade = 1.0 - uPhase;
    float alpha = clamp(ring * fade * 0.9, 0.0, 1.0);
    gl_FragColor = vec4(uColor * (1.2 + ring * 0.6), alpha);
  }
`;

interface NodeRig {
  node: OntologyNode;
  group: THREE.Group;
  coreMesh: THREE.Mesh;
  coreMat: THREE.MeshStandardMaterial;
  padMat?: THREE.MeshStandardMaterial;
  haloMesh?: THREE.Mesh;
  shieldMat?: THREE.ShaderMaterial;
  tetherMesh: THREE.Mesh;
  tetherMat: THREE.MeshBasicMaterial;
  floorRingMesh: THREE.Mesh;
  floorRingMat: THREE.MeshBasicMaterial;
  pickMesh: THREE.Mesh;
}

const MAX_INSTANCED_MEMBERS = 96;

interface DynamicConduit {
  tubeMesh: THREE.Mesh;
  tubeGeo: THREE.BufferGeometry;
  tubeMat: THREE.ShaderMaterial;
  coneMesh: THREE.Mesh;
  coneMat: THREE.MeshBasicMaterial;
}

interface LinkRig {
  link: OntologyLink;
  colorHex: number;
  curve: THREE.QuadraticBezierCurve3;
  midpoint: THREE.Vector3;
  line: Line2;
  lineGeo: LineGeometry;
  lineMat: LineMaterial;
  conduit: DynamicConduit | null;
}

const MAX_LINK_BADGES = 7;
const MAX_CALLOUT_PINS = 6;

function canCreateWebGLContext(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const testCanvas = document.createElement('canvas');
    const gl =
      testCanvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ||
      testCanvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    try {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // 임시 탐색 컨텍스트 해제 예외는 무시한다.
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Palantir급 Three.js WebGL 3D/4D 디지털 트윈 캔버스.
 * - PMREM RoomEnvironment + 선택적 UnrealBloomPass + Line2 + GLSL 광섬유 튜브 + 육각 방어막 쉴드 + GLSL ES 안전 충격파
 * - rAF 내 React setState 0건 (사전 마운트 DOM ref 직접 translate3d 투영)
 * - WebGL 미지원 또는 context lost 시 무의존성 2.5D Canvas 폴백 자동 전환
 */
export default function ThreeOntologyCanvas(props: OntologyCanvasProps) {
  const [webglFailed, setWebglFailed] = useState<boolean>(() => !canCreateWebGLContext());
  const containerRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // rAF에서 React setState 없이 직접 DOM transform 투영할 refs
  const nodeLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const deckLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const axisLabelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const badgeRefs = useRef<Array<HTMLDivElement | null>>([]);
  const calloutRefs = useRef<Array<HTMLDivElement | null>>([]);

  // 엔진 내부 mutable refs (토폴로지 지오메트리 재빌드 vs 호버·텔레메트리 머티리얼 갱신 분리)
  const rebuildTopologyRef = useRef<(() => void) | null>(null);
  const updateVisualsRef = useRef<(() => void) | null>(null);
  const syncSatellitesRef = useRef<((force?: boolean) => void) | null>(null);
  const syncShockwavesRef = useRef<((force?: boolean) => void) | null>(null);
  const updateCameraModeRef = useRef<((mode: 'perspective' | 'orthographic') => void) | null>(null);
  const resetCameraRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (webglFailed) {
      props.onWebglFallback?.();
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    const width0 = Math.max(200, container.clientWidth || 900);
    const height0 = Math.max(340, container.clientHeight || 580);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width0, height0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = 'ontology-canvas-el';
    renderer.domElement.setAttribute('aria-label', 'gon-stock03 5층 아키텍처 3D/4D 디지털 트윈 캔버스');
    container.insertBefore(renderer.domElement, container.firstChild);

    const onContextLost = (event: Event) => {
      event.preventDefault();
      setWebglFailed(true);
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost, false);

    // 씬 + 스튜디오 반사(PMREM RoomEnvironment)
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x050a15);
    scene.fog = new THREE.FogExp2(0x050a15, 0.014);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envTarget = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    roomEnv.dispose();

    const hemiLight = new THREE.HemisphereLight(0x93c5fd, 0x0f172a, 0.55);
    const keyLight = new THREE.DirectionalLight(0xe0f2fe, 1.35);
    keyLight.position.set(16, 26, 18);
    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.72);
    rimLight.position.set(-18, 12, -16);
    scene.add(hemiLight, keyLight, rimLight);

    // 원근 & 직교 CAD 카메라 + OrbitControls
    const aspect0 = width0 / height0;
    const perspCam = new THREE.PerspectiveCamera(40, aspect0, 0.5, 180);
    perspCam.position.set(21, 17.5, 29);

    const orthoFrustum = 17.5;
    const orthoCam = new THREE.OrthographicCamera(
      -orthoFrustum * aspect0,
      orthoFrustum * aspect0,
      orthoFrustum,
      -orthoFrustum,
      0.5,
      160,
    );
    orthoCam.position.copy(perspCam.position);

    let activeCamera: THREE.Camera =
      propsRef.current.cameraMode === 'orthographic' ? orthoCam : perspCam;

    const controls = new OrbitControls(activeCamera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.minDistance = 8;
    controls.maxDistance = 60;
    controls.target.set(0, 0, 0);
    controls.update();

    // 선택적 UnrealBloomPass 후처리 파이프라인
    const composer = new EffectComposer(renderer);
    const renderPass = new RenderPass(scene, activeCamera);
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(width0, height0), 0.46, 0.4, 0.76);
    const outputPass = new OutputPass();
    composer.addPass(renderPass);
    composer.addPass(bloomPass);
    composer.addPass(outputPass);

    // 공유 지오메트리 추적 집합 (동적 리빌드 중 오삭제 방지, 언마운트 시 일괄 dispose)
    const sharedGeometries = new Set<THREE.BufferGeometry>();
    const trackShared = <T extends THREE.BufferGeometry>(geo: T): T => {
      geo.userData.shared = true;
      sharedGeometries.add(geo);
      return geo;
    };

    const deckPlaneGeo = trackShared(new THREE.PlaneGeometry(23.2, 9.0));
    const plinthGeo = trackShared(new THREE.CylinderGeometry(0.58, 0.68, 0.16, 20));
    const coreSphereGeo = trackShared(new THREE.OctahedronGeometry(0.38, 1));
    const aiRingGeo = trackShared(new THREE.TorusGeometry(0.62, 0.045, 12, 32));
    const serverBladeGeo = trackShared(new THREE.BoxGeometry(0.92, 0.14, 0.64));
    const vaultGeo = trackShared(new THREE.CylinderGeometry(0.46, 0.46, 0.72, 18));
    const vaultRingGeo = trackShared(new THREE.TorusGeometry(0.54, 0.035, 10, 28));
    const frameGeo = trackShared(new THREE.BoxGeometry(0.95, 0.54, 0.08));
    const hexMonolithGeo = trackShared(new THREE.CylinderGeometry(0.55, 0.62, 0.9, 6));
    const gateRingGeo = trackShared(new THREE.TorusGeometry(0.76, 0.04, 10, 24));
    const shieldDomeGeo = trackShared(new THREE.SphereGeometry(1.12, 24, 16));
    const planePadGeo = trackShared(new THREE.BoxGeometry(3.2, 0.14, 1.9));
    const pylonGeo = trackShared(new THREE.BoxGeometry(0.11, 0.5, 0.11));
    const gantryGeo = trackShared(new THREE.BoxGeometry(0.98, 0.68, 0.72));
    const tetherGeo = trackShared(new THREE.CylinderGeometry(0.022, 0.022, 1, 8));
    const floorRingGeo = trackShared(new THREE.RingGeometry(0.42, 0.56, 24));
    const pickSphereGeo = trackShared(new THREE.SphereGeometry(0.92, 10, 10));
    const coneArrowGeo = trackShared(new THREE.ConeGeometry(0.16, 0.42, 10));
    const satNodeGeo = trackShared(new THREE.OctahedronGeometry(0.22, 0));
    const instancedMemberGeo = trackShared(new THREE.OctahedronGeometry(0.31, 1));
    const shockPlaneGeo = trackShared(new THREE.PlaneGeometry(3.6, 3.6));

    const trackedMaterials = new Set<THREE.Material>();
    const trackMat = <T extends THREE.Material>(m: T): T => {
      trackedMaterials.add(m);
      return m;
    };

    // 1. 5층 유리 데크 + X축 운영 흐름 레일 (렌즈별 동적 데크·눈금 동기화 지원)
    const initialDecks = propsRef.current.decks ?? ONTOLOGY_DECKS;
    const deckGroups = new Map<
      string,
      { group: THREE.Group; deckMat: THREE.ShaderMaterial; trimMat: THREE.LineBasicMaterial }
    >();
    const deckEdgeGeos: THREE.BufferGeometry[] = [];
    for (const deck of initialDecks) {
      const grp = new THREE.Group();
      grp.position.y = computeExplodedY(deck.id, propsRef.current.explodeFactor);

      const deckMat = trackMat(
        new THREE.ShaderMaterial({
          uniforms: {
            uAccent: { value: new THREE.Color(deck.accent) },
            uOpacity: { value: 0.22 },
          },
          vertexShader: DECK_GRID_VERTEX,
          fragmentShader: DECK_GRID_FRAGMENT,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      );
      const plane = new THREE.Mesh(deckPlaneGeo, deckMat);
      plane.rotation.x = -Math.PI / 2;
      grp.add(plane);

      const tmpBoxGeo = new THREE.BoxGeometry(23.2, 0.08, 9.0);
      const edgesGeo = new THREE.EdgesGeometry(tmpBoxGeo);
      tmpBoxGeo.dispose();
      deckEdgeGeos.push(edgesGeo);
      const trimMat = trackMat(
        new THREE.LineBasicMaterial({ color: deck.accent, transparent: true, opacity: 0.48 }),
      );
      grp.add(new THREE.LineSegments(edgesGeo, trimMat));

      scene.add(grp);
      deckGroups.set(deck.id, { group: grp, deckMat, trimMat });
    }

    // X축 흐름 레일 (L1 전면, 최대 8개 눈금 풀 재사용)
    const railGroup = new THREE.Group();
    const railBarGeo = trackShared(new THREE.CylinderGeometry(0.04, 0.04, 21.4, 10));
    const railBarMat = trackMat(
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.55 }),
    );
    const railBar = new THREE.Mesh(railBarGeo, railBarMat);
    railBar.rotation.z = Math.PI / 2;
    railBar.position.set(0, 0, 5.0);
    railGroup.add(railBar);

    const tickGeo = trackShared(new THREE.BoxGeometry(0.08, 0.24, 0.28));
    const tickMat = trackMat(new THREE.MeshBasicMaterial({ color: 0x7dd3fc }));
    const railTickMeshes: THREE.Mesh[] = [];
    for (let i = 0; i < 8; i += 1) {
      const tm = new THREE.Mesh(tickGeo, tickMat);
      tm.visible = false;
      railGroup.add(tm);
      railTickMeshes.push(tm);
    }
    railGroup.position.y = computeExplodedY('L1', propsRef.current.explodeFactor) - 0.14;
    scene.add(railGroup);

    // 2. 복합 아키텍처 3D 노드 조형(구조/허브) + 동형 전략 멤버 전용 InstancedMesh 구축
    const nodeRigs = new Map<string, NodeRig>();
    const pickMeshes: THREE.Object3D[] = [];
    const pickMat = trackMat(new THREE.MeshBasicMaterial({ visible: false }));
    const darkSlateMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x162235,
        metalness: 0.62,
        roughness: 0.34,
      }),
    );
    const glassMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        metalness: 0.35,
        roughness: 0.2,
        transparent: true,
        opacity: 0.72,
      }),
    );

    // 동형 전략 멤버 노드용 InstancedMesh (호버/폴링 시 지오메트리 재빌드 0건)
    const instancedCoreMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0x1e3a5f,
        emissiveIntensity: 0.48,
        metalness: 0.35,
        roughness: 0.24,
      }),
    );
    const instancedFloorMat = trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.52,
        side: THREE.DoubleSide,
      }),
    );
    const instancedTetherMat = trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.38,
      }),
    );
    const instancedCoreMesh = new THREE.InstancedMesh(
      instancedMemberGeo,
      instancedCoreMat,
      MAX_INSTANCED_MEMBERS,
    );
    const instancedFloorMesh = new THREE.InstancedMesh(
      floorRingGeo,
      instancedFloorMat,
      MAX_INSTANCED_MEMBERS,
    );
    const instancedTetherMesh = new THREE.InstancedMesh(
      tetherGeo,
      instancedTetherMat,
      MAX_INSTANCED_MEMBERS,
    );
    instancedCoreMesh.count = 0;
    instancedFloorMesh.count = 0;
    instancedTetherMesh.count = 0;
    instancedCoreMesh.frustumCulled = false;
    instancedFloorMesh.frustumCulled = false;
    instancedTetherMesh.frustumCulled = false;
    instancedCoreMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(instancedCoreMesh, instancedFloorMesh, instancedTetherMesh);

    const instancedNodes: OntologyNode[] = [];
    const instancedMatrix = new THREE.Matrix4();
    const instancedPos = new THREE.Vector3();
    const instancedQuat = new THREE.Quaternion();
    const instancedFloorQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      -Math.PI / 2,
    );
    const instancedScale = new THREE.Vector3(1, 1, 1);
    const instancedColor = new THREE.Color();
    const whiteColor = new THREE.Color(0xffffff);

    const createStructuralNodeRig = (node: OntologyNode, accentHex: string): NodeRig => {
      const grp = new THREE.Group();
      const deckColor = new THREE.Color(accentHex);
      const coreMat = new THREE.MeshStandardMaterial({
        color: deckColor,
        emissive: deckColor,
        emissiveIntensity: 0.9,
        metalness: 0.4,
        roughness: 0.25,
      });

      let coreMesh: THREE.Mesh;
      let padMat: THREE.MeshStandardMaterial | undefined;
      let haloMesh: THREE.Mesh | undefined;
      let shieldMat: THREE.ShaderMaterial | undefined;

      if (node.isHardGate) {
        const monolith = new THREE.Mesh(hexMonolithGeo, darkSlateMat);
        grp.add(monolith);
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        coreMesh.position.y = 0.05;
        grp.add(coreMesh);
        const r1 = new THREE.Mesh(gateRingGeo, coreMat);
        r1.rotation.x = Math.PI / 2;
        r1.position.y = 0.28;
        const r2 = new THREE.Mesh(gateRingGeo, coreMat);
        r2.rotation.x = Math.PI / 2;
        r2.position.y = -0.22;
        grp.add(r1, r2);
        haloMesh = r1;

        shieldMat = new THREE.ShaderMaterial({
          uniforms: {
            uTime: { value: 0 },
            uFlare: { value: 0.25 },
            uColor: { value: new THREE.Color(0xfb7185) },
          },
          vertexShader: HEX_SHIELD_VERTEX,
          fragmentShader: HEX_SHIELD_FRAGMENT,
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide,
        });
        const shieldDome = new THREE.Mesh(shieldDomeGeo, shieldMat);
        grp.add(shieldDome);
      } else if (node.role === 'plane') {
        padMat = new THREE.MeshStandardMaterial({
          color: node.isLockedPlane ? 0x4c0519 : 0x0f1f38,
          emissive: node.isLockedPlane ? 0xe11d48 : deckColor,
          emissiveIntensity: node.isLockedPlane ? 0.55 : 0.2,
          metalness: 0.5,
          roughness: 0.3,
          transparent: true,
          opacity: 0.85,
        });
        coreMesh = new THREE.Mesh(planePadGeo, padMat);
        grp.add(coreMesh);
        const corners: [number, number][] = [
          [-1.45, -0.82],
          [1.45, -0.82],
          [-1.45, 0.82],
          [1.45, 0.82],
        ];
        for (const [cx, cz] of corners) {
          const pylon = new THREE.Mesh(pylonGeo, coreMat);
          pylon.position.set(cx, 0.25, cz);
          grp.add(pylon);
        }
      } else if (node.role === 'data-ledger') {
        const plinth = new THREE.Mesh(plinthGeo, darkSlateMat);
        plinth.position.y = -0.4;
        const vault = new THREE.Mesh(vaultGeo, glassMat);
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        const ring1 = new THREE.Mesh(vaultRingGeo, coreMat);
        ring1.rotation.x = Math.PI / 2;
        ring1.position.y = 0.2;
        const ring2 = new THREE.Mesh(vaultRingGeo, coreMat);
        ring2.rotation.x = Math.PI / 2;
        ring2.position.y = -0.2;
        grp.add(plinth, vault, coreMesh, ring1, ring2);
        haloMesh = ring1;
      } else if (node.role === 'ai-quant') {
        const plinth = new THREE.Mesh(plinthGeo, darkSlateMat);
        plinth.position.y = -0.42;
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        const ringA = new THREE.Mesh(aiRingGeo, coreMat);
        ringA.rotation.x = 0.9;
        const ringB = new THREE.Mesh(aiRingGeo, coreMat);
        ringB.rotation.y = 1.1;
        ringB.scale.setScalar(0.84);
        grp.add(plinth, coreMesh, ringA, ringB);
        haloMesh = ringA;
      } else if (node.role === 'frontend') {
        const plinth = new THREE.Mesh(plinthGeo, darkSlateMat);
        plinth.position.y = -0.42;
        const f1 = new THREE.Mesh(frameGeo, glassMat);
        f1.position.set(0, 0.08, 0.14);
        const f2 = new THREE.Mesh(frameGeo, darkSlateMat);
        f2.position.set(0, -0.04, -0.14);
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        coreMesh.scale.setScalar(0.68);
        grp.add(plinth, f1, f2, coreMesh);
      } else if (node.role === 'infra') {
        const gantry = new THREE.Mesh(gantryGeo, darkSlateMat);
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        coreMesh.position.y = 0.42;
        coreMesh.scale.setScalar(0.62);
        grp.add(gantry, coreMesh);
      } else {
        const b1 = new THREE.Mesh(serverBladeGeo, darkSlateMat);
        b1.position.y = -0.24;
        const b2 = new THREE.Mesh(serverBladeGeo, glassMat);
        b2.position.y = 0.02;
        const b3 = new THREE.Mesh(serverBladeGeo, darkSlateMat);
        b3.position.y = 0.28;
        coreMesh = new THREE.Mesh(coreSphereGeo, coreMat);
        coreMesh.scale.setScalar(0.66);
        grp.add(b1, b2, b3, coreMesh);
      }

      const pickMesh = new THREE.Mesh(pickSphereGeo, pickMat);
      pickMesh.userData.nodeId = node.id;
      grp.add(pickMesh);

      const tetherMat = new THREE.MeshBasicMaterial({ color: deckColor, transparent: true, opacity: 0.48 });
      const tetherMesh = new THREE.Mesh(tetherGeo, tetherMat);
      const floorRingMat = new THREE.MeshBasicMaterial({
        color: deckColor,
        transparent: true,
        opacity: 0.55,
        side: THREE.DoubleSide,
      });
      const floorRingMesh = new THREE.Mesh(floorRingGeo, floorRingMat);
      floorRingMesh.rotation.x = -Math.PI / 2;

      scene.add(grp, tetherMesh, floorRingMesh);
      return {
        node,
        group: grp,
        coreMesh,
        coreMat,
        padMat,
        haloMesh,
        shieldMat,
        tetherMesh,
        tetherMat,
        floorRingMesh,
        floorRingMat,
        pickMesh,
      };
    };

    const disposeStructuralNodeRig = (rig: NodeRig) => {
      scene.remove(rig.group, rig.tetherMesh, rig.floorRingMesh);
      rig.coreMat.dispose();
      rig.padMat?.dispose();
      rig.shieldMat?.dispose();
      rig.tetherMat.dispose();
      rig.floorRingMat.dispose();
    };

    // 3. 정적 Line2(척추·맥락) + 지연 생성·재사용 광섬유 튜브(활성) + 3D 위성 + 4D 충격파 그룹
    const backboneGroup = new THREE.Group();
    const activeConduitGroup = new THREE.Group();
    const satelliteGroup = new THREE.Group();
    const shockwaveGroup = new THREE.Group();
    scene.add(backboneGroup, activeConduitGroup, satelliteGroup, shockwaveGroup);

    const posMap = new Map<string, THREE.Vector3>();
    const linkRigs: LinkRig[] = [];
    const activeLinkMeta: Array<{ relation: string; midpoint: THREE.Vector3 }> = [];
    const satelliteOrbitItems: Array<{
      mesh: THREE.Mesh;
      line: THREE.Line;
      lineGeo: THREE.BufferGeometry;
      mat: THREE.Material;
      lineMat: THREE.Material;
      parentPos: THREE.Vector3;
      angle: number;
      radius: number;
      heightOffset: number;
    }> = [];
    const shockwaveItems: Array<{ mesh: THREE.Mesh; mat: THREE.ShaderMaterial }> = [];

    let topologyBuilt = false;
    let lastTopologyNodes: readonly OntologyNode[] | null = null;
    let lastTopologyLinks: readonly OntologyLink[] | null = null;
    let lastTopologyExplode = Number.NaN;
    let lastTopologyDecks: OntologyCanvasProps['decks'] = undefined;
    let lastTopologyTicks: OntologyCanvasProps['xAxisTicks'] = undefined;
    let lastSatelliteSig = '';
    let lastShockwaveSig = '';

    const clearLinkRigs = () => {
      for (const rig of linkRigs) {
        backboneGroup.remove(rig.line);
        rig.lineGeo.dispose();
        rig.lineMat.dispose();
        if (rig.conduit) {
          activeConduitGroup.remove(rig.conduit.tubeMesh, rig.conduit.coneMesh);
          rig.conduit.tubeGeo.dispose();
          rig.conduit.tubeMat.dispose();
          rig.conduit.coneMat.dispose();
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
        sw.mat.dispose();
      }
      shockwaveItems.length = 0;
      lastShockwaveSig = '';
    };

    const upAxis = new THREE.Vector3(0, 1, 0);
    const tmpTangent = new THREE.Vector3();

    const ensureConduit = (rig: LinkRig): DynamicConduit => {
      if (rig.conduit) return rig.conduit;
      const tubeGeo = new THREE.TubeGeometry(rig.curve, 24, 0.085, 8, false);
      const tubeMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: { value: 0 },
          uColor: { value: new THREE.Color(rig.colorHex) },
          uSpeed: { value: 0.72 },
          uOpacity: { value: 0.95 },
          uHighlight: { value: 1.0 },
        },
        vertexShader: FIBER_TUBE_VERTEX,
        fragmentShader: FIBER_TUBE_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
      const coneMat = new THREE.MeshBasicMaterial({ color: rig.colorHex });
      const coneMesh = new THREE.Mesh(coneArrowGeo, coneMat);
      const arrowPoint = rig.curve.getPoint(0.76);
      rig.curve.getTangent(0.76, tmpTangent);
      coneMesh.position.copy(arrowPoint);
      coneMesh.quaternion.setFromUnitVectors(upAxis, tmpTangent.normalize());

      activeConduitGroup.add(tubeMesh, coneMesh);
      rig.conduit = { tubeMesh, tubeGeo, tubeMat, coneMesh, coneMat };
      return rig.conduit;
    };

    /**
     * 호버·선택·4D 활성·텔레메트리 갱신 전용 경량 업데이터.
     * 기존 링크 Line2·광섬유 튜브 지오메트리를 폐기·재빌드하지 않고 머티리얼/가시성/유니폼만 갱신한다.
     */
    const updateVisualStates = () => {
      const p = propsRef.current;
      const focusExists =
        p.selectedNodeId !== null || p.hoveredNodeId !== null || p.activeNodeIds.size > 0;

      // 선택 노드의 1홉 인접 집합을 O(L)로 사전 계산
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

        if (rig.shieldMat) {
          rig.shieldMat.uniforms.uFlare.value = isShielded ? 1.25 : 0.22;
        }
      }

      // 동형 InstancedMesh 전략 멤버 상태 갱신 (행렬 스케일 + 인스턴스 색상만 갱신, 지오메트리 재빌드 0건)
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

        const scaleScalar = isSelected ? 1.32 : isHovered ? 1.18 : isActive ? 1.14 : isDimmed ? 0.82 : 1.0;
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
        if (instancedTetherMesh.instanceColor) instancedTetherMesh.instanceColor.needsUpdate = true;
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
          const conduit = ensureConduit(rig);
          conduit.tubeMesh.visible = true;
          conduit.coneMesh.visible = true;
          activeLinkMeta.push({ relation: rig.link.relation, midpoint: rig.midpoint });
        } else {
          rig.line.visible = true;
          rig.lineMat.color.setHex(tier === 'backbone' ? rig.colorHex : 0x64748b);
          rig.lineMat.linewidth = tier === 'backbone' ? 2.1 : 1.0;
          rig.lineMat.opacity = tier === 'backbone' ? 0.54 : 0.06;
          if (rig.conduit) {
            rig.conduit.tubeMesh.visible = false;
            rig.conduit.coneMesh.visible = false;
          }
        }
      }
    };

    const syncSatellites = (force = false) => {
      const p = propsRef.current;
      const sig =
        p.selectedNodeId && p.satellites.length > 0
          ? `${p.selectedNodeId}@${p.explodeFactor}|${p.satellites
              .map(s => `${s.id}:${s.tone}:${s.orbitAngle}:${s.orbitRadius}:${s.orbitHeightOffset}`)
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
        const mat = new THREE.MeshStandardMaterial({
          color: satHex,
          emissive: satHex,
          emissiveIntensity: 1.25,
          metalness: 0.3,
          roughness: 0.25,
        });
        const mesh = new THREE.Mesh(satNodeGeo, mat);
        const sx = parentVec.x + Math.cos(sat.orbitAngle) * sat.orbitRadius;
        const sy = parentVec.y + sat.orbitHeightOffset;
        const sz = parentVec.z + Math.sin(sat.orbitAngle) * sat.orbitRadius;
        mesh.position.set(sx, sy, sz);

        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          parentVec.clone(),
          mesh.position.clone(),
        ]);
        const lineMat = new THREE.LineBasicMaterial({
          color: satHex,
          transparent: true,
          opacity: 0.55,
        });
        const line = new THREE.Line(lineGeo, lineMat);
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
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            uPhase: { value: 0 },
            uColor: { value: new THREE.Color(0xf87171) },
          },
          vertexShader: SHOCKWAVE_VERTEX,
          fragmentShader: SHOCKWAVE_FRAGMENT,
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(shockPlaneGeo, mat);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.set(vec.x, vec.y - 0.1, vec.z);
        shockwaveGroup.add(mesh);
        shockwaveItems.push({ mesh, mat });
      }
    };

    /**
     * 그래프 토폴로지(노드·링크 집합) 또는 층간 분해 배수 변경 시에만 호출되어
     * 데크·노드 배치 및 링크 곡선 지오메트리를 재구성한다.
     */
    const rebuildTopologyAndLayout = () => {
      const p = propsRef.current;
      if (
        topologyBuilt &&
        lastTopologyNodes === p.nodes &&
        lastTopologyLinks === p.links &&
        lastTopologyExplode === p.explodeFactor &&
        lastTopologyDecks === p.decks &&
        lastTopologyTicks === p.xAxisTicks
      ) {
        return;
      }
      topologyBuilt = true;
      lastTopologyNodes = p.nodes;
      lastTopologyLinks = p.links;
      lastTopologyExplode = p.explodeFactor;
      lastTopologyDecks = p.decks;
      lastTopologyTicks = p.xAxisTicks;

      const activeDecks = p.decks ?? ONTOLOGY_DECKS;
      const activeDeckMap = new Map(activeDecks.map(d => [d.id, d]));
      const activeTicks = p.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;

      // 데크 Y·악센트 및 X축 레일 눈금 동기화
      for (const deck of activeDecks) {
        const entry = deckGroups.get(deck.id);
        if (!entry) continue;
        entry.group.position.y = computeExplodedY(deck.id, p.explodeFactor);
        entry.deckMat.uniforms.uAccent.value.set(deck.accent);
        entry.trimMat.color.set(deck.accent);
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

      // 구조/허브 노드 리컨실리에이션 (렌즈 전환·클러스터 펼침 시에만 갱신, 공유 지오메트리 보존)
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
          disposeStructuralNodeRig(rig);
          nodeRigs.delete(id);
        }
      }
      pickMeshes.length = 0;
      for (const node of structuralNodes) {
        let rig = nodeRigs.get(node.id);
        const accent = activeDeckMap.get(node.layer)?.accent ?? ONTOLOGY_DECK_MAP.get(node.layer)?.accent ?? '#38bdf8';
        if (!rig || rig.node.role !== node.role || rig.node.isHardGate !== node.isHardGate || rig.node.isLockedPlane !== node.isLockedPlane) {
          if (rig) {
            disposeStructuralNodeRig(rig);
            nodeRigs.delete(node.id);
          }
          rig = createStructuralNodeRig(node, accent);
          nodeRigs.set(node.id, rig);
        } else {
          rig.node = node;
        }
        pickMeshes.push(rig.pickMesh);
      }

      // 노드 3D 좌표·수직 테더·바닥 링 갱신 (구조 노드 + InstancedMesh 전략 멤버)
      posMap.clear();
      for (const node of structuralNodes) {
        const [nx, ny, nz] = computeNodePosition(node, p.explodeFactor);
        posMap.set(node.id, new THREE.Vector3(nx, ny, nz));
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
        posMap.set(node.id, new THREE.Vector3(nx, ny, nz));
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

      // 링크 정적 Line2 지오메트리 재구성(활성 광섬유 튜브는 첫 활성 시 지연 생성·재사용)
      clearLinkRigs();
      const resW = Math.max(200, container.clientWidth || 900);
      const resH = Math.max(340, container.clientHeight || 580);

      for (const link of p.links) {
        const sVec = posMap.get(link.source);
        const tVec = posMap.get(link.target);
        if (!sVec || !tVec) continue;

        const mid = new THREE.Vector3().addVectors(sVec, tVec).multiplyScalar(0.5);
        mid.y += Math.abs(sVec.y - tVec.y) < 0.5 ? 0.85 : 0.35;
        const curve = new THREE.QuadraticBezierCurve3(sVec.clone(), mid, tVec.clone());
        const colorHex = RELATION_HEX[link.relation] ?? 0x38bdf8;
        const pts = curve.getPoints(16);
        const flat: number[] = [];
        for (const pt of pts) flat.push(pt.x, pt.y, pt.z);

        const lineGeo = new LineGeometry();
        lineGeo.setPositions(flat);
        const lineMat = new LineMaterial({
          color: link.isBackbone ? colorHex : 0x64748b,
          linewidth: link.isBackbone ? 2.1 : 1.0,
          transparent: true,
          opacity: link.isBackbone ? 0.54 : 0.06,
          resolution: new THREE.Vector2(resW, resH),
        });
        const line = new Line2(lineGeo, lineMat);
        line.computeLineDistances();
        backboneGroup.add(line);

        linkRigs.push({
          link,
          colorHex,
          curve,
          midpoint: curve.getPoint(0.5),
          line,
          lineGeo,
          lineMat,
          conduit: null,
        });
      }

      updateVisualStates();
      syncSatellites(true);
      syncShockwaves(true);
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
      const halfH = Math.max(11, dist * Math.tan(THREE.MathUtils.degToRad(24)) * explodeScale);
      orthoCam.left = -halfH * asp;
      orthoCam.right = halfH * asp;
      orthoCam.top = halfH;
      orthoCam.bottom = -halfH;
      orthoCam.updateProjectionMatrix();
    };

    // 카메라 원근 ↔ 직교 CAD 전환 (타깃·거리 보존)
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
      renderPass.camera = activeCamera;
      controls.update();
    };

    // 카메라 리셋 (reduced-motion 시 즉시 스냅)
    let cameraLerpTarget: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
    resetCameraRef.current = () => {
      const destPos = new THREE.Vector3(21, 17.5, 29);
      const destTarget = new THREE.Vector3(0, 0, 0);
      if (propsRef.current.reducedMotion) {
        activeCamera.position.copy(destPos);
        controls.target.copy(destTarget);
        controls.update();
      } else {
        cameraLerpTarget = { pos: destPos, target: destTarget };
      }
    };

    // 포인터 Raycasting (호버/선택)
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let pointerDownX = 0;
    let pointerDownY = 0;

    const getHitNodeId = (clientX: number, clientY: number): string | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, activeCamera);
      const targets: THREE.Object3D[] =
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

    // ResizeObserver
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
      renderer.setSize(curW, curH);
      composer.setSize(curW, curH);
      bloomPass.resolution.set(curW, curH);
      for (const rig of linkRigs) {
        rig.lineMat.resolution.set(curW, curH);
      }
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(container);

    // rAF 루프 — 사전 할당 스크래치 벡터만 사용, setState 0건
    const projVec = new THREE.Vector3();
    const clock = new THREE.Clock();
    let rafId = 0;

    const projectToScreen = (worldPos: THREE.Vector3): { x: number; y: number; visible: boolean } => {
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

    const animate = () => {
      rafId = window.requestAnimationFrame(animate);
      if (document.hidden) return;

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
      }
      controls.update();

      // 셰이더·회전·위성·충격파 애니메이션
      if (!p.reducedMotion) {
        for (const rig of nodeRigs.values()) {
          if (rig.haloMesh) rig.haloMesh.rotation.z += dt * 0.45;
          if (rig.shieldMat) rig.shieldMat.uniforms.uTime.value = elapsed;
        }
        for (const rig of linkRigs) {
          if (rig.conduit && rig.conduit.tubeMesh.visible) {
            rig.conduit.tubeMat.uniforms.uTime.value = elapsed;
          }
        }
        for (const sat of satelliteOrbitItems) {
          const a = sat.angle + elapsed * 0.32;
          sat.mesh.position.set(
            sat.parentPos.x + Math.cos(a) * sat.radius,
            sat.parentPos.y + sat.heightOffset,
            sat.parentPos.z + Math.sin(a) * sat.radius,
          );
          const posAttr = sat.lineGeo.getAttribute('position') as THREE.BufferAttribute;
          posAttr.setXYZ(1, sat.mesh.position.x, sat.mesh.position.y, sat.mesh.position.z);
          posAttr.needsUpdate = true;
        }
        for (let i = 0; i < shockwaveItems.length; i++) {
          shockwaveItems[i].mat.uniforms.uPhase.value = (elapsed * 0.65 + i * 0.25) % 1;
        }
      }

      // 선택적 Bloom vs 표준 직접 렌더
      if (p.quality === 'high' && !p.reducedMotion && curW >= 768) {
        composer.render();
      } else {
        renderer.render(scene, activeCamera);
      }

      // DOM ref 직접 투영 (Zero setState!)
      const focusExists =
        p.selectedNodeId !== null || p.hoveredNodeId !== null || p.activeNodeIds.size > 0;
      const activeDecks = p.decks ?? ONTOLOGY_DECKS;
      const activeTicks = p.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;

      // 데크 라벨 영역을 노드 라벨 충돌 집합에 선등록해 데크-노드 겹침 원천 차단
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

      // 노드 DOM 라벨 우선순위 정렬 + 2D 바운딩박스 충돌 방지(겹침 0건)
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

      // 충돌 제거된 한글 관계 뱃지 투영
      placedBoxes.length = 0;
      for (let i = 0; i < MAX_LINK_BADGES; i++) {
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
        if (!sp.visible || collides || sp.x < 24 || sp.x > curW - 24 || sp.y < 20 || sp.y > curH - 20) {
          el.style.opacity = '0';
        } else {
          placedBoxes.push({ x: sp.x, y: sp.y, w: 68, h: 22 });
          el.textContent = meta.relation;
          el.style.opacity = '0.95';
          el.style.transform = `translate3d(${Math.round(sp.x)}px, ${Math.round(sp.y)}px, 0)`;
        }
      }

      // 4D 앵커 단계 콜아웃 핀 투영
      for (let i = 0; i < MAX_CALLOUT_PINS; i++) {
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
        const sp = projectToScreen(
          projVec.set(worldVec.x, worldVec.y + 1.35, worldVec.z),
        );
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

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);

      clearLinkRigs();
      clearSatellites();
      clearShockwaves();
      for (const rig of nodeRigs.values()) disposeStructuralNodeRig(rig);
      nodeRigs.clear();
      instancedCoreMesh.dispose();
      instancedFloorMesh.dispose();
      instancedTetherMesh.dispose();
      for (const geo of deckEdgeGeos) geo.dispose();
      for (const geo of sharedGeometries) geo.dispose();
      for (const mat of trackedMaterials) mat.dispose();
      controls.dispose();
      bloomPass.dispose();
      outputPass.dispose();
      composer.dispose();
      envTarget.dispose();
      pmrem.dispose();
      renderer.dispose();
      try {
        const gl = renderer.getContext();
        if (gl && !gl.isContextLost()) {
          renderer.forceContextLoss();
        }
      } catch {
        // 중복 호출 또는 컨텍스트 미지원 환경 예외 무시
      }
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      rebuildTopologyRef.current = null;
      updateVisualsRef.current = null;
      syncSatellitesRef.current = null;
      syncShockwavesRef.current = null;
      updateCameraModeRef.current = null;
      resetCameraRef.current = null;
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

  return (
    <div ref={containerRef} className="ontology-canvas-stage" data-renderer="three-webgl">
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
        {Array.from({ length: MAX_LINK_BADGES }).map((_, idx) => (
          <div
            key={`rel-badge-${idx}`}
            ref={el => {
              badgeRefs.current[idx] = el;
            }}
            className="ontology-rel-badge"
          />
        ))}
        {Array.from({ length: MAX_CALLOUT_PINS }).map((_, idx) => (
          <div
            key={`callout-${idx}`}
            ref={el => {
              calloutRefs.current[idx] = el;
            }}
            className="ontology-callout-pin"
          />
        ))}
      </div>
      <div className="ontology-renderer-pill" aria-hidden="true">
        WebGL 3D · {props.quality === 'high' ? 'Bloom 고화질' : '표준'}
      </div>
    </div>
  );
}
