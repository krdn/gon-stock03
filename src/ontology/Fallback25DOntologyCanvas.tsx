import { useEffect, useRef } from 'react';
import type { OntologyCanvasProps } from './canvasTypes';
import { ONTOLOGY_DECKS, ONTOLOGY_DECK_MAP, ONTOLOGY_X_AXIS_TICKS } from './graphData';
import { computeExplodedY, computeLinkVisibilityTier, computeNodePosition } from './graphEngine';
import type { LiveHealthTone, OntologyNode } from './types';

interface ProjectedPoint {
  sx: number;
  sy: number;
  depth: number;
  scale: number;
}

const TONE_HEX: Record<LiveHealthTone, string> = {
  healthy: '#38bdf8',
  active: '#34d399',
  warning: '#fbbf24',
  alert: '#f87171',
  locked: '#fb7185',
};

const RELATION_HEX: Record<string, string> = {
  시그널: '#38bdf8',
  '리스크 검증': '#34d399',
  '주문 전송': '#c084fc',
  '원장 기록': '#f59e0b',
  '게이트 차단': '#fb7185',
  격리: '#94a3b8',
  '복구·대사': '#2dd4bf',
  '데이터 공급': '#38bdf8',
  '지표 산출': '#34d399',
  '전략 소속': '#c084fc',
  '환경·한도 검증': '#f59e0b',
  '실행 경로(표시)': '#fb7185',
};

/**
 * 무의존성 2.5D HTML5 Canvas 3D 투영 폴백 렌더러.
 * WebGL 미지원·컨텍스트 유실·헤드리스 소프트웨어 GPU 환경에서도 5층 유리 데크, Focus+Context,
 * 한글 관계 뱃지, 육각 게이트 쉴드, 4D 충격파, 위성 궤도, 4D 단계 콜아웃 핀을 동등하게 렌더링한다.
 */
export function Fallback25DOntologyCanvas(props: OntologyCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // WebGL OrbitControls와 동일한 yaw 방향(yaw -= dx)과 yaw-회전 패닝 상태 유지
  const camRef = useRef({
    yaw: -0.62,
    pitch: 0.44,
    zoom: 1.0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    dragging: false,
    panning: false,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  const screenNodesRef = useRef<Array<{ id: string; sx: number; sy: number; r: number; depth: number }>>([]);
  const requestRenderRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    camRef.current.yaw = -0.62;
    camRef.current.pitch = 0.44;
    camRef.current.zoom = 1.0;
    camRef.current.targetX = 0;
    camRef.current.targetY = 0;
    camRef.current.targetZ = 0;
    requestRenderRef.current?.();
  }, [props.resetToken]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let width = container.clientWidth || 800;
    let height = container.clientHeight || 560;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = Math.max(200, container.clientWidth || 800);
      height = Math.max(320, container.clientHeight || 560);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();

    const project = (x: number, y: number, z: number): ProjectedPoint => {
      const cam = camRef.current;
      const dx = x - cam.targetX;
      const dy = y - cam.targetY;
      const dz = z - cam.targetZ;

      const cosY = Math.cos(cam.yaw);
      const sinY = Math.sin(cam.yaw);
      const rx = dx * cosY - dz * sinY;
      const rz = dx * sinY + dz * cosY;

      const cosP = Math.cos(cam.pitch);
      const sinP = Math.sin(cam.pitch);
      const ry = dy * cosP - rz * sinP;
      const rz2 = dy * sinP + rz * cosP;

      const baseScale = Math.min(width, height) * 0.037 * cam.zoom;
      if (propsRef.current.cameraMode === 'orthographic') {
        return {
          sx: width * 0.5 + rx * baseScale,
          sy: height * 0.52 - ry * baseScale,
          depth: rz2,
          scale: baseScale / 26,
        };
      }
      const dist = 34;
      const persp = dist / Math.max(8, dist - rz2);
      return {
        sx: width * 0.5 + rx * baseScale * persp,
        sy: height * 0.52 - ry * baseScale * persp,
        depth: rz2,
        scale: (baseScale * persp) / 26,
      };
    };

    const drawHexagon = (cx: number, cy: number, radius: number) => {
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI / 3) * i - Math.PI / 6;
        const px = cx + Math.cos(a) * radius;
        const py = cy + Math.sin(a) * radius;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    };

    const drawNodeShape = (
      node: OntologyNode,
      p: ProjectedPoint,
      color: string,
      isHighlighted: boolean,
      isDimmed: boolean,
      shieldActive: boolean,
      timeSec: number,
    ) => {
      const r = Math.max(
        node.isInstancedMember ? 5.5 : 7,
        (node.isHardGate ? 14 : node.isInstancedMember ? 7.5 : node.role === 'plane' ? 13 : 11) * p.scale,
      );
      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.28 : 1;

      if (isHighlighted || shieldActive) {
        const glow = ctx.createRadialGradient(p.sx, p.sy, r * 0.2, p.sx, p.sy, r * 2.4);
        glow.addColorStop(0, shieldActive ? 'rgba(251,113,133,0.48)' : `${color}55`);
        glow.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, r * 2.4, 0, Math.PI * 2);
        ctx.fill();
      }

      if (node.isHardGate) {
        drawHexagon(p.sx, p.sy, r * 1.12);
        ctx.fillStyle = '#1b1122';
        ctx.fill();
        ctx.lineWidth = shieldActive ? 2.4 : 1.5;
        ctx.strokeStyle = shieldActive ? '#fda4af' : '#fb7185';
        ctx.stroke();

        // 육각 방어막 쉴드 돔
        const shieldR = r * (shieldActive ? 1.85 + Math.sin(timeSec * 4) * 0.14 : 1.45);
        drawHexagon(p.sx, p.sy, shieldR);
        ctx.strokeStyle = shieldActive ? 'rgba(251,113,133,0.85)' : 'rgba(251,113,133,0.28)';
        ctx.lineWidth = shieldActive ? 1.8 : 1;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (node.role === 'plane') {
        ctx.fillStyle = node.isLockedPlane ? 'rgba(136,19,55,0.55)' : 'rgba(15,23,42,0.78)';
        ctx.strokeStyle = node.isLockedPlane ? '#fb7185' : color;
        ctx.lineWidth = isHighlighted ? 2.2 : 1.4;
        ctx.beginPath();
        ctx.rect(p.sx - r * 1.25, p.sy - r * 0.72, r * 2.5, r * 1.44);
        ctx.fill();
        ctx.stroke();
      } else if (node.role === 'data-ledger') {
        ctx.fillStyle = '#141f31';
        ctx.strokeStyle = color;
        ctx.lineWidth = isHighlighted ? 2.2 : 1.4;
        ctx.beginPath();
        ctx.ellipse(p.sx, p.sy - r * 0.45, r * 0.95, r * 0.42, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(p.sx, p.sy + r * 0.42, r * 0.95, r * 0.42, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (node.role === 'ai-quant') {
        ctx.fillStyle = '#0e1d30';
        ctx.strokeStyle = color;
        ctx.lineWidth = isHighlighted ? 2.2 : 1.4;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, r * 0.85, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(p.sx, p.sy, r * 1.32, r * 0.5, timeSec * 0.6, 0, Math.PI * 2);
        ctx.strokeStyle = `${color}aa`;
        ctx.stroke();
      } else {
        ctx.fillStyle = '#111d2e';
        ctx.strokeStyle = color;
        ctx.lineWidth = isHighlighted ? 2.2 : 1.4;
        ctx.beginPath();
        ctx.roundRect(p.sx - r * 0.95, p.sy - r * 0.78, r * 1.9, r * 1.56, 4);
        ctx.fill();
        ctx.stroke();
      }

      // 내부 발광 코어
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, Math.max(2.5, r * 0.3), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    const renderFrame = (nowMs: number) => {
      rafId = 0;
      const p = propsRef.current;
      const timeSec = p.reducedMotion ? 0 : nowMs * 0.001;

      ctx.save();
      ctx.scale(dpr, dpr);

      // 깊은 팔란티어 다크 캔버스 배경
      const bg = ctx.createLinearGradient(0, 0, 0, height);
      bg.addColorStop(0, '#040914');
      bg.addColorStop(0.55, '#071020');
      bg.addColorStop(1, '#050b16');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      // 1. 5층 유리 데크 + 격자선 (하층 L1 → 상층 L5)
      const activeDecks = p.decks ?? ONTOLOGY_DECKS;
      const activeDeckMap = new Map(activeDecks.map(d => [d.id, d]));
      const activeTicks = p.xAxisTicks ?? ONTOLOGY_X_AXIS_TICKS;
      const deckOrder = [...activeDecks].reverse();
      for (const deck of deckOrder) {
        const y = computeExplodedY(deck.id, p.explodeFactor);
        const c1 = project(-11.4, y, -4.4);
        const c2 = project(11.4, y, -4.4);
        const c3 = project(11.4, y, 4.4);
        const c4 = project(-11.4, y, 4.4);

        ctx.beginPath();
        ctx.moveTo(c1.sx, c1.sy);
        ctx.lineTo(c2.sx, c2.sy);
        ctx.lineTo(c3.sx, c3.sy);
        ctx.lineTo(c4.sx, c4.sy);
        ctx.closePath();
        ctx.fillStyle = 'rgba(13, 25, 44, 0.38)';
        ctx.fill();
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = `${deck.accent}66`;
        ctx.stroke();

        // 에칭 좌표 격자
        ctx.strokeStyle = `${deck.accent}18`;
        ctx.lineWidth = 0.75;
        for (let gx = -9; gx <= 9; gx += 3) {
          const a = project(gx, y, -4.4);
          const b = project(gx, y, 4.4);
          ctx.beginPath();
          ctx.moveTo(a.sx, a.sy);
          ctx.lineTo(b.sx, b.sy);
          ctx.stroke();
        }
        for (let gz = -2; gz <= 2; gz += 2) {
          const a = project(-11.4, y, gz);
          const b = project(11.4, y, gz);
          ctx.beginPath();
          ctx.moveTo(a.sx, a.sy);
          ctx.lineTo(b.sx, b.sy);
          ctx.stroke();
        }

        // 데크 좌전면 라벨
        const labelPt = project(-11.2, y, 4.2);
        ctx.font = '600 10.5px "Noto Sans KR", sans-serif';
        ctx.fillStyle = deck.accent;
        ctx.textAlign = 'left';
        ctx.fillText(deck.label, Math.max(10, labelPt.sx - 6), labelPt.sy + 14);
      }

      // 2. X축 운영 흐름 레일 (L1 데크 전면)
      const railY = computeExplodedY('L1', p.explodeFactor) - 0.15;
      const railStart = project(-10.5, railY, 5.1);
      const railEnd = project(10.5, railY, 5.1);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(railStart.sx, railStart.sy);
      ctx.lineTo(railEnd.sx, railEnd.sy);
      ctx.stroke();

      ctx.font = '500 9.5px "Noto Sans KR", sans-serif';
      ctx.textAlign = 'center';
      for (const tick of activeTicks) {
        const tp = project(tick.x, railY, 5.1);
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(tp.sx, tp.sy, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(tick.label, tp.sx, tp.sy + 14);
      }

      // 3. 노드 좌표 계산
      const nodePosMap = new Map<string, [number, number, number]>();
      const nodeProjMap = new Map<string, ProjectedPoint>();
      for (const node of p.nodes) {
        const pos = computeNodePosition(node, p.explodeFactor);
        nodePosMap.set(node.id, pos);
        nodeProjMap.set(node.id, project(pos[0], pos[1], pos[2]));
      }

      // 4. 링크 (3단계 Focus + Context) + 한글 관계 뱃지 (충돌 제거)
      const focusCtx = {
        selectedNodeId: p.selectedNodeId,
        hoveredNodeId: p.hoveredNodeId,
        activeLinkIds: p.activeLinkIds,
      };
      const hasFocus =
        p.selectedNodeId !== null || p.hoveredNodeId !== null || p.activeNodeIds.size > 0;
      const drawnBadges: Array<{ x: number; y: number; w: number; h: number }> = [];

      for (const link of p.links) {
        const tier = computeLinkVisibilityTier(link, focusCtx);
        const sPos = nodePosMap.get(link.source);
        const tPos = nodePosMap.get(link.target);
        if (!sPos || !tPos) continue;
        const sp = nodeProjMap.get(link.source)!;
        const tp = nodeProjMap.get(link.target)!;
        const midX = (sPos[0] + tPos[0]) * 0.5;
        const midY = (sPos[1] + tPos[1]) * 0.5 + 0.65;
        const midZ = (sPos[2] + tPos[2]) * 0.5;
        const mp = project(midX, midY, midZ);
        const col = RELATION_HEX[link.relation] ?? '#38bdf8';

        ctx.save();
        if (tier === 'context') {
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.07)';
          ctx.lineWidth = 0.8;
        } else if (tier === 'backbone') {
          ctx.strokeStyle = `${col}66`;
          ctx.lineWidth = 1.5;
        } else {
          ctx.strokeStyle = col;
          ctx.lineWidth = 2.8;
          ctx.shadowColor = col;
          ctx.shadowBlur = 8;
        }

        ctx.beginPath();
        ctx.moveTo(sp.sx, sp.sy);
        ctx.quadraticCurveTo(mp.sx, mp.sy, tp.sx, tp.sy);
        ctx.stroke();

        if (tier === 'active') {
          // 흐름 펄스 점 + 방향 화살촉
          const tPulse = (timeSec * 0.55) % 1;
          const px = (1 - tPulse) * (1 - tPulse) * sp.sx + 2 * (1 - tPulse) * tPulse * mp.sx + tPulse * tPulse * tp.sx;
          const py = (1 - tPulse) * (1 - tPulse) * sp.sy + 2 * (1 - tPulse) * tPulse * mp.sy + tPulse * tPulse * tp.sy;
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(px, py, 3.2, 0, Math.PI * 2);
          ctx.fill();

          const angle = Math.atan2(tp.sy - mp.sy, tp.sx - mp.sx);
          const ax = tp.sx - Math.cos(angle) * 14;
          const ay = tp.sy - Math.sin(angle) * 14;
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.moveTo(ax + Math.cos(angle) * 6, ay + Math.sin(angle) * 6);
          ctx.lineTo(ax + Math.cos(angle + 2.5) * 5, ay + Math.sin(angle + 2.5) * 5);
          ctx.lineTo(ax + Math.cos(angle - 2.5) * 5, ay + Math.sin(angle - 2.5) * 5);
          ctx.closePath();
          ctx.fill();

          // 충돌 회피 한글 관계 뱃지
          if (drawnBadges.length < 7) {
            const bx = (sp.sx + 2 * mp.sx + tp.sx) * 0.25;
            const by = (sp.sy + 2 * mp.sy + tp.sy) * 0.25;
            const bw = 62;
            const bh = 18;
            const collides = drawnBadges.some(
              b => Math.abs(b.x - bx) < (b.w + bw) * 0.52 && Math.abs(b.y - by) < (b.h + bh) * 0.58,
            );
            if (!collides) {
              drawnBadges.push({ x: bx, y: by, w: bw, h: bh });
              ctx.shadowBlur = 0;
              ctx.fillStyle = 'rgba(7, 15, 29, 0.9)';
              ctx.strokeStyle = col;
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.roundRect(bx - bw / 2, by - bh / 2, bw, bh, 4);
              ctx.fill();
              ctx.stroke();
              ctx.fillStyle = '#f1f5f9';
              ctx.font = '600 9.5px "Noto Sans KR", sans-serif';
              ctx.textAlign = 'center';
              ctx.fillText(link.relation, bx, by + 3.5);
            }
          }
        }
        ctx.restore();
      }

      // 5. 4D 충격파 링
      for (const wfId of p.wavefrontNodeIds) {
        const pos = nodePosMap.get(wfId);
        if (!pos) continue;
        const wp = project(pos[0], pos[1], pos[2]);
        const phase = (timeSec * 0.8) % 1;
        const rad = (14 + phase * 42) * wp.scale;
        ctx.save();
        ctx.strokeStyle = `rgba(248, 113, 113, ${(1 - phase) * 0.85})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(wp.sx, wp.sy, rad, rad * 0.52, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // 6. 깊이 정렬 후 수직 테더 + 바닥 접촉 링 + 복합 노드 조형
      const sortedNodes = [...p.nodes].sort(
        (a, b) => (nodeProjMap.get(a.id)?.depth ?? 0) - (nodeProjMap.get(b.id)?.depth ?? 0),
      );
      const hitList: Array<{ id: string; sx: number; sy: number; r: number; depth: number }> = [];
      const drawnNodeLabels: Array<{ x: number; y: number }> = [];

      for (const node of sortedNodes) {
        const pos = nodePosMap.get(node.id)!;
        const np = nodeProjMap.get(node.id)!;
        const deckY = computeExplodedY(node.layer, p.explodeFactor);
        const floorPt = project(pos[0], deckY, pos[2]);
        const deck = activeDeckMap.get(node.layer) ?? ONTOLOGY_DECK_MAP.get(node.layer);
        const overlay = p.telemetry.nodeOverlays[node.id];
        const color = overlay ? TONE_HEX[overlay.tone] : deck?.accent ?? '#38bdf8';

        const isSelected = p.selectedNodeId === node.id;
        const isHovered = p.hoveredNodeId === node.id;
        const isActive = p.activeNodeIds.has(node.id);
        const isNeighbor =
          p.selectedNodeId !== null &&
          p.links.some(
            l =>
              (l.source === p.selectedNodeId && l.target === node.id) ||
              (l.target === p.selectedNodeId && l.source === node.id),
          );
        const isHighlighted = isSelected || isHovered || isActive || isNeighbor;
        const isDimmed = hasFocus && !isHighlighted && !p.shieldGateIds.has(node.id);
        const shieldActive =
          node.isHardGate === true && (p.shieldGateIds.has(node.id) || overlay?.shieldFlare === true);

        // 수직 테더 + 바닥 접촉 링
        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.2 : 0.72;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(floorPt.sx, floorPt.sy);
        ctx.lineTo(np.sx, np.sy);
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(floorPt.sx, floorPt.sy, 7 * np.scale, 3.2 * np.scale, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        drawNodeShape(node, np, color, isHighlighted, isDimmed, shieldActive, timeSec);
        hitList.push({
          id: node.id,
          sx: np.sx,
          sy: np.sy,
          r: Math.max(node.isInstancedMember ? 12 : 16, (node.isInstancedMember ? 11 : 15) * np.scale),
          depth: np.depth,
        });

        // 노드 라벨 (2D 충돌 회피 — 선택·호버·활성은 최우선 유지)
        const ly = np.sy + Math.max(18, 17 * np.scale);
        const mustShow = isSelected || isHovered;
        const collides =
          !mustShow &&
          drawnNodeLabels.some(lb => Math.abs(lb.x - np.sx) < 74 && Math.abs(lb.y - ly) < 17);
        if (!collides) {
          drawnNodeLabels.push({ x: np.sx, y: ly });
          ctx.save();
          ctx.globalAlpha = isDimmed ? 0.32 : 0.96;
          ctx.font = `${isSelected || isActive ? '700' : '500'} 10.5px "Noto Sans KR", sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillStyle = isSelected || isActive ? '#ffffff' : '#dbeafe';
          ctx.fillText(node.shortLabel, np.sx, ly);
          ctx.restore();
        }
      }
      screenNodesRef.current = hitList;

      // 7. 3D 궤도 위성 (선택된 노드 주위)
      if (p.satellites.length > 0 && p.selectedNodeId) {
        const parentPos = nodePosMap.get(p.selectedNodeId);
        const parentProj = nodeProjMap.get(p.selectedNodeId);
        if (parentPos && parentProj) {
          for (const sat of p.satellites) {
            const angle = sat.orbitAngle + timeSec * 0.28;
            const sx3 = parentPos[0] + Math.cos(angle) * sat.orbitRadius;
            const sy3 = parentPos[1] + sat.orbitHeightOffset;
            const sz3 = parentPos[2] + Math.sin(angle) * sat.orbitRadius;
            const sp = project(sx3, sy3, sz3);
            const satColor = TONE_HEX[sat.tone];

            ctx.save();
            ctx.strokeStyle = `${satColor}88`;
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(parentProj.sx, parentProj.sy);
            ctx.lineTo(sp.sx, sp.sy);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = '#0f172a';
            ctx.strokeStyle = satColor;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(sp.sx, sp.sy, 6.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            ctx.font = '600 9.5px "Noto Sans KR", sans-serif';
            ctx.fillStyle = '#e2e8f0';
            ctx.textAlign = 'center';
            ctx.fillText(sat.label, sp.sx, sp.sy - 10);
            ctx.restore();
          }
        }
      }

      // 8. 4D 앵커 단계 콜아웃 핀
      const drawnCallouts: Array<{ x: number; y: number }> = [];
      for (const pin of p.callouts) {
        const np = nodeProjMap.get(pin.nodeId);
        if (!np) continue;
        let cx = np.sx;
        let cy = np.sy - 30;
        while (drawnCallouts.some(c => Math.abs(c.x - cx) < 110 && Math.abs(c.y - cy) < 26)) {
          cy -= 28;
        }
        drawnCallouts.push({ x: cx, y: cy });
        const toneColor =
          pin.tone === 'danger'
            ? '#f87171'
            : pin.tone === 'shield'
              ? '#fb7185'
              : pin.tone === 'warning'
                ? '#fbbf24'
                : pin.tone === 'recovery'
                  ? '#34d399'
                  : '#38bdf8';
        const text = `${pin.badge} ${pin.title}`;
        ctx.save();
        ctx.font = '700 10.5px "Noto Sans KR", sans-serif';
        const tw = ctx.measureText(text).width + 18;
        ctx.fillStyle = 'rgba(7, 13, 25, 0.94)';
        ctx.strokeStyle = toneColor;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(cx - tw / 2, cy - 12, tw, 23, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'center';
        ctx.fillText(text, cx, cy + 3.5);
        ctx.restore();
      }

      ctx.restore();

      if (!document.hidden && !p.reducedMotion) {
        rafId = window.requestAnimationFrame(renderFrame);
      }
    };

    const scheduleRender = () => {
      if (document.hidden || rafId !== 0) return;
      rafId = window.requestAnimationFrame(renderFrame);
    };
    requestRenderRef.current = scheduleRender;

    const ro = new ResizeObserver(() => {
      resize();
      scheduleRender();
    });
    ro.observe(container);

    const onVisibility = () => {
      if (!document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        scheduleRender();
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      camRef.current.zoom = Math.max(0.55, Math.min(2.1, camRef.current.zoom - e.deltaY * 0.0008));
      scheduleRender();
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    document.addEventListener('visibilitychange', onVisibility);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);
    scheduleRender();

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      requestRenderRef.current = null;
    };
  }, []);

  useEffect(() => {
    requestRenderRef.current?.();
  }, [
    props.nodes,
    props.links,
    props.decks,
    props.xAxisTicks,
    props.selectedNodeId,
    props.hoveredNodeId,
    props.activeNodeIds,
    props.activeLinkIds,
    props.wavefrontNodeIds,
    props.shieldGateIds,
    props.satellites,
    props.callouts,
    props.cameraMode,
    props.explodeFactor,
    props.reducedMotion,
    props.resetToken,
    props.telemetry,
  ]);

  const hitTest = (clientX: number, clientY: number): string | null => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const list = screenNodesRef.current;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      const dx = x - item.sx;
      const dy = y - item.sy;
      if (dx * dx + dy * dy <= item.r * item.r) {
        return item.id;
      }
    }
    return null;
  };

  return (
    <div
      ref={containerRef}
      className="ontology-canvas-stage"
      data-renderer={props.isSuspenseFallback ? 'fallback-25d-loading' : 'fallback-25d'}
    >
      <canvas
        ref={canvasRef}
        className="ontology-canvas-el"
        aria-label="gon-stock03 5층 아키텍처 2.5D 디지털 트윈 캔버스"
        onPointerDown={e => {
          camRef.current.dragging = true;
          camRef.current.panning = e.button === 2 || e.shiftKey;
          camRef.current.lastX = e.clientX;
          camRef.current.lastY = e.clientY;
          camRef.current.moved = false;
        }}
        onPointerMove={e => {
          if (camRef.current.dragging) {
            const dx = e.clientX - camRef.current.lastX;
            const dy = e.clientY - camRef.current.lastY;
            if (Math.abs(dx) + Math.abs(dy) > 3) camRef.current.moved = true;
            camRef.current.lastX = e.clientX;
            camRef.current.lastY = e.clientY;
            if (camRef.current.panning) {
              const cosY = Math.cos(camRef.current.yaw);
              const sinY = Math.sin(camRef.current.yaw);
              const step = 0.03 / camRef.current.zoom;
              camRef.current.targetX -= (dx * cosY) * step;
              camRef.current.targetZ += (dx * sinY) * step;
              camRef.current.targetY += dy * step;
            } else {
              // WebGL OrbitControls와 일관된 yaw 부호(-= dx)
              camRef.current.yaw -= dx * 0.0065;
              camRef.current.pitch = Math.max(-0.2, Math.min(1.25, camRef.current.pitch + dy * 0.0055));
            }
            requestRenderRef.current?.();
            return;
          }
          const hit = hitTest(e.clientX, e.clientY);
          if (hit !== props.hoveredNodeId) {
            props.onHoverNode(hit);
          }
        }}
        onPointerUp={e => {
          const wasMoved = camRef.current.moved;
          camRef.current.dragging = false;
          camRef.current.panning = false;
          if (!wasMoved) {
            const hit = hitTest(e.clientX, e.clientY);
            props.onSelectNode(hit);
          }
        }}
        onPointerLeave={() => {
          camRef.current.dragging = false;
          if (props.hoveredNodeId !== null) props.onHoverNode(null);
        }}
      />
      <div className="ontology-renderer-pill" aria-hidden="true">
        2.5D Canvas 호환 모드
      </div>
    </div>
  );
}
