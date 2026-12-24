import {
  evaluateMasterFreshness,
  type Exchange,
  type MasterFreshnessEvaluation,
  type MasterState,
} from '../../shared/market-data.ts';

export interface MasterFreshnessItem {
  exchange: Exchange;
  ageDays: number;
}

export interface MasterFreshnessSummary {
  byExchange: Partial<Record<Exchange, MasterFreshnessEvaluation>>;
  expiredSources: MasterFreshnessItem[];
  warnSources: MasterFreshnessItem[];
  hasExpired: boolean;
  hasWarn: boolean;
  hudWarnings: string[];
  healthAxisSuffix: string;
}

/**
 * 거래소별 공개 종목 마스터의 신선도(4일 초과 주의 · 7일 초과 만료)를 집계한다.
 * 서버 기준 시각(`validServerNow`)이 유효하지 않으면 오탐을 막기 위해 모든 항목을 `'unknown'`으로 유지한다.
 */
export function summarizeMasterFreshness(
  sources: readonly MasterState[],
  validServerNow: number | null,
): MasterFreshnessSummary {
  const byExchange: Partial<Record<Exchange, MasterFreshnessEvaluation>> = {};
  const expiredSources: MasterFreshnessItem[] = [];
  const warnSources: MasterFreshnessItem[] = [];

  for (const src of sources) {
    const evalResult = evaluateMasterFreshness(src.lastSuccessAt, validServerNow);
    byExchange[src.exchange] = evalResult;
    if (evalResult.phase === 'expired' && evalResult.ageDays !== null) {
      expiredSources.push({ exchange: src.exchange, ageDays: evalResult.ageDays });
    } else if (evalResult.phase === 'warn' && evalResult.ageDays !== null) {
      warnSources.push({ exchange: src.exchange, ageDays: evalResult.ageDays });
    }
  }

  const hudWarnings: string[] = [];
  if (expiredSources.length > 0) {
    hudWarnings.push(
      `7일 신선도 초과 · 차기 장전 후보 제외 (${expiredSources.map((s) => `${s.exchange} ${s.ageDays}일 경과`).join(', ')})`,
    );
  }
  if (warnSources.length > 0) {
    hudWarnings.push(
      `노후 주의 (${warnSources.map((s) => `${s.exchange} ${s.ageDays}일 경과`).join(', ')})`,
    );
  }

  const healthAxisSuffix = expiredSources.length > 0
    ? ' · 7일 신선도 초과 · 차기 장전 후보 제외'
    : warnSources.length > 0
      ? ' · 노후 주의(4일 초과)'
      : '';

  return {
    byExchange,
    expiredSources,
    warnSources,
    hasExpired: expiredSources.length > 0,
    hasWarn: warnSources.length > 0,
    hudWarnings,
    healthAxisSuffix,
  };
}

/**
 * `/data` 상단 마스터 HUD 카드의 톤(`tone-danger` · `tone-warn` · `''`)을 결정한다.
 */
export function resolveMasterHudTone(params: {
  masterKnown: boolean;
  hasErrorSource: boolean;
  hasMissingExchanges: boolean;
  hasHalted: boolean;
  hasLiquidation: boolean;
  hasRemoved: boolean;
  hasUnknownFlags: boolean;
  hasExpiredFreshness: boolean;
  hasWarnFreshness: boolean;
}): '' | 'tone-warn' | 'tone-danger' {
  if (!params.masterKnown) return '';
  if (params.hasExpiredFreshness) return 'tone-danger';
  if (
    params.hasWarnFreshness
    || params.hasErrorSource
    || params.hasMissingExchanges
    || params.hasHalted
    || params.hasLiquidation
    || params.hasRemoved
    || params.hasUnknownFlags
  ) {
    return 'tone-warn';
  }
  return '';
}

/**
 * `#inventory-master` 거래소별 카드에 표시되는 마스터 신선도 노후 경고 배지.
 * 4일 초과 주의(`warn`)와 7일 초과 만료(`expired`)만 노출해 정상/미확인 상태에 불필요한 노이즈를 만들지 않는다.
 */
export function MasterFreshnessBadge({
  exchange,
  freshness,
}: {
  exchange: Exchange;
  freshness: MasterFreshnessEvaluation | undefined;
}) {
  if (!freshness || freshness.ageDays === null) return null;
  if (freshness.phase === 'expired') {
    return (
      <span
        className="data-pill data-pill--danger"
        data-testid={`master-freshness-${exchange}`}
        role="alert"
        title="정규 개장 시각(통상 09:00 KST) 기준 7일 초과 마스터는 장전 보고서 후보에서 제외됩니다."
      >
        7일 신선도 초과 · 차기 장전 후보 제외 ({freshness.ageDays}일 경과)
      </span>
    );
  }
  if (freshness.phase === 'warn') {
    return (
      <span
        className="data-pill data-pill--warn"
        data-testid={`master-freshness-${exchange}`}
        role="status"
      >
        노후 주의 · 4일 초과 ({freshness.ageDays}일 경과)
      </span>
    );
  }
  return null;
}
