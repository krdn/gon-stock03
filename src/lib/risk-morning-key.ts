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
  reloadToken?: number;
}

/**
 * `/risk` 화면의 `/api/morning` 조회 여부를 결정하는 안정 키를 생성한다.
 * - DEMO 모드이거나 로컬 상태가 미확인(`!available`)이면 `null`을 반환해 조회를 건너뛴다.
 * - 매 3초 `/api/state` 폴링마다 갱신되는 `status.observedAt`은 의도적으로 제외해 3초 중복 페치를 차단한다.
 * - 환경·가용성·서버 인스턴스·거래일·KIS 계좌 관측·상태 revision·이벤트 수·명시적 새로고침 변경 시에만 키가 바뀐다.
 */
export function buildRiskMorningFetchKey(ctx: RiskMorningFetchContext): string | null {
  if (ctx.demo || !ctx.available) return null;
  return [
    ctx.serverInstanceId ?? '',
    ctx.paperRiskDay ?? '',
    ctx.currentSeoulDay,
    ctx.connectionObservedAt ?? '',
    String(ctx.stateRevision),
    String(ctx.eventsLength),
    String(ctx.reloadToken ?? 0),
  ].join('|');
}
