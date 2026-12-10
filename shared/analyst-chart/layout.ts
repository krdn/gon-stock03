/** 말풍선 배치 입력 항목. */
export interface CalloutLayoutInput {
  id: string;
  step: number;
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  anchor: 'above' | 'below';
}

/** 차트 플롯 영역 및 여백 제약. */
export interface CalloutLayoutBounds {
  plotWidth: number;
  plotHeight: number;
  paddingX?: number;
  paddingY?: number;
  gap?: number;
  anchorOffset?: number;
}

/** 계산된 말풍선 배치 결과. */
export interface CalloutLayoutResult {
  id: string;
  step: number;
  anchorX: number;
  anchorY: number;
  left: number;
  top: number;
  width: number;
  height: number;
  visible: boolean;
  shifted: boolean;
}

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function overlapArea(a: Box, b: Box, gap: number): number {
  const xOverlap = Math.min(a.left + a.width + gap, b.left + b.width) - Math.max(a.left - gap, b.left);
  if (xOverlap <= 0) return 0;
  const yOverlap = Math.min(a.top + a.height + gap, b.top + b.height) - Math.max(a.top - gap, b.top);
  if (yOverlap <= 0) return 0;
  return xOverlap * yOverlap;
}

/**
 * 차트 픽셀 좌표(`x`, `y`)를 받아 말풍선 간 겹침을 결정론적으로 해소하고,
 * 플롯 영역 밖(`x === null || y === null` 또는 범위 초과) 말풍선은 `visible: false`로 제외한다.
 */
export function resolveCalloutLayout(
  items: readonly CalloutLayoutInput[],
  bounds: CalloutLayoutBounds,
): CalloutLayoutResult[] {
  const { plotWidth, plotHeight } = bounds;
  const padX = Math.max(0, bounds.paddingX ?? 8);
  const padY = Math.max(0, bounds.paddingY ?? 8);
  const gap = Math.max(0, bounds.gap ?? 8);
  const anchorOffset = Math.max(4, bounds.anchorOffset ?? 14);

  const results = new Map<string, CalloutLayoutResult>();
  const visibleItems: CalloutLayoutInput[] = [];

  for (const item of items) {
    const inBounds =
      plotWidth > 0 &&
      plotHeight > 0 &&
      item.x !== null &&
      item.y !== null &&
      Number.isFinite(item.x) &&
      Number.isFinite(item.y) &&
      item.x >= 0 &&
      item.x <= plotWidth &&
      item.y >= 0 &&
      item.y <= plotHeight &&
      item.width > 0 &&
      item.height > 0;

    if (!inBounds) {
      results.set(item.id, {
        id: item.id,
        step: item.step,
        anchorX: 0,
        anchorY: 0,
        left: 0,
        top: 0,
        width: item.width,
        height: item.height,
        visible: false,
        shifted: false,
      });
      continue;
    }
    visibleItems.push(item);
  }

  const ordered = [...visibleItems].sort(
    (a, b) => (a.x! - b.x!) || (a.step - b.step) || a.id.localeCompare(b.id),
  );

  const placed: Box[] = [];

  for (const item of ordered) {
    const ax = item.x!;
    const ay = item.y!;
    const minLeft = padX;
    const maxLeft = Math.max(padX, plotWidth - padX - item.width);
    const minTop = padY;
    const maxTop = Math.max(padY, plotHeight - padY - item.height);

    const preferredLeft = clamp(ax - item.width / 2, minLeft, maxLeft);
    const aboveTop = ay - anchorOffset - item.height;
    const belowTop = ay + anchorOffset;
    const preferredTop =
      item.anchor === 'above'
        ? clamp(aboveTop >= minTop ? aboveTop : belowTop, minTop, maxTop)
        : clamp(belowTop <= maxTop ? belowTop : aboveTop, minTop, maxTop);
    const flippedTop =
      item.anchor === 'above'
        ? clamp(belowTop, minTop, maxTop)
        : clamp(aboveTop, minTop, maxTop);

    const stepY = item.height + gap;
    const stepX = Math.max(24, Math.round(item.width * 0.55) + gap);

    const topCandidates = [
      preferredTop,
      clamp(preferredTop - stepY, minTop, maxTop),
      clamp(preferredTop + stepY, minTop, maxTop),
      flippedTop,
      clamp(flippedTop + stepY, minTop, maxTop),
      clamp(flippedTop - stepY, minTop, maxTop),
      clamp(preferredTop - 2 * stepY, minTop, maxTop),
      clamp(preferredTop + 2 * stepY, minTop, maxTop),
      clamp(preferredTop - 3 * stepY, minTop, maxTop),
      clamp(preferredTop + 3 * stepY, minTop, maxTop),
    ];

    const leftCandidates = [
      preferredLeft,
      clamp(preferredLeft + stepX, minLeft, maxLeft),
      clamp(preferredLeft - stepX, minLeft, maxLeft),
      clamp(preferredLeft + 2 * stepX, minLeft, maxLeft),
      clamp(preferredLeft - 2 * stepX, minLeft, maxLeft),
    ];

    let bestBox: Box = {
      left: preferredLeft,
      top: preferredTop,
      width: item.width,
      height: item.height,
    };
    let bestOverlap = Infinity;
    let bestDist = Infinity;

    outer: for (const top of topCandidates) {
      for (const left of leftCandidates) {
        const candidate: Box = { left, top, width: item.width, height: item.height };
        let totalOverlap = 0;
        for (const existing of placed) {
          totalOverlap += overlapArea(candidate, existing, gap);
        }
        const dist = Math.hypot(left - preferredLeft, top - preferredTop);
        if (totalOverlap === 0) {
          bestBox = candidate;
          bestOverlap = 0;
          break outer;
        }
        if (totalOverlap < bestOverlap || (totalOverlap === bestOverlap && dist < bestDist)) {
          bestBox = candidate;
          bestOverlap = totalOverlap;
          bestDist = dist;
        }
      }
    }

    placed.push(bestBox);
    results.set(item.id, {
      id: item.id,
      step: item.step,
      anchorX: ax,
      anchorY: ay,
      left: Math.round(bestBox.left),
      top: Math.round(bestBox.top),
      width: item.width,
      height: item.height,
      visible: true,
      shifted:
        Math.abs(bestBox.left - preferredLeft) >= 1 ||
        Math.abs(bestBox.top - preferredTop) >= 1,
    });
  }

  return items.map(item => results.get(item.id)!);
}
