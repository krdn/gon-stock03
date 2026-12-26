/**
 * 3단계 자동 폴백(`WebGPU+TSL → WebGL2+TSL → 2.5D Canvas`) 렌더러 부트스트랩 및
 * 데스크톱 고품질 통합 TSL `RenderPipeline`(GTAO + Normal/Depth CAD Sobel 외곽선 + 선택적 Bloom) 관리 모듈.
 *
 * - PM-06: 탐색 컨텍스트 `WEBGL_lose_context.loseContext()` 및 언마운트 컨텍스트 해제
 * - PM-13: `try { await renderer.init(); } catch { onFallback(); }` + `isDisposed()` 언마운트 취소 가드
 * - PM-15: `setAnimationLoop(null)`, `RenderPipeline.dispose()`, `PMREMGenerator.dispose()`, `renderer.dispose()` 완비
 */
import {
  ACESFilmicToneMapping,
  PMREMGenerator,
  RenderPipeline,
  SRGBColorSpace,
  WebGPURenderer,
  type Camera,
  type RenderTarget,
  type Scene,
} from 'three/webgpu';
import {
  builtinAOContext,
  clamp,
  luminance,
  mrt,
  normalView,
  pass,
  screenUV,
  vec3,
  vec4,
} from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { sobel } from 'three/addons/tsl/display/SobelOperatorNode.js';
import type { RendererTier } from '../types';

interface WebGLCapabilityProbe {
  available: boolean;
  isSoftware: boolean;
}

// n1: 세션 내 1회만 임시 탐색 컨텍스트를 생성·즉시 해제해 중복 WebGL 컨텍스트 생성을 제거한다(PM-06).
let cachedWebGLProbe: WebGLCapabilityProbe | null = null;

function probeWebGLCapabilities(): WebGLCapabilityProbe {
  if (cachedWebGLProbe !== null) {
    return cachedWebGLProbe;
  }
  if (typeof document === 'undefined') {
    return { available: false, isSoftware: true };
  }
  try {
    const testCanvas = document.createElement('canvas');
    const gl =
      testCanvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ||
      testCanvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
    if (!gl) {
      cachedWebGLProbe = { available: false, isSoftware: true };
      return cachedWebGLProbe;
    }
    let isSoftware = false;
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const rendererInfo = ext
        ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '')
        : String(gl.getParameter(gl.RENDERER) ?? '');
      isSoftware = /swiftshader|llvmpipe|software|mesa offscreen|basic render/i.test(rendererInfo);
    } catch {
      isSoftware = true;
    }
    try {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // 임시 탐색 컨텍스트 해제 예외는 무시한다.
    }
    cachedWebGLProbe = { available: true, isSoftware };
    return cachedWebGLProbe;
  } catch {
    cachedWebGLProbe = { available: false, isSoftware: true };
    return cachedWebGLProbe;
  }
}

/** 브라우저가 WebGL2 또는 WebGL 컨텍스트를 생성할 수 있는지 세션 캐시 기반으로 반환한다(PM-06/n1). */
export function canCreateWebGLContext(): boolean {
  return probeWebGLCapabilities().available;
}

/** SwiftShader/llvmpipe 등 소프트웨어 WebGL 환경 여부를 세션 캐시 기반으로 판별한다(n1). */
export function detectSoftwareWebGL(): boolean {
  return probeWebGLCapabilities().isSoftware;
}

/**
 * WebGPURenderer를 생성하기 전에 WebGL2 또는 실사용 가능한 WebGPU 어댑터가 존재하는지 사전 점검한다.
 * 둘 다 불가한 환경(WebGL 차단 + 헤드리스 WebGPU 미지원)에서는 `WebGPURenderer`를 생성하지 않고
 * 즉시 2.5D Canvas 폴백으로 전환해 콘솔/페이지 오류 0건을 보장한다.
 */
export async function probeThreeBackendAvailability(): Promise<boolean> {
  if (canCreateWebGLContext()) {
    return true;
  }
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    try {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown | null> } }).gpu;
      if (gpu?.requestAdapter) {
        const adapter = await gpu.requestAdapter();
        if (adapter) return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export interface WebGPUPipelineHandle {
  renderer: WebGPURenderer;
  tier: Exclude<RendererTier, 'fallback-25d'>;
  isSoftwareGpu: boolean;
  setCamera: (camera: Camera) => void;
  resize: (width: number, height: number) => void;
  render: (useHighQualityPost: boolean, camera: Camera) => void;
  dispose: () => void;
}

/**
 * `WebGPURenderer` 비동기 초기화(`await renderer.init()`) + 스튜디오 반사(`PMREM RoomEnvironment`) +
 * 통합 TSL CAD 후처리(`GTAO + Normal/Depth Sobel CAD 외곽선 + 선택적 Bloom`) 파이프라인을 생성한다.
 */
export async function initWebGPUPipeline(params: {
  container: HTMLDivElement;
  scene: Scene;
  initialCamera: Camera;
  width: number;
  height: number;
  isDisposed: () => boolean;
  onFallback: () => void;
}): Promise<WebGPUPipelineHandle | null> {
  const { container, scene, initialCamera, width, height, isDisposed, onFallback } = params;

  const canRun = await probeThreeBackendAvailability();
  if (isDisposed()) return null;
  if (!canRun) {
    onFallback();
    return null;
  }

  const preSoftwareCheck = detectSoftwareWebGL();
  let renderer: WebGPURenderer;
  try {
    renderer = new WebGPURenderer({
      antialias: !preSoftwareCheck,
      powerPreference: 'high-performance',
      alpha: false,
    });
  } catch {
    onFallback();
    return null;
  }

  try {
    await renderer.init();
  } catch {
    try {
      renderer.dispose();
    } catch {
      // 초기화 실패 렌더러 정리 예외 무시
    }
    onFallback();
    return null;
  }

  if (isDisposed()) {
    try {
      renderer.setAnimationLoop(null);
      renderer.dispose();
    } catch {
      // 언마운트 중 정리 예외 무시
    }
    return null;
  }

  const backend = renderer.backend as {
    isWebGPUBackend?: boolean;
    gl?: WebGL2RenderingContext | null;
    device?: { lost?: Promise<{ reason?: string; message?: string }> } | null;
  };
  const isWebGPU = backend?.isWebGPUBackend === true;
  const tier: Exclude<RendererTier, 'fallback-25d'> = isWebGPU ? 'three-webgpu' : 'three-webgl2';
  const isSoftwareGpu = !isWebGPU && detectSoftwareWebGL();
  let pipelineDisposed = false;

  // m1: WebGPU 백엔드 디바이스 손실(`device.lost`) 감시 — 정상 언마운트가 아닌 손실 시 2.5D 폴백 전환 보장
  if (isWebGPU && backend.device?.lost) {
    void backend.device.lost.then(info => {
      if (pipelineDisposed || isDisposed()) return;
      if (info?.reason === 'destroyed') return;
      onFallback();
    });
  }

  renderer.setPixelRatio(isSoftwareGpu ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.domElement.className = 'ontology-canvas-el';
  renderer.domElement.setAttribute(
    'aria-label',
    'gon-stock03 5층 아키텍처 3D/4D 디지털 트윈 캔버스',
  );
  container.insertBefore(renderer.domElement, container.firstChild);

  const onContextLost = (event: Event) => {
    event.preventDefault();
    onFallback();
  };
  renderer.domElement.addEventListener('webglcontextlost', onContextLost, false);

  // 스튜디오 IBL 반사 환경(PMREM RoomEnvironment): 하드웨어 GPU에서만 생성하고 소프트웨어 WebGL(SwiftShader)에서는
  // 3점 조명 직결 렌더로 전환해 CI/저사양 셰이더 컴파일 및 픽셀당 PBR 비용을 대폭 절감한다.
  let pmrem: PMREMGenerator | null = null;
  let envTarget: RenderTarget | null = null;
  if (!isSoftwareGpu) {
    try {
      pmrem = new PMREMGenerator(renderer);
      const roomEnv = new RoomEnvironment();
      envTarget = pmrem.fromScene(roomEnv, 0.04);
      scene.environment = envTarget.texture;
      roomEnv.dispose();
    } catch {
      // IBL 생성 불가 환경에서는 기본 3점 조명으로 안전 계속
    }
  }

  // 통합 TSL RenderPipeline (GTAO + Normal/Depth CAD Sobel 외곽선 + 선택적 Bloom)
  // 소프트웨어 WebGL(SwiftShader)에서는 지연 생성/우회해 CI 고속·안정 통과를 보장한다.
  let postPipeline: RenderPipeline | null = null;
  let postCamera: Camera = initialCamera;
  let postFailed = false;

  const disposePostPipeline = () => {
    if (postPipeline) {
      try {
        postPipeline.dispose();
      } catch {
        // 후처리 정리 예외 무시
      }
      postPipeline = null;
    }
  };

  const ensurePostPipeline = (camera: Camera): RenderPipeline | null => {
    if (isSoftwareGpu || postFailed) return null;
    if (postPipeline && postCamera === camera) return postPipeline;

    disposePostPipeline();
    postCamera = camera;

    try {
      const prePass = pass(scene, camera);
      prePass.transparent = false;
      prePass.setMRT(mrt({ output: normalView }));
      const prePassNormal = prePass.getTextureNode();
      const prePassDepth = prePass.getTextureNode('depth');

      const scenePass = pass(scene, camera);
      const aoPass = ao(prePassDepth, prePassNormal, camera);
      aoPass.resolutionScale = 0.5;
      aoPass.radius.value = 0.55;
      aoPass.scale.value = 1.15;
      aoPass.samples.value = 8;
      const aoPassOutput = aoPass.getTextureNode();
      scenePass.contextNode = builtinAOContext(aoPassOutput.sample(screenUV).r);

      const sceneColor = scenePass.getTextureNode('output');
      const cadEdgeMask = sobel(prePassNormal);
      const cadEdgeStrength = clamp(luminance(cadEdgeMask).mul(0.24), 0.0, 0.22);
      const cadEdgeGlow = vec4(vec3(0.22, 0.74, 0.97).mul(cadEdgeStrength), 0.0);
      const bloomPass = bloom(sceneColor, 0.34, 0.35, 0.78);

      const pipeline = new RenderPipeline(renderer);
      pipeline.outputNode = sceneColor.add(bloomPass).add(cadEdgeGlow);
      postPipeline = pipeline;
      return postPipeline;
    } catch {
      postFailed = true;
      disposePostPipeline();
      return null;
    }
  };

  return {
    renderer,
    tier,
    isSoftwareGpu,
    setCamera: camera => {
      if (postPipeline && postCamera !== camera) {
        disposePostPipeline();
      }
      postCamera = camera;
    },
    resize: (nextW, nextH) => {
      renderer.setSize(nextW, nextH);
    },
    render: (useHighQualityPost, camera) => {
      if (useHighQualityPost && !isSoftwareGpu && !postFailed) {
        const pipe = ensurePostPipeline(camera);
        if (pipe) {
          try {
            pipe.render();
            return;
          } catch {
            postFailed = true;
            disposePostPipeline();
          }
        }
      }
      renderer.render(scene, camera);
    },
    dispose: () => {
      pipelineDisposed = true;
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      try {
        renderer.setAnimationLoop(null);
      } catch {
        // 애니메이션 루프 해제 예외 무시
      }
      disposePostPipeline();
      if (envTarget) {
        envTarget.dispose();
        envTarget = null;
      }
      if (pmrem) {
        pmrem.dispose();
        pmrem = null;
      }
      try {
        const gl = backend?.gl ?? null;
        renderer.dispose();
        if (gl && !gl.isContextLost()) {
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        }
      } catch {
        // 중복 호출 또는 컨텍스트 미지원 환경 예외 무시
      }
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    },
  };
}
