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
 * `/dashboard` 2단 보조 영역에서 열고 닫는 4탭 WAI-ARIA 대화형 도움말 패널.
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
          <h3>대시보드 실전 홈 사용방법</h3>
          <p className="dash-help-sub">
            홈 화면 진입·새로고침·3초 폴링·환경 전환(<code>KIS 모의 ↔ DEMO 합성</code>)·도움말·진단 백업 전 과정은{' '}
            <strong>100% 읽기 전용</strong>(<code>GET /api/state</code> · 장전 계획 요약{' '}
            <code>GET /api/morning</code>, <code>POST</code> 0건, 추가 KIS 업무 API 호출 0건)으로 동작합니다. 장전 운용
            계획 승인은 포트폴리오(<code>/portfolio?environment=kis-paper</code>), 관심종목 편집은 관심종목(
            <code>/watchlist</code>)에서 수행합니다.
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
            <h4>좌측 65% 주 환경 자산 히어로 · 보유 상위 확인</h4>
            <p>
              홈 진입 시 기본 주 환경은 <strong>KIS 모의 계좌</strong>입니다. 총 평가자산(화면 합계)·평가손익·주문가능현금·잔고
              및 주문 최종 전체 성공 시각(KST)·미체결·불명 건수와 보유 종목 상위 3행(모바일 2행)을 3초 안에 확인합니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">2단계</span>
            <h4>우측 35% 오늘 할 일 · 장전 계획 1줄 점검</h4>
            <p>
              <strong>오늘 할 일</strong>에서 중복 제거된 중요 경보(<code>×N</code> 반복 압축)·거래 상태·우선 조치를
              최대 3건 확인하고, <strong>장전 계획</strong> 1줄 요약에서{' '}
              <Link to="/portfolio?environment=kis-paper">계획 검토</Link>로 이동해 승인·마감을 처리합니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">3단계</span>
            <h4>보조 환경 1줄 스트립으로 KIS ↔ DEMO 전환</h4>
            <p>
              하단 <strong>보조 환경 스트립</strong>은 숫자 경쟁과 <code>0원</code> 오표시를 막기 위해 금액을 숨기고
              상태와 링크만 표시합니다. 필요 시 <strong>DEMO로 전환</strong>하면 <code>DEMO 합성</code> 배지가 상시
              고정되며 <code>[KIS 모의]</code> 안전 스트립이 대칭 유지됩니다.
            </p>
          </li>
          <li>
            <span className="dash-help-step-no">4단계</span>
            <h4>관심종목 요약 · 단일 진단·백업 상세 확인</h4>
            <p>
              2단 <strong>관심종목 요약</strong>에서 현재가·등락률·보유 배지(<code>DEMO 보유</code>/
              <code>KIS 보유</code>/<code>KIS 이전 보유</code>)를 읽고, 하단 <strong>진단·백업 상세</strong>를 펼쳐{' '}
              <code>totalEquity</code> 참고 대조와 로컬 진단 JSON/Markdown 백업을 실행합니다.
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
            <h4>KIS 모의 계좌 (KIS REST · 기본 주 환경)</h4>
            <p>
              실제 한국투자증권 모의투자 REST 전체 연속조회(<code>complete: true</code>)로 확인한 예수금과 보유종목을
              표시합니다. <strong>KIS 계좌 요약</strong> 히어로는 <code>예수금 + 양수 보유 평가액</code> 기준을
              유지하며, 증권사 API <code>totalEquity</code> 참고값 대조는 하단 <strong>진단·백업 상세</strong>에만
              분리 표기합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>DEMO 계좌 (합성 시나리오 · 로컬 원장)</h4>
            <p>
              로컬 합성 시세 120봉 기반으로 동작하는 연습 계좌입니다. 총 평가자산은{' '}
              <code>보유 현금 + Σ(보유수량 × 합성 현재가)</code>로 계산하며, 주문가능현금은 보유 현금에서 미체결 매수
              예약액(<code>지정가 × 수량 + 예상 수수료 0.015% 올림</code>)을 제외한 값입니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>&apos;0원&apos; · &apos;미확인&apos; · &apos;평가 불가&apos; 3상태 엄격 분리</h4>
            <p>
              확인된 실제 잔고 0원만 <code>0원</code>으로 표기하며, 미연결·오프라인은 <strong>잔고 미확인</strong>/
              <strong>미확인</strong>, 보유종목 중 현재가 누락이 있으면 <strong>평가 불가</strong>로 엄격 분리합니다.
              KIS 단절·오프라인 시에도 DEMO로 자동 승격하지 않습니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>보조 환경 스트립 금액 미노출 원칙</h4>
            <p>
              비활성 환경 1줄 스트립에는 금액을 표시하지 않아 주 환경 자산과의 숫자 경쟁 및 <code>0원</code> 오표시
              위험을 원천 제거합니다. 대신 미체결·불명 건수와 원인 화면 이동 링크, 환경 전환 버튼을 제공합니다.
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
            <h4>전 환경 공통 안전 경고 상시 노출</h4>
            <p>
              긴급정지가 켜지거나 어느 환경이든 불명·전송 중 주문이 남아 있으면 선택한 환경(KIS/DEMO)이나{' '}
              <code>&lt;details&gt;</code> 접힘 상태와 무관하게 1스크린 <strong>오늘 할 일</strong>과 안전 스트립에
              상시 노출됩니다. 이미 접수된 주문은 <Link to="/orders">주문·체결</Link>·<Link to="/paper">KIS 모의 매매</Link>에서
              별도 확인합니다.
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
            <h4>100% 읽기 전용(Zero-Mutation Read) 홈 경계</h4>
            <p>
              개편된 <code>/dashboard</code> 홈에서는 진입·새로고침·3초 폴링·환경 전환·도움말·진단 백업 전 과정에서{' '}
              <code>POST</code> 요청을 0건 유지합니다. 장전 운용 계획 승인은{' '}
              <Link to="/portfolio?environment=kis-paper">포트폴리오</Link>, 관심종목 등록·해제는{' '}
              <Link to="/watchlist">관심종목</Link>에서 명시적으로 실행합니다.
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
            <h4>Q. 장전 운용 계획 승인이나 시장 관찰 차트는 어디로 이동했나요?</h4>
            <p>
              장전 운용 계획의 전체 브리핑·승인·마감은 <Link to="/portfolio?environment=kis-paper">포트폴리오</Link>로,
              종목 탐색·시장 관찰은 <Link to="/market">시장 탐색</Link>으로, 관심종목 검색·정렬·편집은{' '}
              <Link to="/watchlist">관심종목</Link>으로 역할을 분리했습니다. 홈은 3초 판단과 빠른 진입에 집중합니다.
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
            <h4>Q. KIS 연결이 끊어졌을 때 왜 DEMO 계좌로 자동 전환되지 않나요?</h4>
            <p>
              실전 기준 계좌가 단절된 상태에서 합성 DEMO 잔고로 자동 전환되면 계좌 자산을 오인할 위험이 큽니다. KIS
              단절·오프라인 시에는 <strong>이전 전체 성공값 · 최신 아님</strong> 또는 <strong>잔고 미확인</strong>을
              명시하고 <Link to="/settings">연결·설정</Link>으로 안내합니다.
            </p>
          </article>
          <article className="dash-help-card">
            <h4>Q. 로컬 서버가 오프라인일 때 대시보드 지표가 &apos;미확인&apos;으로 표시되는 이유는 무엇인가요?</h4>
            <p>
              서버 연결이 끊어진 상태에서 이전 캐시나 기본값을 &apos;정상&apos;·&apos;0원&apos;·&apos;0건&apos;으로
              표시하면 위험 상황을 오판할 수 있습니다. 오프라인일 때는 자산·할 일·진단·백업 모두{' '}
              <strong>미확인</strong>(JSON은 <code>null</code>/<code>&quot;unknown&quot;</code>)으로 엄격히 분리합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
