import { useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

/** 알림·이벤트 사용방법 도움말 탭 식별자. */
export type AlertsHelpTabId = 'workflow' | 'sources' | 'safety' | 'faq';

/** 4탭 WAI-ARIA 알림·이벤트 도움말 탭 목록. */
export const ALERTS_HELP_TABS: { id: AlertsHelpTabId; label: string }[] = [
  { id: 'workflow', label: '처음부터 따라하기' },
  { id: 'sources', label: '이벤트 출처·중요도·중복 억제 사전' },
  { id: 'safety', label: '읽음 영속성·실시간·안전 경계 사전' },
  { id: 'faq', label: '요청 ID 추적·묶어보기·백업·FAQ' },
];

/**
 * `/alerts` 상단에서 열고 닫는 4탭 WAI-ARIA 대화형 알림·이벤트 도움말 패널.
 * 운영 경보 HUD 점검, 출처·중복 억제 구조, 읽음 영속성·안전 경계, 요청 ID 추적과 로컬 백업을 안내한다.
 */
export function AlertsHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<AlertsHelpTabId>('workflow');
  const tabRefs = useRef<Partial<Record<AlertsHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + ALERTS_HELP_TABS.length) % ALERTS_HELP_TABS.length;
    const nextTab = ALERTS_HELP_TABS[normalized].id;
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
      moveTab(ALERTS_HELP_TABS.length - 1);
    }
  }

  return (
    <section
      id={panelId}
      className="alerts-help"
      role="region"
      aria-label="알림·이벤트 사용방법 도움말"
    >
      <div className="alerts-help-head">
        <div>
          <h3>알림·이벤트 사용방법</h3>
          <p className="alerts-help-sub">
            운영 경보 관제 HUD 점검, 다차원 트리아지·반복 안내 묶어보기, 읽음 영속성과 안전 경계, 동일 요청 ID 추적 및
            JSON·CSV 로컬 백업 방법을 정리했습니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="alerts-help-tabs" role="tablist" aria-label="알림·이벤트 도움말 분류">
        {ALERTS_HELP_TABS.map((tab, index) => {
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
              className={'alerts-help-tab' + (selected ? ' active' : '')}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={event => handleTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        id={`${panelId}-panel-workflow`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-workflow`}
        tabIndex={activeTab === 'workflow' ? 0 : undefined}
        hidden={activeTab !== 'workflow'}
        className="alerts-help-body"
      >
        <ol className="alerts-help-steps">
          <li>
            <span className="alerts-help-step-no">1단계</span>
            <h4>운영 경보 HUD에서 긴급 상황부터 점검</h4>
            <p>
              상단 4카드 HUD에서 미읽음 <strong>오류·주의</strong> 건수, 1,000건 보관 슬롯 소진율,{' '}
              <strong>긴급정지·KIS 불명·전송중</strong> 건수, <strong>KIS 연결·실시간 게이트</strong>를 한눈에
              확인합니다. 긴급 항목이 있으면 첫 카드 버튼으로 미읽음 주의·오류만 바로 추립니다.
            </p>
          </li>
          <li>
            <span className="alerts-help-step-no">2단계</span>
            <h4>빠른 프리셋 · 다차원 필터로 트리아지</h4>
            <p>
              <strong>중요도 · 환경 · 읽음 상태</strong>와 <strong>원인 영역 · KST 기간 · 정렬 · 이벤트 검색</strong>
              으로 장애·차단 기록을 빠르게 좁힙니다. 빠른 프리셋 칩으로 KIS 모의, 차단·실패·위험, 요청 ID 보유 항목을
              원클릭으로 전환할 수 있습니다.
            </p>
          </li>
          <li>
            <span className="alerts-help-step-no">3단계</span>
            <h4>반복 안내 묶어보기 · 개별/일괄 읽음 확인</h4>
            <p>
              동일한 안내 로그가 연속될 때는 <strong>반복 안내 묶어보기</strong>를 켜 목록을 압축하고 필요할 때 펼쳐
              봅니다. 확인을 마친 항목은 카드의 <strong>읽음 확인</strong>으로 1건씩 처리하거나 헤더 버튼으로 현재
              필터 결과 전체를 일괄 읽음 처리합니다.
            </p>
          </li>
          <li>
            <span className="alerts-help-step-no">4단계</span>
            <h4>동일 요청 ID 추적 · JSON/CSV 로컬 백업</h4>
            <p>
              주문·복구 감사 이벤트는 요청 식별자를 펼쳐 <strong>동일 요청 ID 추적</strong>으로 같은 거래 흐름만 모아
              대조합니다. 하단 3카드 허브에서 반복 TOP 5·영역별 미읽음을 점검하고 현재 필터 결과를 JSON·CSV로 로컬
              백업할 수 있습니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-sources`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-sources`}
        tabIndex={activeTab === 'sources' ? 0 : undefined}
        hidden={activeTab !== 'sources'}
        className="alerts-help-body"
      >
        <div className="alerts-help-grid">
          <article className="alerts-help-card">
            <h4>KIS 감사 투영 (paper:*) vs 일반 워크스페이스 이벤트</h4>
            <p>
              식별자가 <code>paper:</code>로 시작하는 항목은 KIS 모의 주문·대조·복구 감사 원장을 안전하게 투영한
              기록으로 카드에 <strong>KIS 감사 투영</strong> 배지가 표시됩니다. 계좌번호·토큰·원문 비밀값은 투영되지
              않으며 일반 워크스페이스 이벤트와 함께 시간순으로 통합 조회됩니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>3단계 중요도 (오류 · 주의 · 안내)</h4>
            <p>
              <strong>오류</strong>는 데모 재생 실패 등 치명적 서버·실행 오류처럼 즉시 원인 확인이 필요한 장애,{' '}
              <strong>주의</strong>는 KIS 연결 확인 실패·긴급정지·주문 차단·응답 불명/거부 등 운영자 개입이 필요한
              경고, <strong>안내</strong>는 정상 접수·체결·잔고 확인 등 일반 운영 기록을 나타냅니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>4대 환경 구분 (DEMO · KIS 모의 · 공통 위험 · 시스템)</h4>
            <p>
              가상 체결 시뮬레이션은 <strong>DEMO</strong>, 한국투자증권 모의 계좌·감사 기록은 <strong>KIS 모의</strong>,
              양쪽 신규 주문을 동시에 제어하는 긴급정지·한도 규칙은 <strong>공통 위험</strong>, 환경 정보가 비어 있는
              시스템 항목은 <strong>미확인</strong>으로 분리합니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>반복 KIS 연결 중복 억제 및 상태 전환 보존</h4>
            <p>
              동일한 원인의 KIS 연결 실패나 반복 점검이 연속 호출되면 서버가 중복 기록을 억제해 알림 폭주를 막습니다.
              반대로 <strong>실패 ↔ 복구</strong>처럼 상태가 실제로 전환된 시점이나 서로 다른 요청 식별자를 가진 차단
              이력은 모두 보존됩니다.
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
        className="alerts-help-body"
      >
        <div className="alerts-help-grid">
          <article className="alerts-help-card">
            <h4>SQLite 읽음 영속성 · 통합 최대 1,000건 조회 상한</h4>
            <p>
              읽음 확인 결과는 로컬 SQLite 저장소에 기록되어 새로고침과 서버 재시작 뒤에도 유지됩니다. 이 화면은{' '}
              <code>paper_audit</code> 투영과 일반 워크스페이스 이벤트를 합쳐 최신순 상위{' '}
              <strong>1,000건</strong>까지 통합 조회하며, 800건 이상이면 주의 구간, 1,000건에 도달하면 오래된 항목부터
              목록 밖으로 밀려납니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>안전 경계: 읽음 처리로 해제되지 않는 항목</h4>
            <p>
              <strong>읽음 처리는 긴급정지, 실시간 신규 주문 차단, KIS 불명·전송중 주문을 해제하지 않습니다.</strong>{' '}
              읽음 상태는 운영자 확인 메모 역할일 뿐이며, 실제 해제는 위험관리·KIS 모의 매매 화면에서 명시적으로
              수행해야 합니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>부분 수신(Partial) · 최신 미확인 시 읽음 차단</h4>
            <p>
              로컬 상태가 일부만 수신되었거나 최신 확인에 실패한 동안에는 아직 보이지 않은 이벤트가 섞일 수 있으므로
              개별·일괄 읽음 저장 버튼을 자동으로 잠급니다. 서버 상태가 정상으로 돌아온 뒤 다시 확인하세요.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>외부 알림 발송 없음 · 무부작용 읽기 원칙</h4>
            <p>
              이 화면은 로컬 관제 전용이며 SMS·이메일·슬랙 등 외부 알림을 발송하지 않습니다. 화면 진입, 도움말, HUD,
              필터·정렬·묶어보기·복사·내보내기 모두 서버 <code>POST</code> 요청 0건으로 동작하며, 명시적인 읽음 클릭
              시에만 저장 요청을 보냅니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-faq`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-faq`}
        tabIndex={activeTab === 'faq' ? 0 : undefined}
        hidden={activeTab !== 'faq'}
        className="alerts-help-body"
      >
        <div className="alerts-help-faq">
          <article className="alerts-help-card">
            <h4>Q. 동일 요청 ID 추적은 어떻게 활용하나요?</h4>
            <p>
              카드 하단의 요청 식별자 상세를 열어 <strong>동일 요청 ID 추적</strong>을 누르면 차단 필터를 자동으로 풀고
              같은 요청 식별자를 공유하는 이벤트만 모아 보여줍니다. <strong>ID 복사</strong>로 값을 복사한 뒤{' '}
              <code>/orders</code>(주문·체결)나 <code>/paper</code>(KIS 모의 매매) 원장과 바로 대조할 수 있습니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>Q. 반복 안내 묶어보기는 어떤 이벤트를 제외하나요?</h4>
            <p>
              기본값은 꺼짐(OFF)이며, 켜면 정렬된 목록에서 바로 인접하고 제목·환경·대상 영역·읽음 상태가 같은{' '}
              <strong>안내(info)</strong> 2건 이상만 묶습니다. 중요한 <strong>오류(error)</strong>,{' '}
              <strong>주의(warning)</strong>, 그리고 <strong>요청 식별자를 가진 모든 이벤트</strong>는 누락 방지를 위해
              절대 묶지 않습니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>Q. 검색어가 URL에 남지 않는 이유와 기간 필터 기준 시각이 미확인일 때는?</h4>
            <p>
              검색어는 공유 링크나 주소창에 민감 메모가 남지 않도록 브라우저 <code>history.state</code>에만 프라이빗하게
              저장됩니다. 기간 필터(오늘·24시간·7일)는 로컬 서버 기준 시각(<code>serverNow</code>, KST)만 사용하며,
              기준 시각이 확인되지 않으면 기기 시계로 대체하지 않고 기간 필터 결과와 백업을 보류합니다.{' '}
              <strong>전체 기간</strong>으로 전환하면 날짜 없이 <code>alerts-undated.json</code> /{' '}
              <code>alerts-undated.csv</code>로 내려받을 수 있습니다.
            </p>
          </article>
          <article className="alerts-help-card">
            <h4>Q. JSON·CSV 로컬 백업은 안전한가요?</h4>
            <p>
              내보내기는 현재 필터 결과를 브라우저 안에서만 생성해 다운로드하므로 서버 <code>POST</code> 요청이 발생하지
              않습니다. CSV는 UTF-8 BOM을 포함하고 선행 공백·줄바꿈 뒤 <code>=</code>·<code>+</code>·<code>-</code>·
              <code>@</code> 또는 선행 탭·CR·LF로 시작하는 셀 앞에 <code>&apos;</code>를 붙여 엑셀 수식 인젝션을
              방어합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
