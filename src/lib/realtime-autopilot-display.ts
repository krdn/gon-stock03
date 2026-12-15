import { resolveConfirmedKrxHours } from '../../shared/krx-calendar.ts';
import type { PaperAutopilotSnapshot } from '../../shared/paper-autopilot.ts';
import type { RealtimeStatus } from '../../shared/realtime.ts';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * 클라이언트 보간 시각(`serverNow`)과 서버 `sessionOpen()` 경계 간 종료 직전/직후
 * 수 초 오차(폴링 간격·네트워크 지연·시세 신선도 창)를 보수적으로 차단하는 폐장 안전 여유(ms).
 */
export const KRX_REGULAR_SESSION_CLOSE_MARGIN_MS = 10_000;

/** `RealtimeStatus` 및 `/paper` 실시간 HUD의 자율 WS 구분 표시 모델. */
export interface RealtimeAutopilotDisplay {
  fresh: boolean;
  allowed: boolean;
  isAutopilotSingleSymbolIdle: boolean;
  subscribedCount: number;
  statusLine: string;
  messageLine: string;
  hudSummary: { tone: 'info'; value: string; sub: string } | null;
}

/**
 * 서버 시각(`serverNow`)이 KRX 확정 정규장 거래 시간대 내부인지 보수적으로 판별한다.
 * - 폐장 시각(`hours.close`) 직전 `closeMarginMs`(기본 10초) 구간은 클라이언트 보간 시각과
 *   서버 세부 세션 경계 차이에 의한 장 마감 직후 완화 배너 오표시를 막기 위해 Fail-Closed(`false`) 처리한다.
 */
export function isKrxRegularSessionOpen(
  serverNow: number,
  closeMarginMs: number = KRX_REGULAR_SESSION_CLOSE_MARGIN_MS,
): boolean {
  if (!Number.isFinite(serverNow)) return false;
  const kstDay = new Date(serverNow + KST_OFFSET_MS).toISOString().slice(0, 10);
  const hours = resolveConfirmedKrxHours(kstDay);
  if (!hours) return false;
  const begin = Date.parse(`${kstDay}T${hours.open}:00+09:00`);
  const end = Date.parse(`${kstDay}T${hours.close}:00+09:00`);
  const safeMargin = Number.isFinite(closeMarginMs) && closeMarginMs > 0 ? closeMarginMs : 0;
  const effectiveEnd = end - safeMargin;
  return (
    Number.isFinite(begin)
    && Number.isFinite(effectiveEnd)
    && begin < effectiveEnd
    && serverNow >= begin
    && serverNow < effectiveEnd
  );
}

/**
 * 자율 모의매매가 `live_ws`로 정상 가동 중이면서 단일 대표 종목의 시세 미수신/지연으로
 * `realtime.ordersAllowed === false`가 된 경우를 실제 실시간 장애와 구분해 안내 문구를 생성한다.
 * 장외 시간대·revision 불일치·연결/대조 오류 등 시세 지연 외 사유에서는 완화 표시를 적용하지 않으며,
 * 수동 단건 주문이 현재 시세 수신 전까지 차단된다는 사실과 `realtimeBlocked` 계약은 항상 유지한다.
 */
export function describeRealtimeAutopilotDisplay(params: {
  available: boolean;
  serverNow: number;
  realtime: RealtimeStatus | undefined;
  autopilot: Pick<PaperAutopilotSnapshot, 'armed' | 'phase' | 'session' | 'signalBook'> | undefined;
  riskHalted: boolean;
}): RealtimeAutopilotDisplay {
  const { available, serverNow, realtime, autopilot, riskHalted } = params;
  const quoteWindowMs = (realtime?.quoteSeconds ?? 5) * 1000;
  const age =
    realtime?.lastQuoteAt && Number.isFinite(serverNow)
      ? serverNow - Date.parse(realtime.lastQuoteAt)
      : Infinity;
  const quoteAgeFresh = Number.isFinite(age) && age >= 0 && age <= quoteWindowMs;
  const fresh = Boolean(available && realtime?.fresh && quoteAgeFresh);
  const allowed = Boolean(fresh && realtime?.ordersAllowed);
  const subscribedCount = autopilot
    ? (autopilot.session.subscribedCodes.length || autopilot.signalBook?.subscribedCodes.length || 0)
    : 0;
  // 시세 미수신/지연 사유로만 차단된 경우를 선별한다:
  // - revision 불일치(realtime.fresh === true && !realtime.ordersAllowed) 제외
  // - 최근 틱 존재에도 서버 fresh === false(거래정지·장외 컷오프) 제외
  // - 선행 가드(phase === 'ready' && reconciledAt !== null)가 단절·중단·대조 필요 상태를 이미 배제하므로
  //   메시지 방어는 ready 상태에서 유입될 수 있는 오류/실패 문구만 최소한으로 검사한다.
  const isQuoteDelayOnly =
    !quoteAgeFresh && (realtime?.fresh === false || realtime?.ordersAllowed === true);
  const hasNonDelayMessage = Boolean(
    realtime?.message && /오류|실패/.test(realtime.message),
  );
  const closeSafetyMarginMs = Math.max(KRX_REGULAR_SESSION_CLOSE_MARGIN_MS, quoteWindowMs);
  const isAutopilotSingleSymbolIdle = Boolean(
    available
      && Number.isFinite(serverNow)
      && !riskHalted
      && autopilot?.armed
      && autopilot.phase === 'live_ws'
      && autopilot.session.wsOwned
      && subscribedCount > 0
      && realtime?.phase === 'ready'
      && realtime.reconciledAt !== null
      && !allowed
      && isQuoteDelayOnly
      && !hasNonDelayMessage
      && isKrxRegularSessionOpen(serverNow, closeSafetyMarginMs),
  );

  const codeLabel = realtime?.code ?? '구독 없음';
  const statusLine = isAutopilotSingleSymbolIdle
    ? `${codeLabel} · 수동 단건 주문 차단 (단건 시세 대기 · 자율 WS ${subscribedCount}종목 감시 중)`
    : `${codeLabel} · 시세 ${fresh ? '신선' : '미수신/지연'} · 실시간 기준 신규 주문 ${allowed ? '허용' : '차단'}`;

  const messageLine = !available
    ? '서버 상태 확인 실패 · 이전 표시는 최신이 아닙니다.'
    : isAutopilotSingleSymbolIdle
      ? `대표 종목(${codeLabel}) 단건 시세 수신 전까지 수동 단건 주문은 차단됩니다. 자율 WS ${subscribedCount}종목 감시는 정상 가동 중입니다.`
      : (realtime?.message ?? '실시간 미연결 · 자동 시작 없음');

  const hudSummary = isAutopilotSingleSymbolIdle
    ? {
        tone: 'info' as const,
        value: '수동 주문 차단 · 단건 시세 대기',
        sub: `구독 ${realtime?.code ?? '없음'} · 수동 단건 시세 수신 전까지 차단 · 자율 WS ${subscribedCount}종목 감시 중`,
      }
    : null;

  return {
    fresh,
    allowed,
    isAutopilotSingleSymbolIdle,
    subscribedCount,
    statusLine,
    messageLine,
    hudSummary,
  };
}
