import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';

/** 관심종목 사용방법 도움말 탭 식별자. */
export type WatchlistHelpTabId = 'start' | 'quotes' | 'safety' | 'boundary';

/** `/watchlist` 전용 4탭 WAI-ARIA 도움말 탭 목록. */
export const WATCHLIST_HELP_TABS: { id: WatchlistHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'quotes', label: '시세·보유·밴드·신선도 사전' },
  { id: 'safety', label: '제외·미확인·거래제한·안전 경계' },
  { id: 'boundary', label: '읽기·쓰기 경계·백업·FAQ' },
];

/**
 * `/watchlist` 상단 헤더에서 열고 닫는 4탭 WAI-ARIA 대화형 도움말 패널.
 * 기본 접힘 상태로 배치되며 좌우 화살표·Home·End 로빙 탭인덱스와 Escape 포커스 복귀를 지원한다.
 * 도움말 조작 중에는 서버 호출을 전혀 발생시키지 않는다(0건).
 */
export function WatchlistHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<WatchlistHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<WatchlistHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + WATCHLIST_HELP_TABS.length) % WATCHLIST_HELP_TABS.length;
    const nextTab = WATCHLIST_HELP_TABS[normalized].id;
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
      moveTab(WATCHLIST_HELP_TABS.length - 1);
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
      className="watchlist-help"
      role="region"
      aria-label="관심종목 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="watchlist-help-head">
        <div>
          <h3>관심종목 사용방법</h3>
          <p className="watchlist-help-sub">
            진입·검색·빠른 추가 메모리 검색·고급 필터·정렬·도움말·관제 워크벤치·로컬 백업은 서버 상태를 바꾸지
            않습니다. 자동 조회는 현재 페이지 활성 최대 8종목 <code>POST /api/market/quote</code> 조회 전용이며, 서버
            상태 변경은 명시적 클릭의 관심 등록/해제/되돌리기(<code>POST /api/watchlist</code>)와 마스터 갱신(
            <code>POST /api/data/master/refresh</code>) 2가지만 존재합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="watchlist-help-tabs" role="tablist" aria-label="관심종목 도움말 분류">
        {WATCHLIST_HELP_TABS.map((tab, index) => {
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
              className={'watchlist-help-tab' + (selected ? ' active' : '')}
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
        className="watchlist-help-body"
      >
        <ol className="watchlist-help-steps">
          <li>
            <span className="watchlist-help-step-no">1단계</span>
            <h4>빠른 종목 추가 · 관심 해제 되돌리기</h4>
            <p>
              <strong>빠른 추가</strong> 버튼을 열면 이미 불러온 전체 종목 마스터를 메모리에서 즉시 검색(추가 API
              0건)해 1클릭으로 등록할 수 있습니다. 별표 클릭·Space로 실수 해제한 종목은 상단 되돌리기 바에서 1클릭으로
              복구할 수 있습니다.
            </p>
          </li>
          <li>
            <span className="watchlist-help-step-no">2단계</span>
            <h4>보유·후보·전략·일지·위생 고급 필터 · 시세 정렬</h4>
            <p>
              <strong>고급 필터 · 정렬</strong>에서 보유종목, 미보유 후보, 전략 연결, 매매일지 기록, KIS 미체결,
              주의·위생 점검과 KRX 섹터·증권그룹을 조합하세요. 등락률·거래량 정렬은{' '}
              <strong>현재 페이지(최대 8종목)</strong> 표시 순서에만 적용되어 불필요한 시세 재조회를 유발하지 않습니다.
            </p>
          </li>
          <li>
            <span className="watchlist-help-step-no">3단계</span>
            <h4>종목 상세에서 보유 평단 괴리 · 일일 가격 밴드 확인</h4>
            <p>
              행을 눌러 <strong>종목 상세</strong>를 열면 종목코드 복사, 일일 상·하한가 가격 밴드, 호가단위, 추정
              거래대금과 함께 <strong>DEMO/KIS 보유 평단 대비 현재가 괴리율(%)·추정 미실현 손익</strong>, 전략·일지·미체결
              맥락을 한 번에 점검합니다.
            </p>
          </li>
          <li>
            <span className="watchlist-help-step-no">4단계</span>
            <h4>하단 관제 워크벤치로 편중·펄스·백업 관리</h4>
            <p>
              하단의 <strong>관제 HUD · 편중/위생 레이더 · 시세 펄스 · 진단 허브 · 로컬 백업</strong>에서 관심종목
              집합의 섹터 집중도 경보와 현재 페이지 등락 강도를 비교하고, 코드 목록 복사나 민감정보 0바이트 진단
              스냅샷(JSON/Markdown)을 저장합니다.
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
        className="watchlist-help-body"
      >
        <div className="watchlist-help-grid">
          <article className="watchlist-help-card">
            <h4>보유 평단 괴리(%) · 추정 미실현 손익 계산 기준</h4>
            <p>
              수신된 KIS REST 현재가(<code>quote.price</code>)와 DEMO/KIS 보유 평단(<code>average</code>)의 차이로{' '}
              <code>(현재가 - 평단) / 평단 × 100</code>을 계산합니다.{' '}
              <strong>미실현 추정치이며 수수료·제세금은 반영되지 않습니다.</strong>
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>KIS 잔고 최신 vs 이전 전체 성공값 구분</h4>
            <p>
              KIS 잔고가 최신 전체 성공(<code>ready</code> + <code>complete</code>)일 때만 <strong>KIS 보유</strong>로
              표기합니다. 만료(<code>stale</code>)·부분조회(<code>partial</code>)·오류 상태에서는{' '}
              <strong>KIS 이전 보유</strong> 및 <strong>이전 전체 성공값 · 최신 아님 (최종 전체 성공 KST)</strong>으로
              명확히 분리합니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>현재 페이지 최대 8종목 순차 조회 · 15초 갱신 · 30초 지연</h4>
            <p>
              현재 페이지의 활성 종목 최대 8종목만 순차 조회(<code>POST /api/market/quote</code>)하고 완료 15초 뒤
              갱신합니다. 서버 단조 시계(<code>serverNow</code>) 기준 30초 경과 또는 실패 시 <strong>지연</strong>으로
              표시하며 탭 숨김·이탈 시 즉시 중단합니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>일일 가격 밴드 · 호가단위 · 추정 거래대금</h4>
            <p>
              상·하한가 밴드 위치(%)와 호가단위(<code>tickSize</code>)는 KIS REST 시세 응답 기준입니다. 추정 거래대금은{' '}
              <code>현재가 × 누적거래량</code> 추정치로 거래소 실제 누적 체결대금과 다릅니다.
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
        className="watchlist-help-body"
      >
        <div className="watchlist-help-grid">
          <article className="watchlist-help-card">
            <h4>마스터 기준 주의 건수 vs 수신 시세 기준 정지·정리매매 경계</h4>
            <p>
              하단 HUD·레이더의 <strong>마스터 주의 건수</strong>는 공개 종목 마스터 파일의 거래정지·정리매매 플래그
              집계입니다. 반면 행·상세·시세 펄스의 <strong>수신 시세 기준 정지/정리매매</strong>는 현재 페이지 KIS REST
              응답(<code>stopped</code>/<code>liquidation</code>) 기준이므로 두 출처를 혼동하지 않고 분리 표기합니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>마스터 제외 · 미확인 종목 보호 및 시세 조회 0건</h4>
            <p>
              이미 저장된 코드가 마스터에서 제외되거나(<code>removed</code>) 아직 확인되지 않아도(<code>unverified</code>)
              목록에서 임의 삭제하지 않고 보존합니다. 두 상태는 시세 조회(<code>POST /api/market/quote</code>) 0건으로
              차단되며, 트레이딩·KIS 모의 매매 링크도 숨깁니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>숫자 6자리 vs 영문 포함 코드 · 주문 제한</h4>
            <p>
              숫자 6자리 활성 종목은 트레이딩 시세·KIS 모의 주문을 지원합니다. 한화우(<code>00088K</code>) 등 영문 포함
              코드는 관심 저장·시세 조회는 가능하지만 트레이딩 시세 보기 링크가 숨겨지며 KIS 모의 주문에서도 숫자 6자리
              제한이 적용됩니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>최초 연결 전(!server) · 오프라인(!available) 정직 분리</h4>
            <p>
              최초 서버 응답 전에는 프리뷰 4종목을 저장 목록으로 집계·표시하지 않고(시세 조회 0건) <strong>미확인</strong>
              으로 유지합니다. 연결 단절 시 마지막 확인 목록은 보존하되 계좌·전략·일지·미체결 연계를 <strong>미확인</strong>
              으로 분리하고 쓰기 버튼을 비활성화합니다.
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
        className="watchlist-help-body"
      >
        <div className="watchlist-help-faq">
          <article className="watchlist-help-card">
            <h4>Q. 관심종목 화면에서 서버 상태를 바꾸는 동작은 무엇인가요?</h4>
            <p>
              명시적으로 클릭하는 <strong>관심 등록·해제·빠른 추가·되돌리기</strong>(<code>POST /api/watchlist</code>)와{' '}
              <strong>마스터 갱신</strong>(<code>POST /api/data/master/refresh</code>) 2가지만 서버 상태를 바꿉니다.
              도움말·빠른 추가 메모리 검색·고급 필터·정렬·HUD·레이더·시세 펄스·로컬 백업은 100% 읽기 전용이며 주문
              요청은 어떤 경우에도 전송하지 않습니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>Q. 로컬 백업(코드 목록 · JSON · Markdown)에 민감 정보나 일지 본문이 들어가나요?</h4>
            <p>
              아니요. 브라우저 내부 단방향 내보내기·복사 전용이며 파일 가져오기(업로드) 경로를 두지 않습니다. 비밀값·토큰·
              계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 원문·매매일지 자유 텍스트(
              <code>journal.text</code>)·검색 원문은 0바이트 제외하며, 서버 기준 시각이 무효하면 파일명에{' '}
              <code>undated</code>를 사용합니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>Q. 등락률·거래량 순으로 정렬해도 KIS 호출이 늘어나지 않나요?</h4>
            <p>
              네. 전체 필터·페이지 분할과 조회 대상 코드(<code>codes</code>)는 수신 시세에 의존하지 않으며, 시세 정렬은
              현재 화면에 표시된 최대 8종목의 순서만 재정렬합니다. 따라서 페이지 이동이나 정렬 전환 시 시세 재조회
              피드백 루프가 발생하지 않습니다.
            </p>
          </article>
          <article className="watchlist-help-card">
            <h4>Q. 관심종목에서 바로 이어갈 수 있는 연관 화면은 어디인가요?</h4>
            <p>
              전체 종목 탐색은 <Link to="/market">시장 탐색</Link>, 차트·호가 점검은 <Link to="/trade">트레이딩</Link>,
              모의 주문·대조는 <Link to="/paper">KIS 모의 매매</Link>, 전략 연결은{' '}
              <Link to="/strategies">전략 스튜디오</Link>, 기록 관리는 <Link to="/journal">매매일지</Link>, 마스터·일봉
              점검은 <Link to="/data">데이터 상태</Link>, 연결 진단은 <Link to="/settings">연결·설정</Link>으로 이동할 수
              있습니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
