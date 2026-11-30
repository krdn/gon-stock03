import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { DESIGN_HELP_TABS, type DesignHelpTabId } from '../pages/design-helpers';

/**
 * `/design` 화면 지도 헤더에서 열고 닫는 4탭 WAI-ARIA 대화형 도움말 패널.
 * 기본 접힘 상태로 배치되어 1440×900 및 390×844 첫 뷰포트 높이에 0px 영향만 주며,
 * 좌우 화살표·Home·End 로빙 탭인덱스와 Escape 닫기 시 토글 버튼 포커스 복귀를 지원한다.
 * 조작 중에는 서버 쓰기(비-GET) 및 추가 KIS API 호출을 전혀 발생시키지 않는다.
 */
export function DesignHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<DesignHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<DesignHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + DESIGN_HELP_TABS.length) % DESIGN_HELP_TABS.length;
    const nextTab = DESIGN_HELP_TABS[normalized].id;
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
      moveTab(DESIGN_HELP_TABS.length - 1);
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
      className="design-help"
      role="region"
      aria-label="설계실 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="design-help-head">
        <div>
          <h3>설계실(/design) 통합 아키텍처·검증 가이드</h3>
          <p className="design-help-sub">
            설계실은 100% 읽기 전용(Zero-Mutation Read) 화면입니다. 진입·새로고침·6개 주제 전환·도움말·16화면
            검색/필터·API 지도 필터·로컬 명세 백업 전 과정에서 비-GET 요청 0건, KIS 업무 API 자동 호출 0건을
            유지합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="design-help-tabs" role="tablist" aria-label="설계실 도움말 분류">
        {DESIGN_HELP_TABS.map((tab, index) => {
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
              className={'design-help-tab' + (selected ? ' active' : '')}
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
        className="design-help-body"
      >
        <ol className="design-help-steps">
          <li>
            <span className="design-help-step-no">1단계</span>
            <h4>상단 6개 설계 주제 · 화면 지도 탐색</h4>
            <p>
              <strong>전체 설계 · 화면별 상세 · 시스템 구조 · 주문 흐름 · 개발 단계 · 리서치·API</strong> 6개 주제로
              시스템 청사진을 확인합니다. <strong>화면 지도</strong>에서 화면 버튼을 누르면 상세 명세와 GitHub 개선
              이슈 링크로 바로 이동합니다.
            </p>
          </li>
          <li>
            <span className="design-help-step-no">2단계</span>
            <h4>16화면 통합 관제 HUD · 검색 워크벤치 대조</h4>
            <p>
              하단 <strong>통합 관제 HUD</strong>에서 16화면(기본 15 + <code>/settings/trading</code>) v2 완성 현황과
              현재 로컬/KIS 연결·긴급정지 경계를 확인하고, <strong>16화면 통합 검색·필터</strong>로 그룹·단계·읽기/쓰기
              경계별 화면을 빠르게 찾습니다.
            </p>
          </li>
          <li>
            <span className="design-help-step-no">3단계</span>
            <h4>주문 흐름 5단계 · 5대 보안 불변식 점검</h4>
            <p>
              <strong>시스템 구조</strong> 탭에서 4계층 실시간 상태와 5대 보안·격리 불변식을 점검하고,{' '}
              <strong>주문 흐름</strong> 탭에서 5단계별 DEMO 합성 vs KIS 모의 동작 차이와 현재 로컬 한도를 대조합니다.
            </p>
          </li>
          <li>
            <span className="design-help-step-no">4단계</span>
            <h4>로컬 설계·아키텍처 명세 스냅샷 백업</h4>
            <p>
              전체 설계 최하단 <strong>로컬 설계 명세 백업</strong>에서 화이트리스트 요약(JSON/Markdown)을 복사하거나
              파일로 보관합니다. 서버로 전송하지 않으며 비밀값·토큰·계좌번호·주문번호·자유 오류 원문은 0바이트
              제외됩니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-architecture`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-architecture`}
        tabIndex={activeTab === 'architecture' ? 0 : undefined}
        hidden={activeTab !== 'architecture'}
        className="design-help-body"
      >
        <div className="design-help-grid">
          <article className="design-help-card">
            <h4>16화면 체계 (기본 15화면 + /settings/trading)</h4>
            <p>
              <code>src/specs.ts</code> 기본 15개 레지스트리 화면과 연결 설정 하위의{' '}
              <Link to="/settings/trading">매매 설정(/settings/trading)</Link>을 합쳐 총 16개 화면으로 구성됩니다. 모든
              화면이 4탭 도움말·관제 HUD·안전 경계 기준선(v2)을 갖춥니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>DEMO 합성 데이터 vs KIS 모의 환경 분리</h4>
            <p>
              <strong>DEMO</strong>는 로컬 SQLite와 합성 120봉으로 연습하며, <strong>KIS 모의</strong>는 한국투자증권
              모의투자(VTS) REST·WebSocket 응답을 별도 원장으로 관리합니다. 합성 시세를 실제 과거/실시간 가격으로 섞지
              않습니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>Infisical 서버 전용 비밀 주입 경계</h4>
            <p>
              <code>KIS_APP_KEY</code>·<code>KIS_APP_SECRET</code>·계좌번호·토큰은 Infisical을 통해 로컬 Node.js 서버
              프로세스에만 주입됩니다. 프런트 번들, HTML, <code>localStorage</code>, API 응답, 백업 파일에는 비밀값이
              0바이트 유지됩니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>A2UI Out-of-Scope 절대 금지 구역</h4>
            <p>
              기존 16개 화면, 상태줄(<code>DataStatusLine</code>), 긴급정지, 주문·취소·불명 복구(
              <Link to="/paper">/paper</Link>), 위험관리(<Link to="/risk">/risk</Link>), 연결·설정(
              <Link to="/settings">/settings</Link>)은 호스트 고정 UI 계약을 유지합니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-verification`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-verification`}
        tabIndex={activeTab === 'verification' ? 0 : undefined}
        hidden={activeTab !== 'verification'}
        className="design-help-body"
      >
        <div className="design-help-grid">
          <article className="design-help-card">
            <h4>단위 · 격리 E2E · 브라우저 실측 범위</h4>
            <p>
              저장소 단위 테스트(<code>npm test</code>), TypeScript/Vite 빌드, 동적 <code>E2E_PORT</code> 격리
              Playwright E2E, <code>1440×900</code>·<code>390×844</code> 브라우저 실측으로 화면 계약과 회귀를
              검증합니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>#25 종결 예외 · #197 장중 운용 수용 경계 분리</h4>
            <p>
              오프라인 fixture 및 격리 브라우저 통과는 실제 증권사 장중 운용 수용을 대신하지 않습니다.{' '}
              <strong>#25</strong>는 2026-11-20 종결되었고 부분체결 직후 잔량 취소 미관측 1건만 예외 기록으로 남아
              있으며, <strong>#197</strong>(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용)이 실제 장중 운용 수용
              대기 중입니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>목표 계약 vs 현재 동작 범위</h4>
            <p>
              <strong>화면별 상세</strong> 탭은 상단에 현재 구현된 동작 범위와 후속·검증 경계를 먼저 보여주고, 하단에
              목표 계약(사용자 작업·데이터·실패 처리·완료 기준)을 분리해 현재 상태와 목표를 혼동하지 않게 합니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>오프라인(!available) · 이전 KIS 잔고 정직 분리</h4>
            <p>
              로컬 서버가 오프라인이면 모든 실시간 지표를 <strong>미확인</strong>으로 표시합니다. KIS 잔고가 최신 전체
              성공이 아니면 <strong>이전 전체 성공값 · 최신 아님</strong> 경고를 붙여 최신 잔고로 오인하지 않게 합니다.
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
        className="design-help-body"
      >
        <div className="design-help-faq">
          <article className="design-help-card">
            <h4>Q. 설계실에서 버튼을 누르거나 탭을 전환하면 서버 상태나 KIS 계좌에 영향이 가나요?</h4>
            <p>
              아니요. 설계실은 진입·새로고침·6탭 전환·도움말·검색·필터·로컬 백업 전 과정에서 <strong>비-GET 요청 0건</strong>과{' '}
              <strong>KIS 업무 API 자동 호출 0건</strong>을 유지합니다. 실시간 상태 카드도 공통 <code>GET /api/state</code>{' '}
              읽기 전용 스냅샷만 대조합니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>Q. 로컬 설계 명세 백업(JSON · Markdown)에는 어떤 정보가 제외되나요?</h4>
            <p>
              허용된 화이트리스트 요약 필드만 브라우저 내부에서 직렬화합니다. 비밀값(<code>secrets</code>), 토큰(
              <code>tokens</code>), 계좌번호(<code>accountNumbers</code>), 증권사 주문번호(<code>brokerId</code>),
              요청 ID(<code>requestId</code>), 자유 오류 원문(<code>rawErrorText</code>)과 검색어 원문은{' '}
              <strong>0바이트</strong> 제외되며, 서버 기준 시각이 무효하면 <code>기준 시각 미확인</code> 및 파일명{' '}
              <code>undated</code>를 사용합니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>Q. 15개 기본 화면 외에 16번째 화면인 매매 설정은 어디서 확인하나요?</h4>
            <p>
              <strong>화면별 상세</strong>에서 <strong>연결·설정</strong>을 열면 <Link to="/settings/trading">매매 설정 열기</Link>와
              의견 이슈(<code>#152</code>) 링크가 함께 제공되며, <strong>전체 설계</strong> 하단 16화면 통합 검색·필터에서도
              바로 찾을 수 있습니다.
            </p>
          </article>
          <article className="design-help-card">
            <h4>Q. 프로젝트 지도 수정 초안이나 로컬 백업을 저장하면 AI가 자동 실행되나요?</h4>
            <p>
              아니요. 프로젝트 지도 초안 저장과 설계실 로컬 명세 백업은 브라우저 안의 기록·복사·다운로드 도구일 뿐이며
              AI 실행, 코드 변경, 주문 승인 또는 GitHub 자동 반영을 수행하지 않습니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
