import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';

/** 시장 탐색 사용방법 도움말 탭 식별자. */
export type MarketHelpTabId = 'start' | 'quotes' | 'safety' | 'boundary';

/** 4탭 WAI-ARIA 시장 탐색 도움말 탭 목록. */
export const MARKET_HELP_TABS: { id: MarketHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'quotes', label: '마스터·시세·신선도 사전' },
  { id: 'safety', label: '거래상태·코드·안전 경계 사전' },
  { id: 'boundary', label: '읽기·쓰기 경계·백업·FAQ' },
];

/**
 * `/market` 상단 헤더에서 열고 닫는 4탭 WAI-ARIA 대화형 도움말 패널.
 * 기본 접힘 상태로 배치되며, 좌우 화살표·Home·End 로빙 탭인덱스와 Escape 포커스 복귀를 지원한다.
 * 도움말 조작 중에는 서버 상태 변경 또는 추가 API 호출을 발생시키지 않는다.
 */
export function MarketHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<MarketHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<MarketHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + MARKET_HELP_TABS.length) % MARKET_HELP_TABS.length;
    const nextTab = MARKET_HELP_TABS[normalized].id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      moveTab(index + 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      moveTab(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveTab(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveTab(MARKET_HELP_TABS.length - 1);
    }
  }

  function handlePanelKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }

  return (
    <section
      id={panelId}
      className="market-help"
      role="region"
      aria-label="시장 탐색 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="market-help-head">
        <div>
          <h3>시장 탐색 사용방법</h3>
          <p className="market-help-sub">
            진입·검색·필터·정렬·도움말·빠른 이동·관제 HUD·레이더·진단 백업은 서버 상태를 변경하지 않습니다. 자동
            조회는 현재 페이지 최대 8종목 조회 전용(<code>POST /api/market/quote</code>)이며, 서버 상태 변경은 명시적
            클릭의 관심종목 별표 토글(<code>POST /api/watchlist</code>)과 마스터 갱신(
            <code>POST /api/data/master/refresh</code>) 2가지만 존재합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="market-help-tabs" role="tablist" aria-label="시장 탐색 도움말 분류">
        {MARKET_HELP_TABS.map((tab, index) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={el => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              role="tab"
              id={`${panelId}-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`${panelId}-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className={'market-help-tab' + (selected ? ' active' : '')}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={event => handleTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        id={`${panelId}-panel-start`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-start`}
        tabIndex={activeTab === 'start' ? 0 : undefined}
        hidden={activeTab !== 'start'}
        className="market-help-body"
      >
        <ol className="market-help-steps">
          <li>
            <span className="market-help-step-no">1단계</span>
            <h4>종목 마스터 수집·신선도 확인</h4>
            <p>
              화면 상단 알림과 하단 <strong>관제 HUD · 진단 허브</strong>에서 KOSPI·KOSDAQ 공개 종목 마스터의 수집
              완료 여부, 출처 검증(SHA-256), 24시간 경과 여부를 먼저 확인합니다. 미수집·만료 시 <strong>마스터 갱신</strong>으로
              공식 목록을 갱신할 수 있습니다.
            </p>
          </li>
          <li>
            <span className="market-help-step-no">2단계</span>
            <h4>다차원 검색 · 고급 필터 · 정렬</h4>
            <p>
              검색창에서 <strong>종목명·코드·ISIN·KRX 마스터 섹터명</strong>을 바로 찾고, 시장 탭(KOSPI/KOSDAQ/ETF)과{' '}
              <strong>고급 필터 · 정렬</strong> 드로어에서 거래상태·증권그룹·섹터·보유/전략 연결 조건과 정렬을 조합합니다.
              등락률·거래량 정렬은 <strong>현재 페이지(최대 8종목)</strong> 표시 순서에만 적용되어 시세 재조회를 유발하지
              않습니다.
            </p>
          </li>
          <li>
            <span className="market-help-step-no">3단계</span>
            <h4>현재 페이지 8종목 시세 · 종목 상세 밴드 확인</h4>
            <p>
              현재 페이지에 표시된 활성 종목 최대 8종목의 KIS REST 시세가 순차 수신됩니다. 행의 종목명을 누르면{' '}
              <strong>종목 상세</strong>에서 일일 상·하한가 가격 밴드, 호가단위, 추정 거래대금, 내 DEMO/KIS 보유·전략
              연결 맥락을 한 번에 확인할 수 있습니다.
            </p>
          </li>
          <li>
            <span className="market-help-step-no">4단계</span>
            <h4>관심 등록 · 트레이딩 · 모의 매매 연계</h4>
            <p>
              별표 버튼으로 관심종목을 저장하고, 숫자 6자리 활성 종목은 <strong>트레이딩에서 시세 보기</strong>(
              <code>/trade</code>) 또는 <strong>KIS 모의 매매</strong>(<code>/paper</code>)로 바로 이동해 후속 점검을
              이어갑니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-quotes`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-quotes`}
        tabIndex={activeTab === 'quotes' ? 0 : undefined}
        hidden={activeTab !== 'quotes'}
        className="market-help-body"
      >
        <div className="market-help-grid">
          <article className="market-help-card">
            <h4>공개 종목 마스터 · SHA-256 · 24시간 경과</h4>
            <p>
              KOSPI·KOSDAQ 공식 다운로드 URL과 64자리 SHA-256 해시가 검증된 경우에만 <strong>KIS 공개 종목 마스터</strong>로
              표기합니다. 수집 성공 후 24시간이 지나면 경고를 띄우며, 갱신 실패 시에도 이전 확인 목록을 보존합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>페이지당 최대 8종목 순차 조회 · 15초 갱신 · 30초 지연</h4>
            <p>
              KIS 호출 한도를 지키기 위해 현재 페이지의 활성 종목 최대 8종목만 순차 조회(<code>POST /api/market/quote</code>)하고
              완료 15초 후 다시 조회합니다. 서버 단조 시계(<code>serverNow</code>) 기준 30초 경과 또는 갱신 실패 시{' '}
              <strong>지연</strong>으로 표시하며, 브라우저 탭이 숨겨지거나 화면을 떠나면 조회를 즉시 중단합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>KIS REST 수신 시각 vs 거래소 체결 시각</h4>
            <p>
              표와 상세 패널의 <strong>수신 시각</strong>은 로컬 서버가 KIS REST 응답을 받은 KST 시각입니다. 거래소 실제
              체결 시각이나 장중 실시간 호가와 다를 수 있으므로 주문 전 별도 확인이 필요합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>마스터 KRX 섹터 vs KIS 업종 한글명(<code>bstp_kor_isnm</code>)</h4>
            <p>
              <strong>마스터 KRX 섹터</strong>는 공개 마스터 파일에 포함된 섹터 플래그이며 모든 종목에 부여되지 않을 수
              있습니다. 상세의 <strong>업종</strong>은 KIS REST 시세 응답의 업종 한글명(<code>bstp_kor_isnm</code>)으로
              시세 수신 후 채워집니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-safety`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-safety`}
        tabIndex={activeTab === 'safety' ? 0 : undefined}
        hidden={activeTab !== 'safety'}
        className="market-help-body"
      >
        <div className="market-help-grid">
          <article className="market-help-card">
            <h4>5단계 거래 상태 구분</h4>
            <p>
              <strong>정상</strong>(거래 가능 여부 별도 확인) · <strong>거래정지 · 거래불가</strong> ·{' '}
              <strong>정리매매 · 주의</strong> · <strong>마스터 제외 · 상장폐지 확인 필요</strong> ·{' '}
              <strong>마스터 미확인</strong> 5가지로 구분합니다. 제외·미확인 종목은 시세 조회 대상에서 자동 제외되며
              상장폐지로 임의 단정하지 않습니다. 거래정지·정리매매 필터와 레이더 건수는 공개 마스터 스냅샷 기준이며,
              개별 행 배지·상세는 수신된 KIS 시세를 즉시 반영합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>숫자 6자리 vs 영문 포함 종목코드</h4>
            <p>
              삼성전자(<code>005930</code>) 같은 숫자 6자리 활성 종목은 트레이딩 시세·KIS 모의 주문을 지원합니다. 한화우(
              <code>00088K</code>) 등 영문 포함 코드는 탐색·관심 등록·시세 조회는 가능하지만 트레이딩·KIS 모의 주문은 숫자
              6자리 제한으로 차단됩니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>증권그룹 분류 체계</h4>
            <p>
              공개 마스터의 증권그룹 코드를 한글로 병기합니다: <code>ST</code>(주권) · <code>EF</code>(ETF) ·{' '}
              <code>RT</code>(리츠) · <code>FS</code>(외국주권) · <code>DR</code>(예탁증권) · <code>IF</code>(투융자) ·{' '}
              <code>MF</code>(투자회사).
            </p>
          </article>
          <article className="market-help-card">
            <h4>일일 가격 밴드 · 호가단위 · 추정 거래대금</h4>
            <p>
              상한가·하한가와 현재가의 상대 위치(%) 및 <strong>호가단위</strong>(<code>tickSize</code>)는 KIS REST 시세
              기준입니다. <strong>추정 거래대금</strong>은 <code>현재가 × 누적거래량</code> 추정치로 실제 누적 체결대금과
              다릅니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-boundary`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-boundary`}
        tabIndex={activeTab === 'boundary' ? 0 : undefined}
        hidden={activeTab !== 'boundary'}
        className="market-help-body"
      >
        <div className="market-help-faq">
          <article className="market-help-card">
            <h4>Q. 시장 탐색 화면에서 서버 상태를 바꾸는 동작은 정확히 무엇인가요?</h4>
            <p>
              진입·검색·고급 필터·정렬·도움말·빠른 이동·HUD·레이더·로컬 진단 백업은 서버 상태를 바꾸지 않습니다. 자동
              호출은 현재 페이지 최대 8종목 <code>POST /api/market/quote</code> 조회 전용이며, 서버 상태를 변경하는 동작은
              사용자가 명시적으로 누르는 <strong>관심종목 별표 토글</strong>(<code>POST /api/watchlist</code>)과{' '}
              <strong>마스터 갱신</strong>(<code>POST /api/data/master/refresh</code>) 2가지만 존재합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>Q. 로컬 진단 스냅샷 백업(JSON · Markdown)에 민감 정보나 오류 원문이 들어가나요?</h4>
            <p>
              아니요. 브라우저 내부에서 허용된 화이트리스트 집계 수치만 직렬화하며 서버로 전송하지 않습니다. API
              키·시크릿·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)는 물론{' '}
              <strong>자유 오류 원문 문자열</strong>도 0바이트 제외하고 고정 오류 분류 건수만 기록합니다. 서버 기준 시각이
              무효하면 파일명에 <code>undated</code>를 사용합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>Q. KIS 보유 배지에 &apos;KIS 이전 보유&apos;라고 뜨는 이유는 무엇인가요?</h4>
            <p>
              KIS 잔고가 최신 전체 성공(<code>ready</code> + <code>complete</code>) 상태가 아니고 만료(<code>stale</code>)나
              부분조회(<code>partial</code>)·오류 상태일 때는 마지막 확인 잔고임을 구분하기 위해{' '}
              <strong>KIS 이전 보유</strong>로 표기합니다. 로컬 서버 오프라인 시에는 모든 계좌·전략 연계를{' '}
              <strong>미확인</strong>으로 분리합니다.
            </p>
          </article>
          <article className="market-help-card">
            <h4>Q. 시장 탐색에서 바로 이동할 수 있는 연관 화면은 어디인가요?</h4>
            <p>
              저장 목록 관리는 <Link to="/watchlist">관심종목</Link>, 실제 시세·차트 확인은{' '}
              <Link to="/trade">트레이딩</Link>, 모의 주문·대조는 <Link to="/paper">KIS 모의 매매</Link>, 마스터·일봉
              수집은 <Link to="/data">데이터 상태</Link>, 전략 규칙 연결은 <Link to="/strategies">전략 스튜디오</Link>,
              자격·연결 점검은 <Link to="/settings">연결·설정</Link>으로 연결됩니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
