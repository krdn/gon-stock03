/**
 * 최근 5거래일 KRX 캘린더 산출 및 전략 평가·SignalBook·Autopilot 이벤트 신호 타임라인 빌더.
 * - 민감 식별자(`requestId`·`brokerId`)는 일절 읽지 않으며 프레젠테이션 모드에서는 모든 사유·종목·전략명을 마스킹한다.
 */
import { isKrxTradingDay } from '../../../shared/krx-calendar';
import type { Strategy } from '../../../shared/model';
import type { PaperAutopilotSnapshot } from '../../../shared/paper-autopilot';
import { formatOntologySignal, sanitizeOntologyText } from '../liveAdapter';
import type { LiveHealthTone, StrategyTimelineDay, StrategyTimelineSignal } from '../types';
import { evalStatusLabel } from './compatibility';
import { CLUSTER_HUB_COORDS, SIGNALBOOK_FAMILIES, type SignalBookFamilySpec } from './staticCatalog';

export function toKstIsoDay(isoTimestamp: string | null | undefined): string | null {
  if (!isoTimestamp || typeof isoTimestamp !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoTimestamp.trim())) {
    return isoTimestamp.trim();
  }
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + 9 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

export function shiftCalendarDay(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/** 기준 KST 일자 이하 최근 5 KRX 거래일 목록(과거 → 최신)을 결정론적으로 산출한다. */
export function computeRecentFiveTradingDays(anchorIsoDay?: string | null): string[] {
  const fallbackToday = new Date(Date.now() + 9 * 60 * 60 * 1_000).toISOString().slice(0, 10);
  const startDay = toKstIsoDay(anchorIsoDay) ?? fallbackToday;
  const days: string[] = [];
  let cursor = startDay;
  for (let guard = 0; guard < 30 && days.length < 5; guard += 1) {
    const year = Number(cursor.slice(0, 4));
    const isTrading =
      year >= 2026 && year <= 2027
        ? isKrxTradingDay(cursor)
        : (() => {
            const dow = new Date(`${cursor}T12:00:00Z`).getUTCDay();
            return dow !== 0 && dow !== 6;
          })();
    if (isTrading) {
      days.push(cursor);
    }
    cursor = shiftCalendarDay(cursor, -1);
  }
  return days.reverse();
}

export interface StrategyTimelineBuildInput {
  anchor: string | null | undefined;
  savedStrategies: readonly Strategy[];
  userStrategyMaskedMap: ReadonlyMap<string, { label: string; displayId: string; nodeId: string }>;
  strategyLabelByNodeId: ReadonlyMap<string, string>;
  sbFamilyStats: Readonly<
    Record<SignalBookFamilySpec['id'], { positive: number; negative: number; codes: string[] }>
  >;
  autopilot: PaperAutopilotSnapshot | undefined;
  nodeIdSet: ReadonlySet<string>;
  presentationMode: boolean;
}

/** 저장 전략 evaluations[] · SignalBook 투표 · Autopilot 이벤트를 최근 5거래일 슬롯으로 집계한다. */
export function buildStrategyTimelineDays(input: StrategyTimelineBuildInput): StrategyTimelineDay[] {
  const {
    anchor,
    savedStrategies,
    userStrategyMaskedMap,
    strategyLabelByNodeId,
    sbFamilyStats,
    autopilot,
    nodeIdSet,
    presentationMode,
  } = input;

  const recentFiveDays = computeRecentFiveTradingDays(anchor);
  const signalsByDay = new Map<string, StrategyTimelineSignal[]>();
  for (const day of recentFiveDays) {
    signalsByDay.set(day, []);
  }

  // (a) 저장 전략 evaluations[] (민감 ID: requestId/brokerId 일절 미참조!)
  for (let sIdx = 0; sIdx < savedStrategies.length; sIdx += 1) {
    const strat = savedStrategies[sIdx];
    const evals = strat.evaluations ?? [];
    const masked = userStrategyMaskedMap.get(strat.id);
    const stratLabel = presentationMode
      ? masked?.label ?? '전략 #1'
      : sanitizeOntologyText(strat.name, '저장 전략');
    const nodeId = masked?.nodeId ?? `sl-user-${sIdx}`;
    for (let eIdx = 0; eIdx < evals.length; eIdx += 1) {
      const ev = evals[eIdx];
      const evDay = toKstIsoDay(ev.at);
      if (!evDay || !signalsByDay.has(evDay)) continue;
      const tone: LiveHealthTone =
        ev.status === 'blocked' || ev.status === 'rejected' || ev.status === 'unknown'
          ? 'warning'
          : ev.signal === 'buy' || ev.signal === 'sell'
            ? 'active'
            : 'healthy';
      signalsByDay.get(evDay)!.push({
        id: `tl-eval-${sIdx}-${eIdx}`,
        day: evDay,
        source: 'user_strategy',
        nodeId: nodeIdSet.has(nodeId) ? nodeId : CLUSTER_HUB_COORDS.user.hubId,
        clusterId: 'user',
        strategyLabel: stratLabel,
        signalLabel: formatOntologySignal(ev.signal, presentationMode),
        statusLabel: evalStatusLabel(ev.status),
        tone,
        detail: presentationMode
          ? '프레젠테이션 모드 — 평가 사유 비공개'
          : sanitizeOntologyText(ev.reason, '전략 평가 기록'),
      });
    }
  }

  // (b) Autopilot SignalBook (signalBook.day 일치 거래일)
  const signalBook = autopilot?.signalBook ?? null;
  if (signalBook && signalsByDay.has(signalBook.day)) {
    for (const fam of SIGNALBOOK_FAMILIES) {
      const stats = sbFamilyStats[fam.id];
      const total = stats.positive + stats.negative;
      if (total === 0) continue;
      const famLabel = strategyLabelByNodeId.get(fam.nodeId) ?? fam.label;
      signalsByDay.get(signalBook.day)!.push({
        id: `tl-sb-${signalBook.day}-${fam.id}`,
        day: signalBook.day,
        source: 'signalbook',
        nodeId: nodeIdSet.has(fam.nodeId) ? fam.nodeId : CLUSTER_HUB_COORDS.signalbook.hubId,
        clusterId: 'signalbook',
        strategyLabel: famLabel,
        signalLabel: presentationMode ? '••' : `+${stats.positive} / -${stats.negative}`,
        statusLabel: 'SignalBook 투표',
        tone: 'active',
        detail: presentationMode
          ? '프레젠테이션 모드 — 후보 종목·투표 상세 비공개'
          : `매수 표 ${stats.positive}건 · 매도 표 ${stats.negative}건`,
      });
    }
  }

  // (c) Autopilot 신호·주문 이벤트 (`signal_book` · `shadow_signal` · `order_submitted` · `order_blocked`)
  const autopilotEvents = autopilot?.events ?? [];
  for (const ev of autopilotEvents) {
    if (!signalsByDay.has(ev.day)) continue;
    if (
      ev.kind !== 'signal_book' &&
      ev.kind !== 'shadow_signal' &&
      ev.kind !== 'order_submitted' &&
      ev.kind !== 'order_blocked'
    ) {
      continue;
    }
    const tone: LiveHealthTone =
      ev.kind === 'order_blocked' || ev.level === 'warning' || ev.level === 'error'
        ? 'warning'
        : 'active';
    signalsByDay.get(ev.day)!.push({
      id: `tl-ap-${ev.id}`,
      day: ev.day,
      source: 'autopilot_event',
      nodeId: CLUSTER_HUB_COORDS.signalbook.hubId,
      clusterId: 'signalbook',
      strategyLabel: presentationMode ? 'SignalBook 이벤트' : sanitizeOntologyText(ev.title, 'SignalBook 이벤트'),
      signalLabel: presentationMode ? '••' : ev.kind === 'shadow_signal' ? 'Shadow 신호' : ev.kind === 'order_blocked' ? '차단' : '신호',
      statusLabel: ev.kind === 'order_blocked' ? '가드 차단' : '자율 관측',
      tone,
      detail: presentationMode ? '프레젠테이션 모드 — 이벤트 상세 비공개' : sanitizeOntologyText(ev.detail, ''),
    });
  }

  return recentFiveDays.map(day => {
    const daySignals = signalsByDay.get(day) ?? [];
    const activeSet = new Set<string>();
    for (const sig of daySignals) {
      activeSet.add(sig.nodeId);
      activeSet.add(CLUSTER_HUB_COORDS[sig.clusterId].hubId);
    }
    return {
      day,
      shortLabel: day.slice(5),
      isEmpty: daySignals.length === 0,
      signals: daySignals,
      activeNodeIds: [...activeSet].filter(id => nodeIdSet.has(id)),
    };
  });
}
