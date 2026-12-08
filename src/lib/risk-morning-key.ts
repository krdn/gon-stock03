/** `/risk` 화면의 `/api/morning` 조회 트리거 판정 입력. */
export interface RiskMorningFetchContext {
  demo: boolean;
  available: boolean;
  serverInstanceId?: string;
  paperRiskDay?: string;
  currentSeoulDay: string;
  connectionObservedAt: string | null;
  stateRevision: number;
  eventsLength: number;
  /** 최신 우선 정렬(`server/store.ts` `events()[0]`) 기준 가장 최근 이벤트의 ID. 1,000건 상한 포화 시 신규 이벤트 유입 감지에 사용한다. */
  latestEventId?: string | null;
  /** 최신 우선 정렬(`server/store.ts` `events()[0]`) 기준 가장 최근 이벤트의 시각(ISO 문자열). */
  latestEventTime?: string | null;
  /** 일시 조회 실패 후 사용자가 수동 재조회를 요청할 때 증가시키는 단조 토큰. */
  reloadToken?: number;
}

/**
 * `/risk` 화면의 `/api/morning` 조회 여부를 결정하는 안정 키를 생성한다.
 * - DEMO 모드이거나 로컬 상태가 미확인(`!available`)이면 `null`을 반환해 조회를 건너뛴다.
 * - 매 3초 `/api/state` 폴링마다 갱신되는 `status.observedAt`은 의도적으로 제외해 3초 중복 페치를 차단한다.
 * - 이벤트 목록이 서버 상한(1,000건)으로 포화된 상태에서도 최신 이벤트(`events[0]`) 식별자 변화로 새 이벤트 도착을 감지한다.
 * - 환경·가용성·서버 인스턴스·거래일·KIS 계좌 관측·상태 revision·이벤트 수/최신 이벤트·명시적 새로고침 변경 시에만 키가 바뀐다.
 */
export function buildRiskMorningFetchKey(ctx: RiskMorningFetchContext): string | null {
  if (ctx.demo || !ctx.available) return null;
  return JSON.stringify([
    ctx.serverInstanceId ?? '',
    ctx.paperRiskDay ?? '',
    ctx.currentSeoulDay,
    ctx.connectionObservedAt ?? '',
    String(ctx.stateRevision),
    String(ctx.eventsLength),
    ctx.latestEventId ?? '',
    ctx.latestEventTime ?? '',
    String(ctx.reloadToken ?? 0),
  ]);
}
