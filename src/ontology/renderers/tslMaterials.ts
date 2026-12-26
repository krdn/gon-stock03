/**
 * Three.js WebGPU + TSL 통합 노드 재질 팩토리.
 * - 기존 Raw GLSL 4종(DECK_GRID, FIBER_TUBE, HEX_SHIELD, SHOCKWAVE)을 단일 TSL 노드 그래프로 통합해
 *   WebGPU(WGSL) 및 WebGL2(GLSL) 양쪽 백엔드에 자동 컴파일된다.
 * - PM-02 불변식: 음수 가능 `pow` 0건(`exp(-d*d)` 및 곱셈 사용), `atan` 극점 가드(`length < 1e-5`) 전수 적용.
 */
import {
  AdditiveBlending,
  CanvasTexture,
  Color,
  DoubleSide,
  LinearFilter,
  MeshBasicNodeMaterial,
  SRGBColorSpace,
  Sprite,
  SpriteNodeMaterial,
} from 'three/webgpu';
import {
  abs,
  atan,
  clamp,
  dot,
  exp,
  float,
  fract,
  fwidth,
  length,
  max,
  min,
  mix,
  mod,
  normalize,
  normalView,
  positionLocal,
  positionViewDirection,
  select,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';

export interface DeckGridMaterialHandle {
  material: MeshBasicNodeMaterial;
  setAccent: (accentHex: string) => void;
  setOpacity: (opacity: number) => void;
  dispose: () => void;
}

/** 5층 아키텍처 유리 데크용 TSL 에칭 좌표 격자 + 베벨 발광 테두리 재질. */
export function createDeckGridMaterial(accentHex: string): DeckGridMaterialHandle {
  const uAccent = uniform(new Color(accentHex));
  const uOpacity = uniform(0.22);

  const uvCoord = uv();
  const scaled = uvCoord.mul(vec2(14.0, 6.0));
  const fw = max(fwidth(scaled), vec2(0.0005, 0.0005));
  const grid = abs(fract(scaled.sub(0.5)).sub(0.5)).div(fw);
  const line = float(1.0).sub(min(min(grid.x, grid.y), float(1.0)));

  const edgeX = smoothstep(0.46, 0.5, abs(uvCoord.x.sub(0.5)));
  const edgeY = smoothstep(0.44, 0.5, abs(uvCoord.y.sub(0.5)));
  const border = max(edgeX, edgeY);

  const baseCol = vec3(0.035, 0.065, 0.12);
  const col = mix(baseCol, uAccent.mul(0.64), line.mul(0.28).add(border.mul(0.68)));
  const alpha = clamp(uOpacity.add(line.mul(0.09)).add(border.mul(0.26)), 0.0, 0.68);

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
  });
  material.colorNode = col;
  material.opacityNode = alpha;

  return {
    material,
    setAccent: hex => {
      uAccent.value.set(hex);
    },
    setOpacity: opacity => {
      uOpacity.value = opacity;
    },
    dispose: () => {
      material.dispose();
    },
  };
}

export interface FiberTubeMaterialHandle {
  material: MeshBasicNodeMaterial;
  setTime: (elapsedSec: number) => void;
  setHighlight: (value: number) => void;
  dispose: () => void;
}

/** 활성 인과 경로 및 4D 흐름용 TSL 광섬유 펄스 튜브 재질(PM-02: 가우시안 exp 사용). */
export function createFiberTubeMaterial(colorHex: number): FiberTubeMaterialHandle {
  const uTime = uniform(0.0);
  const uColor = uniform(new Color(colorHex));
  const uSpeed = uniform(0.72);
  const uOpacity = uniform(0.95);
  const uHighlight = uniform(1.0);

  const uvCoord = uv();
  const flow = fract(uvCoord.x.mul(2.5).sub(uTime.mul(uSpeed)));
  const d = flow.sub(0.5).mul(6.5);
  const pulse = exp(d.mul(d).negate());
  const core = float(1.0).sub(abs(uvCoord.y.sub(0.5)).mul(2.0));

  const col = uColor
    .mul(float(0.65).add(uHighlight.mul(0.55)))
    .add(vec3(0.85, 0.96, 1.0).mul(pulse.mul(0.85)));
  const alpha = clamp(
    uOpacity.mul(float(0.45).add(core.mul(0.4)).add(pulse.mul(0.55))),
    0.0,
    1.0,
  );

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
  material.colorNode = col;
  material.opacityNode = alpha;

  return {
    material,
    setTime: elapsedSec => {
      uTime.value = elapsedSec;
    },
    setHighlight: value => {
      uHighlight.value = value;
    },
    dispose: () => {
      material.dispose();
    },
  };
}

export interface HexShieldMaterialHandle {
  material: MeshBasicNodeMaterial;
  setTime: (elapsedSec: number) => void;
  setFlare: (flare: number) => void;
  dispose: () => void;
}

/** Hard Gate 육각 방어막 쉴드 돔용 TSL 프레넬 + 육각 격자 + 스캔라인 재질(PM-02 준수). */
export function createHexShieldMaterial(colorHex = 0xfb7185): HexShieldMaterialHandle {
  const uTime = uniform(0.0);
  const uFlare = uniform(0.25);
  const uColor = uniform(new Color(colorHex));

  const ndv = clamp(abs(dot(normalize(normalView), normalize(positionViewDirection))), 0.0, 1.0);
  const invNdv = float(1.0).sub(ndv);
  const fresnel = invNdv.mul(invNdv);

  const xzLen = length(vec2(positionLocal.x, positionLocal.z));
  const angle = select(
    xzLen.lessThan(1e-5),
    float(0.0),
    atan(positionLocal.z, positionLocal.x),
  );
  const hexUv = vec2(angle.mul(2.4), positionLocal.y.mul(3.4).add(uTime.mul(0.25)));

  const r = vec2(1.0, 1.73205);
  const h = r.mul(0.5);
  const a = mod(hexUv, r).sub(h);
  const b = mod(hexUv.sub(h), r).sub(h);
  const gv = select(dot(a, a).lessThan(dot(b, b)), a, b);
  const absGv = abs(gv);
  const hd = max(dot(absGv, normalize(vec2(1.0, 1.73205))), absGv.x);
  const gridLine = smoothstep(0.41, 0.48, hd);

  const scanD = fract(positionLocal.y.mul(0.8).sub(uTime.mul(0.55))).sub(0.5).mul(8.0);
  const scan = exp(scanD.mul(scanD).negate());

  const intensity = float(0.22).add(uFlare.mul(0.95));
  const col = uColor.mul(float(0.75).add(uFlare.mul(0.9)).add(scan.mul(0.4)));
  const alpha = clamp(
    fresnel.mul(0.65).add(gridLine.mul(0.42)).add(scan.mul(0.25)).mul(intensity),
    0.0,
    0.92,
  );

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
  });
  material.colorNode = col;
  material.opacityNode = alpha;

  return {
    material,
    setTime: elapsedSec => {
      uTime.value = elapsedSec;
    },
    setFlare: flare => {
      uFlare.value = flare;
    },
    dispose: () => {
      material.dispose();
    },
  };
}

export interface ShockwaveMaterialHandle {
  material: MeshBasicNodeMaterial;
  setPhase: (phase: number) => void;
  dispose: () => void;
}

/** 4D 장애 파급 및 실시간 신호 펄스용 TSL 확산 충격파 링 재질(PM-02: 가우시안 exp 사용). */
export function createShockwaveMaterial(colorHex = 0xf87171): ShockwaveMaterialHandle {
  const uPhase = uniform(0.0);
  const uColor = uniform(new Color(colorHex));

  const dist = length(uv().sub(0.5)).mul(2.0);
  const radius = float(0.14).add(uPhase.mul(0.82));
  const d = dist.sub(radius).mul(14.0);
  const ring = exp(d.mul(d).negate());
  const fade = float(1.0).sub(uPhase);

  const col = uColor.mul(float(1.2).add(ring.mul(0.6)));
  const alpha = clamp(ring.mul(fade).mul(0.9), 0.0, 1.0);

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
  });
  material.colorNode = col;
  material.opacityNode = alpha;

  return {
    material,
    setPhase: phase => {
      uPhase.value = phase;
    },
    dispose: () => {
      material.dispose();
    },
  };
}

export interface LayerCodeSpriteHandle {
  sprite: Sprite;
  updateAccent: (codeText: string, accentHex: string) => void;
  dispose: () => void;
}

/**
 * 하이브리드 라벨(3D 영문·층 코드): 각 유리 데크 전면 모서리에 배치되는 고해상도 3D 공간 층 코드 배지(`L1`~`L5`).
 * 한글 전략명·관계 배지·콜아웃은 Zero-setState DOM `translate3d` 투영이 담당한다.
 */
export function createLayerCodeSprite(
  codeText: string,
  accentHex: string,
): LayerCodeSpriteHandle | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const paint = (text: string, accent: string) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(6, 13, 27, 0.88)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(6, 6, canvas.width - 12, canvas.height - 12, 12);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = accent;
    ctx.font = '700 30px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);
  };

  paint(codeText, accentHex);

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;

  const material = new SpriteNodeMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new Sprite(material);
  sprite.scale.set(1.55, 0.62, 1);

  return {
    sprite,
    updateAccent: (nextText, nextAccent) => {
      paint(nextText, nextAccent);
      texture.needsUpdate = true;
    },
    dispose: () => {
      texture.dispose();
      material.dispose();
    },
  };
}
