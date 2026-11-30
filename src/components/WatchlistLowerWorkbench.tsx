import type { MouseEvent, RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Check, Clock, Copy, Download, RotateCcw } from 'lucide-react';
import { won } from '../../shared/model';
import { MARKET_PAGE_SIZE, MARKET_REFRESH_MS } from '../../shared/market-data';
import {
  QUOTE_ERROR_KIND_LABELS,
  formatServerNowKst,
  type MasterOverview,
  type PageQuoteQuality,
  type QuoteErrorKind,
} from '../pages/market-explorer-helpers';
import type {
  WatchlistAccountContext,
  WatchlistFocusFilter,
  WatchlistHudCard,
  WatchlistPulseItem,
  WatchlistRadarSummary,
} from '../pages/watchlist-helpers';

/**
 * `/watchlist` 하단 전용 관제 워크벤치.
 * 메인 `Panel`과 `#market-detail` 아래에 배치되어 초기 첫 행 뷰포트 불변식을 해치지 않으며,
 * 빠른 이동 네비·4카드 관제 HUD·섹터 편중/위생 레이더·현재 페이지 시세 펄스·진단 허브·단방향 로컬 백업을 제공한다.
 */
export function WatchlistLowerWorkbench({
  serverConfirmed,
  available,
  validServerNow,
  visible,
  masterOverview,
  pageQuality,
  hudCards,
  radar,
  pulseItems,
  accountContext,
  focusFilter,
  groupFilter,
  sectorFilter,
  hasFilters,
  watchlistCount,
  selectedDetailCode,
  backupDetailsRef,
  backupFeedback,
  onQuickNavClick,
  onApplyRadarFilter,
  onResetFilters,
  onSelectDetail,
  onCopyCodeList,
  onCopyMarkdown,
  onExportJson,
  onExportMarkdown,
}: {
  serverConfirmed: boolean;
  available: boolean;
  validServerNow: number | null;
  visible: boolean;
  masterOverview: MasterOverview;
  pageQuality: PageQuoteQuality;
  hudCards: readonly WatchlistHudCard[];
  radar: WatchlistRadarSummary;
  pulseItems: readonly WatchlistPulseItem[];
  accountContext: WatchlistAccountContext;
  focusFilter: WatchlistFocusFilter;
  groupFilter: string;
  sectorFilter: string;
  hasFilters: boolean;
  watchlistCount: number;
  selectedDetailCode: string | null;
  backupDetailsRef: RefObject<HTMLDetailsElement | null>;
  backupFeedback: string;
  onQuickNavClick: (event: MouseEvent<HTMLAnchorElement>, id: string) => void;
  onApplyRadarFilter: (changes: { focus?: WatchlistFocusFilter; group?: string; sector?: string }) => void;
  onResetFilters: () => void;
  onSelectDetail: (code: string) => void;
  onCopyCodeList: () => void;
  onCopyMarkdown: () => void;
  onExportJson: () => void;
  onExportMarkdown: () => void;
}) {
  const pageErrorKinds = (Object.entries(pageQuality.errorCountsByKind) as [QuoteErrorKind, number][])
    .filter(([, count]) => count > 0);

  return (
    <div className="watchlist-lower">
      <div className="watchlist-tools" role="group" aria-label="관심종목 섹션 빠른 이동">
        <nav className="watchlist-quick-nav" aria-label="관심종목 빠른 이동">
          {[
            ['watchlist-list', '관심종목 목록'],
            ['watchlist-hud', '관제 HUD'],
            ['watchlist-radar', '편중·위생 레이더'],
            ['watchlist-pulse', '시세 펄스'],
            ['watchlist-diagnostics', '진단 허브'],
            ['watchlist-backup', '로컬 백업'],
          ].map(([id, label]) => (
            <a key={id} href={`#${id}`} onClick={event => onQuickNavClick(event, id)}>
              {label}
            </a>
          ))}
        </nav>
        <span className="muted tiny watchlist-tools-clock">
          <Clock size={12} aria-hidden="true" /> {formatServerNowKst(validServerNow)}
        </span>
      </div>

      <section id="watchlist-hud" className="watchlist-anchor watchlist-hud" aria-label="관심종목 관제 HUD" tabIndex={-1}>
        {hudCards.map(card => (
          <article key={card.id} className={`watchlist-hud-card tone-${card.tone}`} aria-label={`${card.label} 카드`}>
            <div className="watchlist-hud-top">
              <span className="watchlist-hud-label">{card.label}</span>
              <span className="watchlist-hud-tag">{card.sourceLabel}</span>
            </div>
            <strong className="watchlist-hud-value">{card.value}</strong>
            <p className="watchlist-hud-sub">{card.sub}</p>
            {card.id === 'hygiene' && serverConfirmed && (
              <div className="watchlist-hud-actions" role="group" aria-label="위생 항목 바로 필터">
                <button
                  type="button"
                  className="watchlist-mini-chip"
                  onClick={() => onApplyRadarFilter({ focus: 'halted' })}
                >
                  마스터 정지 {radar.caution.masterHalted}
                </button>
                <button
                  type="button"
                  className="watchlist-mini-chip"
                  onClick={() => onApplyRadarFilter({ focus: 'removed' })}
                >
                  마스터 제외 {radar.caution.removed}
                </button>
                <button
                  type="button"
                  className="watchlist-mini-chip"
                  onClick={() => onApplyRadarFilter({ focus: 'unverified' })}
                >
                  미확인 {radar.caution.unverified}
                </button>
              </div>
            )}
          </article>
        ))}
      </section>

      <section
        id="watchlist-radar"
        className="watchlist-anchor panel watchlist-radar"
        aria-label="관심종목 섹터 편중 및 위생 레이더"
        tabIndex={-1}
      >
        <header className="panel-head watchlist-radar-head">
          <div>
            <span className="eyebrow">WATCHLIST HYGIENE &amp; SECTOR RADAR</span>
            <h2>섹터 편중 · 계좌/전략/일지 · 위생 원클릭 레이더</h2>
          </div>
          {hasFilters && (
            <button type="button" className="button secondary small-button" onClick={onResetFilters}>
              <RotateCcw size={13} aria-hidden="true" />
              적용 필터 해제
            </button>
          )}
        </header>

        {!serverConfirmed ? (
          <p className="muted tiny">
            최초 로컬 서버 응답 전입니다. 연결이 확인되면 저장된 관심종목 집합의 편중도·위생·계좌 연계를 집계합니다.
          </p>
        ) : (
          <>
            <div className="watchlist-radar-block">
              <h3>원클릭 보유 · 연계 · 위생 필터</h3>
              <div className="watchlist-chip-row" role="group" aria-label="관심종목 연계 및 위생 필터 칩">
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'held' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'held'}
                  disabled={!available}
                  onClick={() => onApplyRadarFilter({ focus: 'held' })}
                >
                  {radar.caution.held === null
                    ? '보유종목 (미확인)'
                    : accountContext.kisFreshness.freshness === 'stale-previous' && (radar.caution.heldKisStale ?? 0) > 0
                      ? `보유종목 (${won(radar.caution.held)} · KIS 이전 ${won(radar.caution.heldKisStale!)} 포함)`
                      : `보유종목 (${won(radar.caution.held)})`}
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'unheld' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'unheld'}
                  disabled={!available}
                  onClick={() => onApplyRadarFilter({ focus: 'unheld' })}
                >
                  미보유 후보 ({radar.caution.unheld !== null ? won(radar.caution.unheld) : '미확인'})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'strategy' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'strategy'}
                  disabled={!available}
                  onClick={() => onApplyRadarFilter({ focus: 'strategy' })}
                >
                  전략 연결 ({radar.caution.strategy !== null ? won(radar.caution.strategy) : '미확인'})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'journal' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'journal'}
                  disabled={!available}
                  onClick={() => onApplyRadarFilter({ focus: 'journal' })}
                >
                  매매일지 ({radar.caution.journal !== null ? won(radar.caution.journal) : '미확인'})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'open-order' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'open-order'}
                  disabled={!available || !accountContext.kisOpenOrdersObserved}
                  onClick={() => onApplyRadarFilter({ focus: 'open-order' })}
                >
                  KIS 미체결 ({!available ? '미확인' : accountContext.kisOpenOrdersObserved ? won(radar.caution.openOrder ?? 0) : '조회 전'})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip sev-danger${focusFilter === 'halted' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'halted'}
                  onClick={() => onApplyRadarFilter({ focus: 'halted' })}
                >
                  마스터 거래정지 ({won(radar.caution.masterHalted)})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip sev-warn${focusFilter === 'liquidation' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'liquidation'}
                  onClick={() => onApplyRadarFilter({ focus: 'liquidation' })}
                >
                  마스터 정리매매 ({won(radar.caution.masterLiquidation)})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'removed' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'removed'}
                  onClick={() => onApplyRadarFilter({ focus: 'removed' })}
                >
                  마스터 제외 ({won(radar.caution.removed)})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'unverified' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'unverified'}
                  onClick={() => onApplyRadarFilter({ focus: 'unverified' })}
                >
                  마스터 미확인 ({won(radar.caution.unverified)})
                </button>
                <button
                  type="button"
                  className={`watchlist-radar-chip${focusFilter === 'alphanumeric' ? ' active' : ''}`}
                  aria-pressed={focusFilter === 'alphanumeric'}
                  onClick={() => onApplyRadarFilter({ focus: 'alphanumeric' })}
                >
                  영문 포함 코드 ({won(radar.caution.alphanumeric)})
                </button>
              </div>
              <p className="muted tiny watchlist-boundary-hint">
                마스터 기준 주의 건수(정지 {radar.caution.masterHalted} · 정리매매 {radar.caution.masterLiquidation})와
                현재 페이지 수신 시세 기준 정지/정리매매 표시(정지 {radar.caution.quoteHalted} · 정리매매{' '}
                {radar.caution.quoteLiquidation})는 출처가 달라 별도 구분합니다.
              </p>
            </div>

            <div className="watchlist-radar-grid">
              <div className="watchlist-radar-block">
                <div className="watchlist-radar-subhead">
                  <h3>관심종목 KRX 섹터 편중</h3>
                  <span className="muted tiny">
                    편입 {radar.sectors.length}종 · 미편입 {won(radar.unassignedSectorCount)}개
                  </span>
                </div>
                <p className={`watchlist-concentration-note level-${radar.concentration.level}`}>
                  {radar.concentration.summary}
                </p>
                {radar.sectors.length > 0 && (
                  <>
                    <div className="watchlist-dist-bar" role="group" aria-label="관심종목 섹터 비율 바">
                      {radar.sectors.map(item => item.sharePct > 0 && (
                        <div
                          key={item.sector}
                          className="watchlist-dist-seg"
                          style={{ width: `${Math.min(100, Math.max(0, item.sharePct))}%`, backgroundColor: item.color }}
                          title={`${item.sector} ${won(item.count)}개 (${item.sharePct.toFixed(1)}%)`}
                        />
                      ))}
                    </div>
                    <div className="watchlist-chip-row" role="group" aria-label="관심종목 섹터 필터 칩">
                      {radar.sectors.slice(0, 12).map(item => (
                        <button
                          key={item.sector}
                          type="button"
                          className={`watchlist-radar-chip${sectorFilter === item.sector ? ' active' : ''}`}
                          aria-pressed={sectorFilter === item.sector}
                          onClick={() => onApplyRadarFilter({ sector: item.sector })}
                        >
                          <i className="watchlist-swatch" style={{ backgroundColor: item.color }} aria-hidden="true" />
                          {item.sector} ({won(item.count)} · {item.sharePct.toFixed(1)}%)
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className="watchlist-radar-block">
                <div className="watchlist-radar-subhead">
                  <h3>관심종목 증권그룹 분포</h3>
                  <span className="muted tiny">저장 활성 {won(radar.activeCount)}종목 기준</span>
                </div>
                {radar.groups.length > 0 ? (
                  <div className="watchlist-chip-row" role="group" aria-label="관심종목 증권그룹 필터 칩">
                    {radar.groups.map(item => (
                      <button
                        key={item.group}
                        type="button"
                        className={`watchlist-radar-chip${groupFilter === item.group ? ' active' : ''}`}
                        aria-pressed={groupFilter === item.group}
                        onClick={() => onApplyRadarFilter({ group: item.group })}
                      >
                        {item.label} ({won(item.count)} · {item.sharePct.toFixed(1)}%)
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="muted tiny">분류할 활성 관심종목 증권그룹이 없습니다.</p>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      <section
        id="watchlist-pulse"
        className="watchlist-anchor panel watchlist-pulse"
        aria-label="현재 페이지 시세 펄스 비교"
        tabIndex={-1}
      >
        <header className="panel-head watchlist-pulse-head">
          <div>
            <span className="eyebrow">CURRENT PAGE QUOTE PULSE</span>
            <h2>현재 페이지 시세 펄스 비교 (최대 {MARKET_PAGE_SIZE}종목)</h2>
          </div>
          <span className="muted tiny">카드를 누르면 해당 종목 상세로 이동합니다 · 추가 시세 조회 0건</span>
        </header>

        {!serverConfirmed ? (
          <p className="muted tiny">최초 로컬 서버 연결 전에는 시세 펄스를 표시하지 않습니다.</p>
        ) : pulseItems.length === 0 ? (
          <p className="muted tiny">현재 페이지에 비교할 관심종목이 없습니다.</p>
        ) : (
          <div className="watchlist-pulse-grid" role="group" aria-label="현재 페이지 시세 펄스 항목">
            {pulseItems.map(item => {
              const isSelected = selectedDetailCode === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  className={`watchlist-pulse-card status-${item.status}${isSelected ? ' selected' : ''}`}
                  aria-label={`${item.name} 시세 펄스 상세 열기`}
                  onClick={() => onSelectDetail(item.code)}
                >
                  <div className="watchlist-pulse-top">
                    <span className="watchlist-pulse-name">{item.name}</span>
                    <span className="watchlist-pulse-code">{item.code}</span>
                  </div>
                  <div className="watchlist-pulse-metrics">
                    <strong className="watchlist-pulse-price">{item.priceText}</strong>
                    <span className={`watchlist-pulse-change ${item.changeFormatted.tone}`}>
                      {item.changeFormatted.text}
                    </span>
                  </div>
                  <div className="watchlist-pulse-bar-track" aria-hidden="true">
                    <div
                      className={`watchlist-pulse-bar-fill ${item.changeFormatted.tone || 'flat'}`}
                      style={{ width: `${item.barWidthPct}%` }}
                    />
                  </div>
                  <div className="watchlist-pulse-foot">
                    <span>{item.statusLabel} · 거래량 {item.volumeText}</span>
                    <span className="watchlist-pulse-flags">
                      {item.isHeldCurrent && <span className="market-badge demo">보유</span>}
                      {item.isKisStaleHeld && <span className="market-badge kis-stale">KIS 이전</span>}
                      {item.quoteCaution && <span className="market-badge danger">시세 정지/정리</span>}
                      {!item.quoteCaution && item.masterCaution && <span className="market-badge warn">마스터 주의</span>}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <section
        id="watchlist-diagnostics"
        className="watchlist-anchor watchlist-diagnostics"
        aria-label="관심종목 마스터 무결성 및 시세 수신 진단 허브"
        tabIndex={-1}
      >
        <article className="watchlist-diag-card" aria-label="마스터 무결성 진단 카드">
          <h3>마스터 무결성 · 출처 검증</h3>
          {masterOverview.sources.length > 0 ? (
            <dl className="watchlist-diag-list">
              {masterOverview.sources.map(src => (
                <div key={src.exchange}>
                  <dt>{src.exchange} · {src.sourceLabel}</dt>
                  <dd>
                    {src.phaseLabel} · {won(src.count)}종목 · SHA-256 <code>{src.sha256Prefix ?? '미확인'}</code>
                    <small>
                      성공 {src.lastSuccessAtKst} · 관측 {src.observedAtKst} ·{' '}
                      {src.isStale24h === null ? '24시간 경과 미확인' : src.isStale24h ? '24시간 경과' : '24시간 이내'}
                    </small>
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted tiny">마스터 출처 기록이 없습니다. 마스터 갱신으로 공식 목록을 확인하세요.</p>
          )}
        </article>

        <article className="watchlist-diag-card" aria-label="시세 수신 및 경계 구분 진단 카드">
          <h3>현재 페이지 시세 · 경계 진단</h3>
          <dl className="watchlist-diag-list">
            <div>
              <dt>조회 대상 · 수신 현황 (페이지 최대 {MARKET_PAGE_SIZE}종목)</dt>
              <dd>
                {!serverConfirmed
                  ? '최초 연결 전 · 시세 조회 0건'
                  : `대상 ${pageQuality.targetCount} · 수신 ${pageQuality.receivedCount} (신선 ${pageQuality.freshCount} · 지연 ${pageQuality.staleCount} · 실패 ${pageQuality.failedCount}) · 제외 ${pageQuality.excludedCount}`}
              </dd>
            </div>
            <div>
              <dt>마스터 주의 vs 수신 시세 정지/정리매매 경계</dt>
              <dd>
                {!serverConfirmed
                  ? '미확인 (서버 연결 전)'
                  : `마스터 기준 정지 ${radar.caution.masterHalted}·정리 ${radar.caution.masterLiquidation} / 수신 시세 기준 정지 ${radar.caution.quoteHalted}·정리 ${radar.caution.quoteLiquidation}`}
              </dd>
            </div>
            <div>
              <dt>KIS 미체결 주문 관측 (KST)</dt>
              <dd>
                {!serverConfirmed || !available
                  ? '미확인'
                  : accountContext.kisOpenOrdersObserved
                    ? `관심종목 내 ${won(radar.caution.openOrder ?? 0)}종목 · 관측 ${accountContext.kisOpenOrdersObservedAtKst ?? '시각 미확인'}`
                    : '미체결 조회 기록 없음'}
              </dd>
            </div>
            <div>
              <dt>오류 유형 분류 (원문 제외)</dt>
              <dd>
                {pageErrorKinds.length > 0
                  ? pageErrorKinds.map(([kind, count]) => `${QUOTE_ERROR_KIND_LABELS[kind]} ${count}건`).join(' · ')
                  : '현재 페이지 조회 오류 없음'}
              </dd>
            </div>
            <div>
              <dt>자동 갱신 · 서버 기준 시각 (KST)</dt>
              <dd>
                {!serverConfirmed ? '최초 연결 대기' : visible ? `${MARKET_REFRESH_MS / 1000}초 주기 활성` : '숨겨진 탭 · 갱신 중단'} ·{' '}
                {formatServerNowKst(validServerNow)}
              </dd>
            </div>
          </dl>
        </article>

        <article className="watchlist-diag-card" aria-label="관심종목 읽기·쓰기 경계 및 연관 허브 카드">
          <h3>읽기·쓰기 경계 · 연관 화면</h3>
          <dl className="watchlist-diag-list">
            <div>
              <dt>서버 상태 무변경 (Read-Only)</dt>
              <dd>진입·검색·빠른 추가 메모리 검색·고급 필터·정렬·도움말·HUD·레이더·시세 펄스·단방향 로컬 백업</dd>
            </div>
            <div>
              <dt>자동 시세 조회 (조회 전용)</dt>
              <dd>현재 페이지 활성 최대 {MARKET_PAGE_SIZE}종목 순차 <code>POST /api/market/quote</code> (제외·미확인·연결 전 0건)</dd>
            </div>
            <div>
              <dt>명시 클릭 상태 변경 (2종 · 주문 요청 0건)</dt>
              <dd>관심 등록·해제·되돌리기 <code>POST /api/watchlist</code> · 마스터 갱신 <code>POST /api/data/master/refresh</code></dd>
            </div>
          </dl>
          <div className="watchlist-hub-links">
            <Link className="text-link" to="/market">시장 탐색</Link>
            <Link className="text-link" to="/trade">트레이딩</Link>
            <Link className="text-link" to="/paper">KIS 모의 매매</Link>
            <Link className="text-link" to="/strategies">전략 스튜디오</Link>
            <Link className="text-link" to="/journal">매매일지</Link>
            <Link className="text-link" to="/data">데이터 상태</Link>
            <Link className="text-link" to="/settings">연결·설정</Link>
          </div>
        </article>
      </section>

      <section
        id="watchlist-backup"
        className="watchlist-anchor panel watchlist-backup"
        aria-label="관심종목 로컬 진단 백업 및 코드 목록 복사"
        tabIndex={-1}
      >
        <details ref={backupDetailsRef} className="watchlist-backup-details">
          <summary>로컬 진단 백업 · 관심 코드 목록 복사 (단방향 내보내기 전용 · 민감정보 0바이트)</summary>
          <div className="watchlist-backup-body">
            <p className="muted tiny">
              <Clock size={12} aria-hidden="true" /> 기준 시각 (KST):{' '}
              {validServerNow !== null ? formatServerNowKst(validServerNow) : '기준 시각 미확인 (파일명 undated)'}
              {' · '}비밀값·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 원문·매매일지
              본문(<code>journal.text</code>)·검색 원문은 0바이트 제외됩니다.
            </p>
            <div className="watchlist-backup-actions" role="group" aria-label="관심종목 로컬 백업 실행">
              <button
                type="button"
                className="button secondary small-button"
                disabled={!serverConfirmed || watchlistCount === 0}
                onClick={onCopyCodeList}
              >
                <Copy size={13} aria-hidden="true" />
                관심 코드 목록 복사
              </button>
              <button type="button" className="button secondary small-button" onClick={onCopyMarkdown}>
                <Copy size={13} aria-hidden="true" />
                진단 요약 복사 (Markdown)
              </button>
              <button type="button" className="button secondary small-button" onClick={onExportJson}>
                <Download size={13} aria-hidden="true" />
                진단 JSON 저장
              </button>
              <button type="button" className="button secondary small-button" onClick={onExportMarkdown}>
                <Download size={13} aria-hidden="true" />
                진단 Markdown 저장
              </button>
            </div>
            <div role="status" aria-live="polite" className="watchlist-live-region">
              {backupFeedback && (
                <p className="watchlist-live-note">
                  <Check size={13} aria-hidden="true" />
                  {backupFeedback}
                </p>
              )}
            </div>
          </div>
        </details>
      </section>
    </div>
  );
}
