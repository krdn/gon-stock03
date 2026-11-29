import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';

/** 대시보드 사용방법 도움말 탭 식별자. */
export type DashboardHelpTabId = 'start' | 'accounts' | 'safety' | 'links';

/** 4탭 WAI-ARIA 대시보드 도움말 탭 목록. */
export const DASHBOARD_HELP_TABS: { id: DashboardHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'accounts', label: 'DEMO vs KIS 계좌·산식 사전' },
  { id: 'safety', label: '위험·실시간·전략 안전장치 사전' },
  { id: 'links', label: '화면 연동·진단 백업·FAQ' },
];

/**
 * `/dashboard` 제어 바 아래에서 열고 닫는 4탭 WAI-ARIA 대화형 도움말 패널.
 * 기본 접힘 상태로 배치되며, 좌우 화살표·Home·End 로빙 탭인덱스와 Escape 포커스 복귀를 지원한다.
 * 도움말 조작 중에는 서버 쓰기 또는 추가 API 요청을 전혀 발생시키지 않는다.
 */
export function DashboardHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<DashboardHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<DashboardHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + DASHBOARD_HELP_TABS.length) % DASHBOARD_HELP_TABS.length;
    const nextTab = DASHBOARD_HELP_TABS[normalized].id;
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
      moveTab(DASHBOARD_HELP_TABS.length - 1);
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
      className="dash-help"
      role="region"
      aria-label="대시보드 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="dash-help-head">
        <div>
          <h3>대시보드 통합 관제 사용방법</h3>
          <p className="dash-help-sub">
            화면 진입·새로고침·3초 폴링·도움말·빠른 섹션 이동·시장/관심종목 검색·정렬·로컬 진단 백업은 읽기 전용(
            <code>GET /api/state</code>, POST 0건, 추가 KIS API 호출 0건)이며, 관심종목 별표 토글(
            <code>POST /api/watchlist</code>)과 장전 운용 계획(<code>MorningPortfolio</code>)의 명시적 실행 버튼만 사용자
            클릭 시 서버 상태를 변경합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="dash-help-tabs" role="tablist" aria-label="대시보드 도움말 분류">
        {DASHBOARD_HELP_TABS.map((tab, index) => {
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
              className={'dash-help-tab' + (selected ? ' active' : '')}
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
        className="dash-help-body"
      >
        <ol className="dash-help-steps">
          <li>
            <span className="dash-help-step-no">1단계</span>
            <h4>상단 중요 알림 · 듀얼 계좌 요약 확인</h4>
            <p>
              진입 직후 첫 화면에서 중복 압축된 <strong>중요 알림</strong>(<code>×N</code> 반복 배지), 당일{' '}
              <strong>장전 운용 계획</strong>, <strong>DEMO 계좌 요약</strong>과 <strong>KIS 계좌 요약</strong>의 총
              평가자산·미체결·불명 건수를 먼저 대조합니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">2단계</span>
            <h4>관제 HUD · 우선순위 액션 레이더 점검</h4>
            <p>
              빠른 이동 바 아래 <strong>통합 관제 HUD</strong> 4카드에서 연결 신선도, 공통 한도, 전략 활성, 경보·복기
              현황을 한눈에 살피고, <strong>우선순위 액션 레이더</strong>의 긴급·주의 조치 링크로 원인 화면에 즉시
              진입합니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">3단계</span>
            <h4>시장 관찰 · 듀얼 매매 준비 상태 대조</h4>
            <p>
              <strong>시장 관찰</strong>에서 합성 종목 전환과 <code>30봉 / 100봉 / 전체</code> 구간 통계·SMA20/60 추세·시장
              브레드스를 확인하고, 우측 <strong>매매 준비 상태</strong>에서 DEMO 가용 현금과 KIS 60초 주문 대조 상태를
              비교한 뒤 거래 화면으로 이동합니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">4단계</span>
            <h4>관심종목 탐색 · 진단 허브 · 로컬 백업</h4>
            <p>
              <strong>나의 관심종목</strong>에서 검색·5종 정렬과 DEMO/KIS 보유 배지를 확인하고, 하단{' '}
              <strong>통합 진단 허브</strong>에서 자산 배분과 종목별 최대 노출을 대조합니다. 점검 기록은{' '}
              <strong>로컬 진단 스냅샷 백업</strong>으로 안전하게 저장할 수 있습니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-accounts`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-accounts`}
        tabIndex={activeTab === 'accounts' ? 0 : undefined}
        hidden={activeTab !== 'accounts'}
        className="dash-help-body"
      >
        <div className="dash-help-grid">
          <article className="dash-help-card">
            <h4>DEMO 계좌 (합성 시나리오 · 로컬 원장)</h4>
            <p>
              로컬 합성 시세 120봉 기반으로 동작하는 연습 계좌입니다. 총 평가자산은{' '}
              <code>보유 현금 + Σ(보유수량 × 합성 현재가)</code>로 계산하며, 주문 가능 현금은 보유 현금에서 미체결 매수
              예약액(<code>지정가 × 수량 + 예상 수수료 0.015% 올림</code>)을 제외한 값입니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>KIS 모의 계좌 (KIS REST · 모의 VTS)</h4>
            <p>
              실제 한국투자증권 모의투자 REST 전체 연속조회(<code>complete: true</code>)로 확인한 예수금과 보유종목을
              표시합니다. <strong>KIS 계좌 요약</strong> 카드는 <code>예수금 + 양수 보유 평가액</code> 기준을 유지하며,
              증권사 API <code>totalEquity</code> 참고값 대조는 하단 <strong>통합 진단 허브</strong>에만 분리 표기합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>현재가 누락 · 부분 실패 · 미연결의 정직한 분리</h4>
            <p>
              보유종목 중 1종목이라도 현재가가 없으면 <code>0원</code>으로 대체하지 않고 <strong>평가 불가</strong>로
              표기합니다. 부분 조회(<code>partial</code>)나 오류 시에는 확인된 이전 전체 성공값만 경고와 함께 보존하고,
              최초 미연결 계좌에 가짜 <code>0원</code>을 생성하지 않습니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>종목별 최대 노출 · 일일 손실 소진율 산식</h4>
            <p>
              종목별 최대 노출은 <code>보유 평가액 + 미체결 매수 예약액</code>을 합산해 공통 종목 한도(
              <code>maxPosition</code>) 대비 백분율로 산출합니다. DEMO 일일 손실 소진율은 <code>dailyLoss &gt; 0</code>일
              때만 백분율 바를 계산하며, KIS 대조·불명 미확정 상태는 항상 <strong>미확인</strong>으로 분리합니다.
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
        className="dash-help-body"
      >
        <div className="dash-help-grid">
          <article className="dash-help-card">
            <h4>긴급정지 · 공통 위험 한도</h4>
            <p>
              긴급정지가 켜지면 DEMO와 KIS 모의 양쪽의 신규 주문과 전략 실행이 즉시 차단됩니다. 단, 이미 접수된 미체결
              주문은 자동 취소되지 않으므로 <Link to="/orders">주문·체결</Link> 또는 <Link to="/paper">KIS 모의 매매</Link>
              에서 별도 확인해야 합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>60초 주문 대조 신선도 · serverNow 단조 시계</h4>
            <p>
              KIS 당일 주문 대조는 60초(<code>BALANCE_STALE_MS</code>)가 지나면 <strong>미체결 미확인</strong>으로 자동
              만료됩니다. 모든 신선도·경과 판정은 브라우저 기기 시계가 아닌 서버 단조 시계(<code>serverNow</code>)를
              사용하며, 기준 시각이 없으면 <strong>신선도 미확인</strong>으로 안전하게 보류(fail-closed)합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>불명·전송 중 주문 차단 · 실시간 입력 게이트</h4>
            <p>
              응답 불명(<code>unknown</code>)이나 전송 중(<code>sending</code>) 주문이 1건이라도 있으면 중복 전송을 막기
              위해 신규 KIS 모의 주문이 차단됩니다. 실시간 WebSocket 시세가 만료되거나 REST 대조가 미완료여도 KIS 전략
              실시간 입력이 즉시 차단됩니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>중요 알림 중복 압축 · 읽기 전용(Zero-Mutation Read) 경계</h4>
            <p>
              동일한 등급·환경·대상·제목의 반복 경보는 최신 1건으로 압축해 <code>×N</code> 배지로 표시하여, 반복 경보 뒤에
              가려지던 긴급정지·오류 경보를 놓치지 않게 합니다. 화면 진입·새로고침·3초 폴링·도움말·빠른 섹션 이동·시장/관심종목
              검색·정렬·로컬 진단 백업은 읽기 전용(POST 0건, 추가 KIS API 호출 0건)이며, 관심종목 별표 토글(
              <code>POST /api/watchlist</code>)과 장전 운용 계획(<code>MorningPortfolio</code>)의 명시적 실행 버튼만 사용자
              클릭 시 서버 상태를 변경합니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-links`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-links`}
        tabIndex={activeTab === 'links' ? 0 : undefined}
        hidden={activeTab !== 'links'}
        className="dash-help-body"
      >
        <div className="dash-help-faq">
          <article className="dash-help-card">
            <h4>Q. 대시보드에서 바로 이동할 수 있는 주요 화면 경로는 어떻게 구분되나요?</h4>
            <p>
              연습 주문은 <Link to="/trade?mode=demo">DEMO 트레이딩</Link>, 실제 KIS 모의 주문·당일 대조는{' '}
              <Link to="/paper">KIS 모의 매매</Link>, 보유종목 상세 분석은 <Link to="/portfolio">포트폴리오</Link>, 자동
              규칙은 <Link to="/strategies?environment=demo">전략 스튜디오</Link>, 한도·긴급정지는{' '}
              <Link to="/risk">위험관리</Link>, 연결 자격 점검은 <Link to="/settings">연결·설정</Link>으로 바로 연결됩니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>Q. 관심종목에 등록했는데 합성 시세 표에 없는 종목은 왜 별도 카드에 보이나요?</h4>
            <p>
              로컬 데모 합성 시세는 8개 대표 종목만 제공합니다. 실제 종목 마스터에서 추가한 관심종목(예: 코스닥·개별주)은
              합성 표에 가짜 가격을 넣지 않고 <strong>합성 미수록 관심종목</strong> 카드에 분리 표시해{' '}
              <Link to="/watchlist">관심종목</Link>·실제 시세·모의 매매로 바로 이동할 수 있게 합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>Q. 로컬 진단 스냅샷 백업(JSON · Markdown)에 민감 정보가 포함되나요?</h4>
            <p>
              아니요. 백업은 브라우저 내부에서 허용된 화이트리스트 요약 수치만 직렬화하며 서버로 전송하지 않습니다. API
              키·시크릿·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 문자열은{' '}
              <strong>0바이트</strong> 제외되며, 서버 기준 시각이 없을 때는 파일명에 <code>undated</code>를 사용합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>Q. 로컬 서버가 오프라인일 때 대시보드 지표가 &apos;미확인&apos;으로 표시되는 이유는 무엇인가요?</h4>
            <p>
              서버 연결이 끊어진 상태에서 이전 캐시나 기본값을 &apos;정상&apos;·&apos;0원&apos;·&apos;0건&apos;으로
              표시하면 위험 상황을 오판할 수 있습니다. 오프라인일 때는 관제 HUD·액션 레이더·진단 허브·백업 모두{' '}
              <strong>미확인</strong>(JSON은 <code>null</code>/<code>&quot;unknown&quot;</code>)으로 엄격히 분리합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
